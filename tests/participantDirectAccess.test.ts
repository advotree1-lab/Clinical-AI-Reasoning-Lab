import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  canClientNavigateToView,
  detectRequestedRouteFromLocation,
  resolveNonTeamRoute
} from '../src/utils/appRouting.ts';

test('Fresh visitor opening / routes directly to Step 1 (participant_session) with no login screen', () => {
  const requested = detectRequestedRouteFromLocation('/', '', '');
  assert.equal(requested, 'home');

  const decision = resolveNonTeamRoute({
    requested,
    sessionType: 'none',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });

  assert.deepEqual(decision, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/',
    shouldResetSession: false,
    shouldValidateUrlRef: false,
    preserveStoredTokens: false
  });
});

test('Fresh visitor opening /?ref=<token> routes to participant_session and validates referral token', () => {
  const requested = detectRequestedRouteFromLocation('/', '', '?ref=tok-nasir-123');
  const decision = resolveNonTeamRoute({
    requested,
    sessionType: 'none',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: true,
    hasSupervisedFlag: false
  });

  assert.deepEqual(decision, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/participant-session',
    shouldResetSession: false,
    shouldValidateUrlRef: true,
    preserveStoredTokens: false
  });
});

test('Refreshing during Steps 1–4 before registration preserves anonymous session and does not redirect home', () => {
  // Direct unattributed visitor refreshing on / or #/
  const directRefresh = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });
  assert.deepEqual(directRefresh, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/',
    shouldResetSession: false,
    shouldValidateUrlRef: false,
    preserveStoredTokens: true
  });

  // Direct supervised visitor refreshing during Steps 1–4 keeps handoff token & supervised flag
  const supervisedRefresh = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/participant-session', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: true
  });
  assert.deepEqual(supervisedRefresh, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/participant-session',
    shouldResetSession: false,
    shouldValidateUrlRef: false,
    preserveStoredTokens: true
  });

  // Referral-link visitor refreshing during Steps 1–4 preserves token and re-validates
  const referralRefresh = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/participant-session', '?ref=tok-ward'),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: true,
    hasSupervisedFlag: false
  });
  assert.deepEqual(referralRefresh, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/participant-session',
    shouldResetSession: false,
    shouldValidateUrlRef: true,
    preserveStoredTokens: true
  });
});

test('Active incomplete enrolled participant resumes seamlessly on refresh', () => {
  const decision = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: true,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });

  assert.deepEqual(decision, {
    kind: 'participant_resume_incomplete',
    view: 'participant_session',
    hash: '#/participant-session'
  });
});

test('Completed participant session is cleanly reset so next visitor starts fresh on Step 1', () => {
  const nextDirect = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: true,
    participantCompleted: true,
    hasUrlRefToken: false,
    hasSupervisedFlag: true
  });
  assert.deepEqual(nextDirect, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/',
    shouldResetSession: true,
    shouldValidateUrlRef: false,
    preserveStoredTokens: false
  });

  const nextWithRef = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/', '?ref=tok-next'),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: true,
    participantCompleted: true,
    hasUrlRefToken: true,
    hasSupervisedFlag: false
  });
  assert.deepEqual(nextWithRef, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/participant-session',
    shouldResetSession: true,
    shouldValidateUrlRef: true,
    preserveStoredTokens: false
  });
});

test('PI and researcher login routes work even when an anonymous participant session already exists', () => {
  const piWithAnon = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/pi-login', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });
  assert.deepEqual(piWithAnon, {
    kind: 'staff_login',
    view: 'pi_login',
    hash: '#/pi-login'
  });

  const researcherWithEnrolledAnon = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/researcher-login', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: true,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: true
  });
  assert.deepEqual(researcherWithEnrolledAnon, {
    kind: 'staff_login',
    view: 'researcher_login',
    hash: '#/researcher-login'
  });

  // Protected dashboard routes while anonymous redirect to the matching staff login screen
  const piDashWithAnon = resolveNonTeamRoute({
    requested: detectRequestedRouteFromLocation('/', '#/pi-dashboard', ''),
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });
  assert.deepEqual(piDashWithAnon, {
    kind: 'staff_login',
    view: 'pi_login',
    hash: '#/pi-login'
  });

  // Client navigation blocks privileged dashboards for anonymous/unauthenticated sessions
  assert.equal(canClientNavigateToView('anonymous_participant', 'participant_session'), true);
  assert.equal(canClientNavigateToView('anonymous_participant', 'pi_login'), true);
  assert.equal(canClientNavigateToView('anonymous_participant', 'researcher_login'), true);
  assert.equal(canClientNavigateToView('anonymous_participant', 'pi_dashboard'), false);
  assert.equal(canClientNavigateToView('anonymous_participant', 'researcher_dashboard'), false);
  assert.equal(canClientNavigateToView('anonymous_participant', 'researcher_landing'), false);
  assert.equal(canClientNavigateToView('anonymous_participant', 'enrollment_prep'), false);
  assert.equal(canClientNavigateToView('none', 'pi_dashboard'), false);
  assert.equal(canClientNavigateToView('authenticated_user', 'pi_dashboard'), true);
});

test('Navbar hides PI and Research Team login buttons and App keeps direct Step 1 + silent anonymous auth intact', () => {
  const navbar = fs.readFileSync(
    path.join(process.cwd(), 'src/components/layout/Navbar.tsx'),
    'utf8'
  );
  const app = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  const service = fs.readFileSync(
    path.join(process.cwd(), 'src/services/supabaseResearchService.ts'),
    'utf8'
  );

  // URL-only staff access: no login buttons rendered in Navbar
  assert.ok(!navbar.includes('onSelectPiLogin'), 'Navbar must not expose PI login button');
  assert.ok(
    !navbar.includes('onSelectResearcherLogin'),
    'Navbar must not expose Research Team login button'
  );
  assert.ok(
    navbar.includes('Supervised Participant Study Session') &&
      navbar.includes('Clinical Reasoning & AI Simulation Study'),
    'Navbar must distinguish supervised vs direct participant sessions'
  );

  // App no longer renders PublicPortalHome on /
  assert.ok(!app.includes('PublicPortalHome'), 'App must not gate / behind PublicPortalHome');
  assert.ok(
    app.includes('handleStartSupervisedParticipantSession') &&
      app.includes('createSupervisedHandoff') &&
      app.includes('startFreshAnonymousParticipantSession'),
    'App must preserve supervised handoff enrollment flow'
  );
  assert.ok(
    app.includes('handleParticipantSelfWithdrawn') &&
      app.includes('handleParticipantCompleteToLogin'),
    'App must preserve self-withdrawal and clean completion reset'
  );

  // Silent anonymous auth and staff login clearing remain intact in supabaseResearchService
  assert.ok(service.includes('signInAnonymously()'));
  assert.ok(service.includes('if (preSession.session?.user?.is_anonymous)'));
  assert.ok(service.includes("rpc('enroll_participant'"));
  assert.ok(service.includes("rpc('participant_self_withdraw'"));
});
