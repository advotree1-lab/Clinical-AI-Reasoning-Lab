import React, { useState, useEffect, useCallback, Suspense, lazy } from 'react';
import {
  ResearchProtocolSettings,
  ParticipantClinicalCase,
  ResearchTeamMember,
  RecruitmentTokenValidation
} from './types';
import { researchStore } from './services/researchStore';
import { Navbar, PortalNavbarView } from './components/layout/Navbar';
import { ParticipantFlow } from './components/participant/ParticipantFlow';
import {
  AuthSessionType,
  RequestedRouteIntent,
  canClientNavigateToView,
  detectRequestedRouteFromLocation,
  getStaffLoginRouteForIntent,
  isStaffRouteIntent,
  resolveNonTeamRoute
} from './utils/appRouting';

const ResearcherAuthView = lazy(() =>
  import('./components/researcher/ResearcherAuthView').then(m => ({
    default: m.ResearcherAuthView
  }))
);

const ResearcherLandingView = lazy(() =>
  import('./components/researcher/ResearcherLandingView').then(m => ({
    default: m.ResearcherLandingView
  }))
);

const EnrollmentPrepView = lazy(() =>
  import('./components/researcher/EnrollmentPrepView').then(m => ({
    default: m.EnrollmentPrepView
  }))
);

const ResearcherDashboard = lazy(
  () => import('./components/researcher/ResearcherDashboard')
);

const REFERRAL_SESSION_STORAGE_KEY = 'carl_referral_token_v1';
const SUPERVISED_HANDOFF_STORAGE_KEY = 'carl_supervised_handoff_v1';
const SUPERVISED_SESSION_STORAGE_KEY = 'carl_supervised_session_v1';

function detectRequestedRoute(): RequestedRouteIntent {
  if (typeof window === 'undefined') return 'home';
  return detectRequestedRouteFromLocation(
    window.location.pathname,
    window.location.hash,
    window.location.search
  );
}

function getReferralTokenFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const ref = new URLSearchParams(window.location.search).get('ref')?.trim();
  return ref ? ref : null;
}

function updateUrlHashSafely(targetHash: string, clearRefParam: boolean = false) {
  try {
    const url = new URL(window.location.href);
    const normalizedPath = url.pathname.replace(
      /\/(participant|participant-session|debriefing|pi|pi-login|pi-dashboard|researcher|researcher-login|researcher-dashboard|enroll|enrollment-prep)\/?$/i,
      '/'
    );
    url.searchParams.delete('portal');
    if (clearRefParam) {
      url.searchParams.delete('ref');
    }
    const cleanSearch = url.searchParams.toString();
    const targetUrl = `${normalizedPath || '/'}${cleanSearch ? `?${cleanSearch}` : ''}${targetHash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (currentUrl !== targetUrl) {
      window.history.replaceState(null, '', targetUrl);
    }
  } catch {
    // Ignore history API restrictions inside sandboxed iframes
  }
}

export default function App() {
  const [appView, setAppView] = useState<PortalNavbarView>('participant_session');
  const [authBootstrapped, setAuthBootstrapped] = useState<boolean>(false);

  const [settings, setSettings] = useState<ResearchProtocolSettings>(() =>
    researchStore.getSettings()
  );
  const [teamMember, setTeamMember] = useState<ResearchTeamMember | null>(null);
  const [authSessionType, setAuthSessionType] = useState<AuthSessionType>('none');
  const [unauthorizedNotice, setUnauthorizedNotice] = useState<string | null>(null);

  // Participant study session context (direct open access, referral link, or supervised handoff)
  const [participantSessionNonce, setParticipantSessionNonce] = useState<number>(0);
  const [isSupervisedSession, setIsSupervisedSession] = useState<boolean>(false);
  const [supervisedToken, setSupervisedToken] = useState<string | null>(null);
  const [supervisedHandoffToken, setSupervisedHandoffToken] = useState<string | null>(null);
  const [supervisedValidation, setSupervisedValidation] =
    useState<RecruitmentTokenValidation | null>(null);
  const [participantCases, setParticipantCases] = useState<ParticipantClinicalCase[]>([]);
  const [liveCasesLoading, setLiveCasesLoading] = useState<boolean>(false);
  const [liveCasesError, setLiveCasesError] = useState<string | null>(null);
  const [openDebriefingInitially, setOpenDebriefingInitially] = useState<boolean>(
    () => detectRequestedRoute() === 'debriefing'
  );

  const loadParticipantCasesFromSupabase = useCallback(async () => {
    if (!researchStore.isLiveSupabaseAvailable()) return;
    setLiveCasesLoading(true);
    setLiveCasesError(null);
    try {
      const loaded = await researchStore.loadLiveParticipantCases();
      if (loaded.length === 0) {
        setLiveCasesError(
          'Published clinical cases are not currently available for this study session. Please contact the Principal Investigator or study coordinator.'
        );
        setParticipantCases([]);
      } else {
        setParticipantCases(loaded);
      }
    } catch (err) {
      setLiveCasesError(
        err instanceof Error
          ? err.message
          : 'Unable to load published clinical cases right now.'
      );
    } finally {
      setLiveCasesLoading(false);
    }
  }, []);

  const routeWithVerifiedSession = useCallback(async () => {
    const requested = detectRequestedRoute();

    const clearStoredAttribution = () => {
      try {
        sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
        sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
        sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
      setIsSupervisedSession(false);
      setSupervisedToken(null);
      setSupervisedHandoffToken(null);
      setSupervisedValidation(null);
    };

    const validateAndEnterWithUrlRef = async (refToken: string) => {
      const validation = await researchStore.validateReferralToken(refToken).catch(() => ({
        isValid: false,
        researcherCode: null,
        linkLabel: null,
        status: 'not_found' as const
      }));
      setSupervisedToken(refToken);
      setSupervisedHandoffToken(null);
      setSupervisedValidation(validation);
      setIsSupervisedSession(false);
      if (validation.isValid) {
        try {
          sessionStorage.setItem(REFERRAL_SESSION_STORAGE_KEY, refToken);
          sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
        } catch {
          // Ignore storage errors
        }
        void loadParticipantCasesFromSupabase();
      }
    };

    if (!researchStore.isLiveSupabaseAvailable()) {
      setTeamMember(null);
      setAuthSessionType('none');
      if (isStaffRouteIntent(requested)) {
        const staffRoute = getStaffLoginRouteForIntent(requested);
        setAppView(staffRoute.view);
        updateUrlHashSafely(staffRoute.hash);
      } else {
        setOpenDebriefingInitially(requested === 'debriefing');
        setAppView('participant_session');
        updateUrlHashSafely(requested === 'debriefing' ? '#/debriefing' : '#/');
      }
      setAuthBootstrapped(true);
      return;
    }

    try {
      const sType = await researchStore.getAuthSessionType();
      setAuthSessionType(sType);

      if (sType === 'authenticated_user') {
        const member = await researchStore.getAuthenticatedTeamMember();
        if (!member) {
          await researchStore.signOutTeamMember().catch(() => undefined);
          setTeamMember(null);
          setAuthSessionType('none');
          setUnauthorizedNotice(
            'Your account is not yet authorised for this research platform. Please contact the Principal Investigator.'
          );
          const staffRoute = getStaffLoginRouteForIntent(requested);
          setAppView(staffRoute.view);
          return;
        }

        setTeamMember(member);
        setUnauthorizedNotice(null);

        if (member.role === 'pi') {
          if (requested === 'enrollment_prep') {
            setAppView('enrollment_prep');
            updateUrlHashSafely('#/enrollment-prep');
          } else {
            setAppView('pi_dashboard');
            updateUrlHashSafely('#/pi-dashboard');
          }
        } else if (member.role === 'researcher') {
          if (requested === 'enrollment_prep') {
            setAppView('enrollment_prep');
            updateUrlHashSafely('#/enrollment-prep');
          } else if (requested === 'researcher_dashboard') {
            setAppView('researcher_dashboard');
            updateUrlHashSafely('#/researcher-dashboard');
          } else {
            setAppView('researcher_landing');
            updateUrlHashSafely('#/researcher');
          }
        } else {
          // role === 'assessor'
          setAppView('researcher_dashboard');
          updateUrlHashSafely('#/researcher-dashboard');
        }
        return;
      }

      const urlRefToken = getReferralTokenFromUrl();
      let hasSupervisedFlag = false;
      let storedRef: string | null = null;
      let storedHandoff: string | null = null;
      try {
        hasSupervisedFlag = sessionStorage.getItem(SUPERVISED_SESSION_STORAGE_KEY) === '1';
        storedRef = sessionStorage.getItem(REFERRAL_SESSION_STORAGE_KEY);
        storedHandoff = sessionStorage.getItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      } catch {
        hasSupervisedFlag = false;
        storedRef = null;
        storedHandoff = null;
      }

      // Always honor URL-only staff login routes (#/pi-login, #/researcher-login) even when
      // a silent anonymous participant session already exists in the browser.
      if (isStaffRouteIntent(requested)) {
        const staffRoute = getStaffLoginRouteForIntent(requested);
        setTeamMember(null);
        setAppView(staffRoute.view);
        updateUrlHashSafely(staffRoute.hash);
        return;
      }

      const snapshot =
        sType === 'anonymous_participant'
          ? await researchStore.restoreLiveSession().catch(() => null)
          : null;

      const decision = resolveNonTeamRoute({
        requested,
        sessionType: sType,
        hasParticipantSnapshot: snapshot !== null,
        participantCompleted: Boolean(snapshot?.participant.completed),
        hasUrlRefToken: Boolean(urlRefToken),
        hasSupervisedFlag
      });

      if (decision.kind === 'staff_login') {
        setTeamMember(null);
        setAppView(decision.view);
        updateUrlHashSafely(decision.hash);
        return;
      }

      if (decision.kind === 'participant_resume_incomplete') {
        setTeamMember(null);
        setIsSupervisedSession(hasSupervisedFlag);
        if (urlRefToken) {
          setSupervisedToken(urlRefToken);
        }
        setOpenDebriefingInitially(requested === 'debriefing');
        setAppView('participant_session');
        updateUrlHashSafely(decision.hash);
        void loadParticipantCasesFromSupabase();
        return;
      }

      if (decision.shouldResetSession) {
        await researchStore.resetLiveParticipantSession().catch(() => undefined);
        clearStoredAttribution();
        setAuthSessionType('none');
        setParticipantSessionNonce(n => n + 1);
      } else if (decision.preserveStoredTokens) {
        setIsSupervisedSession(hasSupervisedFlag);
        if (!urlRefToken) {
          setSupervisedToken(storedRef);
          setSupervisedHandoffToken(storedRef ? null : storedHandoff);
        }
      } else {
        setIsSupervisedSession(false);
        if (!urlRefToken) {
          setSupervisedToken(null);
          setSupervisedHandoffToken(null);
          setSupervisedValidation(null);
        }
      }

      setTeamMember(null);
      setOpenDebriefingInitially(requested === 'debriefing');
      if (decision.shouldValidateUrlRef && urlRefToken) {
        await validateAndEnterWithUrlRef(urlRefToken);
      } else {
        void loadParticipantCasesFromSupabase();
      }
      setAppView('participant_session');
      updateUrlHashSafely(decision.hash);
    } finally {
      setAuthBootstrapped(true);
    }
  }, [loadParticipantCasesFromSupabase]);

  useEffect(() => {
    void routeWithVerifiedSession();

    const handleHashOrPop = () => {
      void routeWithVerifiedSession();
    };
    window.addEventListener('hashchange', handleHashOrPop);
    window.addEventListener('popstate', handleHashOrPop);
    return () => {
      window.removeEventListener('hashchange', handleHashOrPop);
      window.removeEventListener('popstate', handleHashOrPop);
    };
  }, [routeWithVerifiedSession]);

  const handleUpdateSettings = (newSettings: Partial<ResearchProtocolSettings>) => {
    researchStore.updateSettings(newSettings);
    setSettings(researchStore.getSettings());
  };

  const navigateTo = (target: PortalNavbarView, hash: string) => {
    // Prevent unauthorized client view transitions to privileged dashboards
    if (!canClientNavigateToView(authSessionType, target)) {
      return;
    }
    setAppView(target);
    updateUrlHashSafely(hash);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleReturnToStudyWelcome = () => {
    setUnauthorizedNotice(null);
    updateUrlHashSafely('#/');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    void routeWithVerifiedSession();
  };

  const handleAuthenticated = (member: ResearchTeamMember) => {
    setTeamMember(member);
    setAuthSessionType('authenticated_user');
    setUnauthorizedNotice(null);

    if (member.role === 'pi') {
      setAppView('pi_dashboard');
      updateUrlHashSafely('#/pi-dashboard');
    } else if (member.role === 'researcher') {
      setAppView('researcher_landing');
      updateUrlHashSafely('#/researcher');
    } else {
      setAppView('researcher_dashboard');
      updateUrlHashSafely('#/researcher-dashboard');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSignOutTeam = async () => {
    const previousRole = teamMember?.role;
    try {
      await researchStore.signOutTeamMember();
    } finally {
      setTeamMember(null);
      setAuthSessionType('none');
      setUnauthorizedNotice(null);
      if (previousRole === 'pi') {
        setAppView('pi_login');
        updateUrlHashSafely('#/pi-login');
      } else {
        setAppView('researcher_login');
        updateUrlHashSafely('#/researcher-login');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleStartSupervisedParticipantSession = async (
    referralToken: string | null,
    validation: RecruitmentTokenValidation | null
  ) => {
    // Verify active team session server-side right before handoff
    const currentMember = await researchStore.getAuthenticatedTeamMember();
    if (!currentMember || (currentMember.role !== 'pi' && currentMember.role !== 'researcher')) {
      setTeamMember(null);
      setAuthSessionType('none');
      setAppView('researcher_login');
      updateUrlHashSafely('#/researcher-login');
      throw new Error('Your research team session has expired. Please sign in again before enrolling a participant.');
    }

    // For direct supervised enrollment (no recruitment link), capture the authenticated researcher's
    // identity server-side into a single-use CSPRNG handoff token BEFORE signing out.
    let handoffToken: string | null = null;
    if (!referralToken) {
      const handoff = await researchStore.createSupervisedHandoff();
      handoffToken = handoff.handoffToken;
    }

    // Store non-secret supervised handoff token & flag before closing researcher session
    try {
      if (referralToken) {
        sessionStorage.setItem(REFERRAL_SESSION_STORAGE_KEY, referralToken);
        sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      } else if (handoffToken) {
        sessionStorage.setItem(SUPERVISED_HANDOFF_STORAGE_KEY, handoffToken);
        sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
      } else {
        sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
        sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      }
      sessionStorage.setItem(SUPERVISED_SESSION_STORAGE_KEY, '1');
    } catch {
      // Ignore storage errors
    }

    // End researcher session and start a brand-new anonymous participant Supabase session
    await researchStore.startFreshAnonymousParticipantSession();

    // Clear all researcher state from memory before showing participant study flow
    setTeamMember(null);
    setUnauthorizedNotice(null);
    setAuthSessionType('anonymous_participant');
    setIsSupervisedSession(true);
    setSupervisedToken(referralToken);
    setSupervisedHandoffToken(handoffToken);
    setSupervisedValidation(validation);
    setParticipantSessionNonce(n => n + 1);

    setAppView('participant_session');
    updateUrlHashSafely('#/participant-session');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    await loadParticipantCasesFromSupabase();
  };

  const handleParticipantCompleteToLogin = () => {
    try {
      sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
      sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setTeamMember(null);
    setAuthSessionType('none');
    setIsSupervisedSession(false);
    setSupervisedToken(null);
    setSupervisedHandoffToken(null);
    setSupervisedValidation(null);
    setOpenDebriefingInitially(false);
    setParticipantCases([]);
    setParticipantSessionNonce(n => n + 1);
    setAppView('participant_session');
    updateUrlHashSafely('#/', true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    void loadParticipantCasesFromSupabase();
  };

  const handleParticipantSelfWithdrawn = () => {
    try {
      sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
      sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setTeamMember(null);
    setAuthSessionType('none');
    setIsSupervisedSession(false);
    setSupervisedToken(null);
    setSupervisedHandoffToken(null);
    setSupervisedValidation(null);
    setOpenDebriefingInitially(false);
    setParticipantCases([]);
    updateUrlHashSafely('#/withdrawn', true);
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col font-sans">
      <Navbar
        appView={appView}
        teamMember={teamMember}
        isSupervisedSession={isSupervisedSession}
        onNavigateHome={() => {
          if (teamMember) {
            if (teamMember.role === 'pi') navigateTo('pi_dashboard', '#/pi-dashboard');
            else if (teamMember.role === 'researcher')
              navigateTo('researcher_landing', '#/researcher');
            else navigateTo('researcher_dashboard', '#/researcher-dashboard');
          } else {
            handleReturnToStudyWelcome();
          }
        }}
        onSignOut={() => void handleSignOutTeam()}
      />

      <div className="flex-1">
        {!authBootstrapped ? (
          <div className="max-w-md mx-auto py-16 px-4 text-center">
            <div className="p-6 rounded-xl bg-white border border-slate-200 text-xs font-mono text-slate-600 shadow-2xs">
              Loading Clinical AI Reasoning Lab...
            </div>
          </div>
        ) : appView === 'participant_session' || appView === 'home' ? (
          <ParticipantFlow
            key={`participant-flow-${participantSessionNonce}`}
            isDemoMode={false}
            settings={settings}
            cases={participantCases}
            casesLoading={liveCasesLoading}
            casesError={liveCasesError}
            openDebriefingInitially={openDebriefingInitially}
            initialReferralToken={supervisedToken}
            initialSupervisedHandoffToken={supervisedHandoffToken}
            initialReferralValidation={supervisedValidation}
            onCompleteReturnToLogin={handleParticipantCompleteToLogin}
            onSelfWithdrawComplete={handleParticipantSelfWithdrawn}
          />
        ) : (
          <Suspense
            fallback={
              <div className="max-w-7xl mx-auto py-12 px-4 text-xs font-mono text-slate-500">
                Loading Portal...
              </div>
            }
          >
            {(appView === 'pi_login' || appView === 'researcher_login') && (
              <ResearcherAuthView
                portalType={appView === 'pi_login' ? 'pi' : 'researcher'}
                isSupabaseAvailable={researchStore.isLiveSupabaseAvailable()}
                configError={researchStore.getSupabaseConfigError()}
                sessionType={authSessionType}
                unauthorizedAccountNotice={unauthorizedNotice}
                onAuthenticated={handleAuthenticated}
                onBackToHome={handleReturnToStudyWelcome}
                onSessionCleared={() => {
                  setAuthSessionType('none');
                  setUnauthorizedNotice(null);
                }}
              />
            )}

            {appView === 'researcher_landing' && teamMember && (
              <ResearcherLandingView
                member={teamMember}
                onOpenDashboard={() =>
                  navigateTo('researcher_dashboard', '#/researcher-dashboard')
                }
                onOpenEnrollParticipant={() =>
                  navigateTo('enrollment_prep', '#/enrollment-prep')
                }
                onSignOut={handleSignOutTeam}
              />
            )}

            {appView === 'enrollment_prep' &&
              teamMember &&
              (teamMember.role === 'pi' || teamMember.role === 'researcher') && (
                <EnrollmentPrepView
                  member={teamMember}
                  onBack={() =>
                    teamMember.role === 'pi'
                      ? navigateTo('pi_dashboard', '#/pi-dashboard')
                      : navigateTo('researcher_landing', '#/researcher')
                  }
                  onStartParticipantSession={handleStartSupervisedParticipantSession}
                />
              )}

            {(appView === 'pi_dashboard' || appView === 'researcher_dashboard') &&
              teamMember && (
                <ResearcherDashboard
                  isDemoMode={false}
                  onToggleDemoMode={() => undefined}
                  showDemoToggle={false}
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                  teamMember={teamMember}
                  onSignOut={handleSignOutTeam}
                  onBackToLanding={
                    teamMember.role === 'researcher'
                      ? () => navigateTo('researcher_landing', '#/researcher')
                      : undefined
                  }
                  onOpenEnrollParticipant={
                    teamMember.role === 'pi' || teamMember.role === 'researcher'
                      ? () => navigateTo('enrollment_prep', '#/enrollment-prep')
                      : undefined
                  }
                />
              )}
          </Suspense>
        )}
      </div>

      {/* Global Footer */}
      <footer className="border-t border-slate-200 bg-white mt-auto">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="text-xs text-slate-500 font-mono">
            Clinical AI Reasoning Lab · {settings.institutionName}
          </div>
          <div className="inline-flex items-center gap-3 px-3.5 py-2 rounded-lg bg-black border border-slate-800 shadow-2xs">
            <span className="text-[11px] font-mono uppercase tracking-wider text-slate-300">
              Powered by
            </span>
            <img
              src="/assets/medikyne-logo.png"
              alt="MediKyne — The Intelligence Layer for Healthcare"
              className="h-10 w-auto object-contain"
            />
          </div>
        </div>
      </footer>
    </div>
  );
}
