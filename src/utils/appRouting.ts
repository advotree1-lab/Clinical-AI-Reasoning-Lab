import type { PortalNavbarView } from '../components/layout/Navbar';

export type AuthSessionType = 'none' | 'anonymous_participant' | 'authenticated_user';

export type RequestedRouteIntent =
  | 'home'
  | 'pi_login'
  | 'researcher_login'
  | 'pi_dashboard'
  | 'researcher_dashboard'
  | 'enrollment_prep'
  | 'participant_attempt';

export function detectRequestedRouteFromLocation(
  pathname: string,
  hash: string,
  search: string
): RequestedRouteIntent {
  const path = pathname.toLowerCase();
  const normalizedHash = hash.toLowerCase();
  const portalParam = new URLSearchParams(search).get('portal')?.toLowerCase();

  if (
    normalizedHash.includes('participant') ||
    path.includes('participant') ||
    portalParam === 'participant'
  ) {
    return 'participant_attempt';
  }
  if (normalizedHash.includes('pi-dashboard')) return 'pi_dashboard';
  if (normalizedHash.includes('pi') || path.endsWith('/pi') || portalParam === 'pi') {
    return 'pi_login';
  }
  if (normalizedHash.includes('enroll')) return 'enrollment_prep';
  if (normalizedHash.includes('researcher-dashboard')) return 'researcher_dashboard';
  if (
    normalizedHash.includes('researcher') ||
    path.endsWith('/researcher') ||
    portalParam === 'researcher'
  ) {
    return 'researcher_login';
  }
  return 'home';
}

export function isStaffRouteIntent(intent: RequestedRouteIntent): boolean {
  return (
    intent === 'pi_login' ||
    intent === 'researcher_login' ||
    intent === 'pi_dashboard' ||
    intent === 'researcher_dashboard' ||
    intent === 'enrollment_prep'
  );
}

export function getStaffLoginRouteForIntent(intent: RequestedRouteIntent): {
  view: 'pi_login' | 'researcher_login';
  hash: '#/pi-login' | '#/researcher-login';
} {
  if (intent === 'pi_login' || intent === 'pi_dashboard') {
    return { view: 'pi_login', hash: '#/pi-login' };
  }
  return { view: 'researcher_login', hash: '#/researcher-login' };
}

export function canClientNavigateToView(
  sessionType: AuthSessionType,
  target: PortalNavbarView
): boolean {
  if (sessionType === 'authenticated_user') {
    return true;
  }
  // Unauthenticated and anonymous participant sessions may only visit the participant study
  // or the URL-routed staff sign-in screens (never privileged dashboards or enrollment prep).
  return (
    target === 'participant_session' ||
    target === 'pi_login' ||
    target === 'researcher_login'
  );
}

export type NonTeamRouteDecision =
  | {
      kind: 'staff_login';
      view: 'pi_login' | 'researcher_login';
      hash: '#/pi-login' | '#/researcher-login';
    }
  | {
      kind: 'participant_resume_incomplete';
      view: 'participant_session';
      hash: '#/participant-session';
    }
  | {
      kind: 'participant_direct_entry';
      view: 'participant_session';
      hash: '#/participant-session' | '#/';
      shouldResetSession: boolean;
      shouldValidateUrlRef: boolean;
      preserveStoredTokens: boolean;
    };

export function resolveNonTeamRoute(params: {
  requested: RequestedRouteIntent;
  sessionType: 'none' | 'anonymous_participant';
  hasParticipantSnapshot: boolean;
  participantCompleted: boolean;
  hasUrlRefToken: boolean;
  hasSupervisedFlag: boolean;
}): NonTeamRouteDecision {
  const {
    requested,
    sessionType,
    hasParticipantSnapshot,
    participantCompleted,
    hasUrlRefToken,
    hasSupervisedFlag
  } = params;

  if (isStaffRouteIntent(requested)) {
    const staffRoute = getStaffLoginRouteForIntent(requested);
    return {
      kind: 'staff_login',
      view: staffRoute.view,
      hash: staffRoute.hash
    };
  }

  if (sessionType === 'anonymous_participant') {
    if (hasParticipantSnapshot && !participantCompleted) {
      return {
        kind: 'participant_resume_incomplete',
        view: 'participant_session',
        hash: '#/participant-session'
      };
    }

    if (hasParticipantSnapshot && participantCompleted) {
      // Completed participant session: terminate cleanly so the next visitor gets a fresh Step 1.
      return {
        kind: 'participant_direct_entry',
        view: 'participant_session',
        hash: hasUrlRefToken ? '#/participant-session' : '#/',
        shouldResetSession: true,
        shouldValidateUrlRef: hasUrlRefToken,
        preserveStoredTokens: false
      };
    }

    // No participant row yet (Steps 1–4 before registration): preserve the silent anonymous
    // session and any supervised handoff/referral tokens across refreshes.
    return {
      kind: 'participant_direct_entry',
      view: 'participant_session',
      hash: hasUrlRefToken || hasSupervisedFlag ? '#/participant-session' : '#/',
      shouldResetSession: false,
      shouldValidateUrlRef: hasUrlRefToken,
      preserveStoredTokens: true
    };
  }

  // No active session yet: open Step 1 (Welcome) directly and silently establish anonymous auth.
  return {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: hasUrlRefToken ? '#/participant-session' : '#/',
    shouldResetSession: false,
    shouldValidateUrlRef: hasUrlRefToken,
    preserveStoredTokens: false
  };
}
