import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function read(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

test('All 8 stages are unlocked with no lock icons, disabled ribbon states, or sequential error blocking', () => {
  const flow = read('src/components/participant/ParticipantFlow.tsx');
  const demoBar = read('src/components/participant/PrototypeDemoBar.tsx');

  assert.ok(
    flow.includes('const canAccessStep = (targetStep: number): boolean => targetStep >= 1 && targetStep <= 8;'),
    'ParticipantFlow must allow accessing all 8 stages from the beginning'
  );
  assert.ok(
    !flow.includes('currently locked. Please complete all preceding study stages sequentially'),
    'handleJumpToStage must not block jumping to later stages'
  );
  assert.ok(
    !flow.includes('<Lock className="w-2.5 h-2.5" />'),
    'Stage progress ribbon must not show lock icons'
  );
  assert.ok(
    !flow.includes('disabled={isLocked}'),
    'Stage progress ribbon buttons must never be disabled as locked'
  );
  assert.ok(
    !demoBar.includes('disabled={isLocked}') && !demoBar.includes('<Lock '),
    'PrototypeDemoBar must not lock any stage button'
  );

  // Stages 6, 7, and 8 must always render when selected (never blank screen)
  assert.ok(flow.includes('{stage === 6 && (\n          <Stage6AiSimulation'));
  assert.ok(flow.includes('{stage === 7 && (\n          <Stage7PostAiAssessment'));
  assert.ok(flow.includes('{stage === 8 && (\n          <Stage8Debriefing'));
});

test('All CDSS cases (Stage 6) and clinical vignettes (Stage 7) are freely accessible without sequential case locks', () => {
  const stage6 = read('src/components/participant/Stage6AiSimulation.tsx');
  const stage7 = read('src/components/participant/Stage7PostAiAssessment.tsx');

  assert.ok(!stage6.includes('disabled={isLockedAhead}'), 'Stage 6 cases must not be disabled/locked');
  assert.ok(!stage6.includes('maxUnlockedIndex'), 'Stage 6 must not enforce maxUnlockedIndex');
  assert.ok(
    !stage6.includes('Please complete and submit Case'),
    'Stage 6 handleSelectCase must allow opening any case in any order'
  );

  assert.ok(!stage7.includes('disabled={isLockedFuture}'), 'Stage 7 vignettes must not be disabled/locked');
  assert.ok(!stage7.includes('maxUnlockedIndex'), 'Stage 7 must not enforce maxUnlockedIndex');
  assert.ok(
    !stage7.includes('is locked until Vignette'),
    'Stage 7 handleSelectCase must allow opening any vignette in any order'
  );

  // Submitted records must remain read-only once saved
  assert.ok(stage6.includes('const isCurrentSubmittedLocked = Boolean(currentSubmittedRecord);'));
  assert.ok(stage7.includes('const isCurrentSubmittedLocked = Boolean(currentSubmittedRecord);'));
});

test('Drafts are lifted into ParticipantFlow across Stages 2–7 and cleared on withdrawal/completion reset', () => {
  const flow = read('src/components/participant/ParticipantFlow.tsx');
  const stage2Elig = read('src/components/participant/Stage2Eligibility.tsx');
  const stage2Cons = read('src/components/participant/Stage2Consent.tsx');
  const stage4 = read('src/components/participant/Stage4Questionnaire.tsx');

  for (const stateName of [
    'eligibilityDraft',
    'consentDraft',
    'partialRegistrationDraft',
    'questionnaireDraft',
    'stage6Draft',
    'stage7Draft'
  ]) {
    assert.ok(flow.includes(stateName), `ParticipantFlow must lift ${stateName} to preserve responses across stage navigation`);
  }

  assert.ok(stage2Elig.includes('onDraftChange'));
  assert.ok(stage2Cons.includes('onDraftChange'));
  assert.ok(stage4.includes('onRegistrationDraftChange') && stage4.includes('onQuestionnaireDraftChange'));
  assert.ok(
    flow.includes('setStage6Draft(null);') && flow.includes('setStage7Draft(null);'),
    'Drafts must clear on reset/withdrawal'
  );
  // Count occurrences to confirm drafts clear in demo init, completion reset, and self-withdrawal
  const stage6Clears = (flow.match(/setStage6Draft\(null\);/g) || []).length;
  assert.ok(stage6Clears >= 3, `Expected at least 3 stage6Draft resets (demo, finish, withdraw), found ${stage6Clears}`);
});

test('Critical research-data safeguards: consent required before enrollment, no premature live writes, honest Stage 8 incomplete status', () => {
  const flow = read('src/components/participant/ParticipantFlow.tsx');
  const stage4 = read('src/components/participant/Stage4Questionnaire.tsx');
  const stage6 = read('src/components/participant/Stage6AiSimulation.tsx');
  const stage7 = read('src/components/participant/Stage7PostAiAssessment.tsx');
  const stage8 = read('src/components/participant/Stage8Debriefing.tsx');

  // Informed consent must be confirmed before live enrollment RPC
  assert.ok(
    flow.includes('if (!currentParticipant && !consentConfirmed)'),
    'Live questionnaire submission/enrollment must still enforce explicit informed consent'
  );

  // Registration completeness check must not accept partial drafts
  assert.ok(
    stage4.includes("(designation !== 'Other' || designationOther.trim())") &&
      stage4.includes("(hospitalType !== 'Other' || hospitalTypeOther.trim())") &&
      stage4.includes('formalGenAiTraining !== null'),
    'hasSavedRegistrationProfile must verify all required registration fields'
  );

  // Live timer/open/followup/submit writes must stay gated on enrollment + stage prerequisites
  assert.ok(stage6.includes('const canPersistLive = Boolean(participant) && isSubmissionEnabled;'));
  assert.ok(stage7.includes('const canPersistLive = Boolean(participant) && isSubmissionEnabled;'));
  assert.ok(
    stage6.includes('isPaused: isTimerPaused || !canPersistLive'),
    'Stage 6 preview must not run active timers before enrollment'
  );
  assert.ok(
    stage7.includes('isPaused: isTimerPaused || !canPersistLive'),
    'Stage 7 preview must not run active timers before enrollment'
  );

  // Stage 8 must render the full debriefing immediately without fabricating completion/archived status
  assert.ok(
    !stage8.includes('Study Not Yet Complete — Final Debriefing Not Yet Available') &&
      stage8.includes('const showCompletedRecord = Boolean(isStudyComplete && participant);') &&
      stage8.includes('{showCompletedRecord && ('),
    'Stage 8 must show the full debriefing immediately while gating completion badges and archived status on actual completion'
  );

  // Self-withdrawal button must remain active on Stages 1–7 and hidden on Stage 8 / completed
  assert.ok(flow.includes('stage < 8 && !isParticipantCompleted && !hasSelfWithdrawn'));
  assert.ok(flow.includes('handleConfirmSelfWithdraw'));
});
