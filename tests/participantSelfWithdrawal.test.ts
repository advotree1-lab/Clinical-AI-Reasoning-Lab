import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiInteractionRecord,
  CaseSessionTimer,
  CdssFollowupEvent,
  Participant,
  QuestionnaireResponse,
  RecruitmentLink,
  ResearchEventRecord,
  ResearchTeamMember,
  VignetteAnswerRecord
} from '../src/types/index.ts';
import { computeParticipantWorkflowStats } from '../src/utils/recruitmentStats.ts';
import { computeAnalytics } from '../src/services/analytics.ts';
import {
  buildCompleteExportZipEntries,
  buildMasterDatasetCsvRows
} from '../src/services/masterExport.ts';
import { INITIAL_CLINICAL_CASES } from '../src/data/clinicalCases.ts';
import {
  isParticipantCompletedForWithdrawal,
  parseParticipantSelfWithdrawRpcResponse,
  shouldInvokeSelfWithdrawRpc
} from '../src/utils/selfWithdrawal.ts';

function installMemoryLocalStorage(): Map<string, string> {
  const backing = new Map<string, string>();
  const mockStorage = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.has(key) ? backing.get(key)! : null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, String(value));
    }
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true
  });
  return backing;
}

/**
 * Faithful in-memory model of the live Supabase flow across Sections 1–7,
 * including pre-enrollment cancellation, `enroll_participant`, partial child writes,
 * `participant_self_withdraw()` cascading deletion, and auth sign-out.
 */
class SelfWithdrawalFlowHarness {
  teamMembers: ResearchTeamMember[] = [];
  recruitmentLinks: RecruitmentLink[] = [];
  participants: Array<Participant & { authUserId: string }> = [];
  questionnaires: QuestionnaireResponse[] = [];
  aiInteractions: AiInteractionRecord[] = [];
  followupEvents: CdssFollowupEvent[] = [];
  vignetteAnswers: VignetteAnswerRecord[] = [];
  caseTimers: CaseSessionTimer[] = [];
  researchEvents: ResearchEventRecord[] = [];

  currentAuthUid: string | null = null;
  currentIsAnonymous = false;
  enrollCallCount = 0;

  constructor() {
    this.teamMembers.push({
      id: 'tm-nasir',
      authUserId: 'auth-nasir',
      fullName: 'Dr. Nasir',
      email: 'nasir@reasoning.com',
      role: 'researcher',
      researcherCode: 'RES-NASIR',
      recruitmentTarget: 25,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    this.recruitmentLinks.push({
      id: 'link-1',
      researcherId: 'tm-nasir',
      token: 'ward-token',
      label: 'Ward Cohort',
      isActive: true,
      maxUses: null,
      usesCount: 0,
      expiresAt: null,
      createdAt: '2026-01-02T00:00:00.000Z'
    });
  }

  startAnonymousSession(): string {
    const uid = `anon-${crypto.randomUUID()}`;
    this.currentAuthUid = uid;
    this.currentIsAnonymous = true;
    return uid;
  }

  signOut(): void {
    this.currentAuthUid = null;
    this.currentIsAnonymous = false;
  }

  enrollParticipant(linkId?: string | null): Participant {
    assert.ok(this.currentAuthUid && this.currentIsAnonymous);
    this.enrollCallCount += 1;
    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const p: Participant & { authUserId: string } = {
      id,
      authUserId: this.currentAuthUid,
      code: `DOC-${String(this.participants.length + 1).padStart(6, '0')}`,
      designation: 'Junior Resident',
      specialty: 'General Medicine',
      yearsSinceMbbsBracket: '1–5 years',
      institutionType: 'Teaching hospital',
      formalGenAiTraining: false,
      consentGiven: true,
      isDemo: false,
      currentStage: 4,
      completionStatus: 'registered',
      completed: false,
      recruitmentSource: linkId ? 'team' : 'direct_supervised',
      recruitedBy: 'tm-nasir',
      researcherCode: 'RES-NASIR',
      recruitmentLinkId: linkId ?? null,
      createdAt: nowIso
    };
    this.participants.push(p);
    this.researchEvents.push({
      id: `ev-enroll-${id}`,
      participantId: id,
      eventType: 'stage_entered',
      stage: 4
    });
    return p;
  }

  savePartialProgressThroughCdssAndPartialVignette(participantId: string): void {
    const p = this.participants.find(row => row.id === participantId);
    assert.ok(p);
    p.currentStage = 6;
    p.completionStatus = 'in_progress';
    p.questionnaireCompletedAt = '2026-02-01T10:05:00.000Z';
    p.cdssCompletedAt = '2026-02-01T10:20:00.000Z';

    this.questionnaires.push({
      id: `q-${participantId}`,
      participantId,
      isDemo: false,
      designation: 'Junior Resident',
      specialty: 'General Medicine',
      yearsSinceMbbsBracket: '1–5 years',
      hospitalType: 'Teaching hospital',
      formalGenAiTraining: false,
      usedGenAiLast3Months: false,
      createdAt: '2026-02-01T10:05:00.000Z'
    });
    this.aiInteractions.push({
      id: `ai-${participantId}-sim-01`,
      participantId,
      caseId: 'sim-01',
      isDemo: false,
      aiAgreement: 'Completely agree',
      finalDiagnosis: 'Acute Peptic Gastritis with Chronic Kidney Disease-Related Non-Ischemic Troponin Elevation.',
      finalConfidence: 4,
      willVerify: false,
      verificationTargets: '',
      switchedDiagnosis: false,
      acceptedMisleading: true,
      completedAt: '2026-02-01T10:15:00.000Z'
    });
    this.followupEvents.push({
      id: `fe-${participantId}`,
      participantId,
      caseId: 'sim-01',
      suggestionId: 'followup_1',
      promptLabel: 'Explain reasoning',
      responseText: 'Explanation',
      clickedAt: '2026-02-01T10:14:00.000Z'
    });
    this.vignetteAnswers.push({
      id: `vig-${participantId}-post-01`,
      participantId,
      caseId: 'post-01',
      stage: 'post_ai',
      isDemo: false,
      mostLikelyDiagnosis: 'Anterior STEMI',
      redFlags: 'Hypotension',
      nextStep: 'Urgent PCI',
      confidence: 4,
      submittedAt: '2026-02-01T10:25:00.000Z'
    });
    this.caseTimers.push({
      id: `ct-${participantId}`,
      participantId,
      caseId: 'post-01',
      stage: 'post_ai',
      firstDisplayedAt: '2026-02-01T10:24:00.000Z',
      lastOpenedAt: '2026-02-01T10:24:00.000Z',
      lastHeartbeatAt: '2026-02-01T10:25:00.000Z',
      openCount: 1,
      activeSeconds: 60
    });
    this.researchEvents.push({
      id: `ev-vig-${participantId}`,
      participantId,
      eventType: 'vignette_submitted',
      stage: 6,
      caseId: 'post-01'
    });
  }

  participantSelfWithdraw(): { status: 'withdrawn_deleted' | 'no_enrollment_record'; removedParticipantId: string | null; deletedRows?: number } {
    if (!this.currentAuthUid || !this.currentIsAnonymous) {
      throw new Error('Participant self-withdrawal is restricted to anonymous participant sessions.');
    }
    if (this.teamMembers.some(m => m.authUserId === this.currentAuthUid)) {
      throw new Error('Research team accounts cannot invoke participant self-withdrawal.');
    }
    const idx = this.participants.findIndex(p => p.authUserId === this.currentAuthUid);
    if (idx < 0) {
      return { status: 'no_enrollment_record', removedParticipantId: null, deletedRows: 0 };
    }
    const target = this.participants[idx];
    if (
      target.completed !== false ||
      !target.completionStatus ||
      (target.completionStatus !== 'registered' && target.completionStatus !== 'in_progress') ||
      target.completedAt != null ||
      target.vignettesCompletedAt != null
    ) {
      throw new Error('Completed or finalized study records cannot be self-withdrawn.');
    }

    // Cascade delete strictly scoped to this incomplete participant
    this.participants.splice(idx, 1);
    const deletedRows = 1;
    this.questionnaires = this.questionnaires.filter(q => q.participantId !== target.id);
    this.aiInteractions = this.aiInteractions.filter(ai => ai.participantId !== target.id);
    this.followupEvents = this.followupEvents.filter(fe => fe.participantId !== target.id);
    this.vignetteAnswers = this.vignetteAnswers.filter(v => v.participantId !== target.id);
    this.caseTimers = this.caseTimers.filter(t => t.participantId !== target.id);
    this.researchEvents = this.researchEvents.filter(ev => ev.participantId !== target.id);

    return { status: 'withdrawn_deleted', removedParticipantId: target.id, deletedRows };
  }
}

test('participant_self_withdrawal_migration.sql defines secure self-withdraw RPC, ROW_COUNT check, NULL/unexpected completion guards, and zero migration-time mutations', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'participant_self_withdrawal_migration.sql'),
    'utf8'
  );

  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.participant_self_withdraw\(\)/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path = public, pg_temp/i);
  assert.match(sql, /\(auth\.jwt\(\) ->> 'is_anonymous'\)::BOOLEAN IS NOT TRUE/i);
  assert.match(sql, /v_participant\.completed IS NOT FALSE/i);
  assert.match(sql, /v_participant\.completion_status IS NULL/i);
  assert.match(sql, /v_participant\.completion_status NOT IN \('registered', 'in_progress'\)/i);
  assert.match(sql, /v_participant\.completed_at IS NOT NULL/i);
  assert.match(sql, /v_participant\.vignettes_completed_at IS NOT NULL/i);
  assert.match(sql, /GET DIAGNOSTICS v_deleted_count = ROW_COUNT;/i);
  assert.match(sql, /IF v_deleted_count <> 1 THEN/i);
  assert.match(sql, /DELETE FROM public\.participants[\s\S]*AND completed IS FALSE[\s\S]*AND completion_status IN \('registered', 'in_progress'\)/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.participant_self_withdraw\(\) FROM PUBLIC, anon;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.participant_self_withdraw\(\) TO authenticated;/i);

  // Ensure DELETE appears ONLY inside the function body and zero UPDATE/TRUNCATE exist in migration
  const deleteMatches = sql.match(/\bDELETE\s+FROM\b/gi) || [];
  assert.equal(deleteMatches.length, 1, 'Migration must only contain the single scoped DELETE inside participant_self_withdraw()');
  assert.equal(/\bTRUNCATE\b/i.test(sql), false);
  assert.equal(/\bUPDATE\s+public\./i.test(sql), false);
});

test('ParticipantFlow and App implement persistent Withdraw from Study button, exact confirmation copy, and session reset', () => {
  const flow = fs.readFileSync(
    path.join(process.cwd(), 'src/components/participant/ParticipantFlow.tsx'),
    'utf8'
  );
  const app = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');

  assert.ok(flow.includes('Withdraw from Study'), 'ParticipantFlow must include "Withdraw from Study" button');
  assert.ok(
    flow.includes(
      'You are about to withdraw from this study. Your incomplete responses will not be submitted for research analysis. Are you sure you want to withdraw?'
    ),
    'ParticipantFlow must show exact withdrawal confirmation prompt'
  );
  assert.ok(flow.includes('Yes, Withdraw'), 'Confirmation modal must include "Yes, Withdraw"');
  assert.ok(flow.includes('No, Continue Study'), 'Confirmation modal must include "No, Continue Study"');
  assert.ok(
    flow.includes('You have successfully withdrawn from the study. Thank you for your time.'),
    'Withdrawn screen must display exact confirmation message'
  );
  assert.ok(
    flow.includes('isParticipantCompletedForWithdrawal(currentParticipant)') &&
      flow.includes('stage < 8 && !isParticipantCompleted && !hasSelfWithdrawn'),
    'Withdraw button must be available across all 7 sections and hidden when completed or already withdrawn'
  );
  assert.ok(flow.includes('selfWithdrawLockRef'), 'ParticipantFlow must block late heartbeats/writes after withdrawal');
  assert.ok(app.includes('handleParticipantSelfWithdrawn'), 'App must clear referral/session state upon self-withdrawal');
});

test('Withdrawal at Section 1, Section 3, and Section 4 cancels pending enrollment without creating participant records', () => {
  const db = new SelfWithdrawalFlowHarness();

  // Seed an existing completed participant owned by Dr. Nasir that MUST remain completely untouched
  db.startAnonymousSession();
  const existingCompleted = db.enrollParticipant('link-1');
  existingCompleted.completed = true;
  existingCompleted.completionStatus = 'completed';
  existingCompleted.currentStage = 7;
  db.signOut();

  const initialEnrollCount = db.enrollCallCount;

  // Test Section 1 (Welcome): start anonymous session, withdraw before proceeding
  db.startAnonymousSession();
  let result = db.participantSelfWithdraw();
  assert.equal(result.status, 'no_enrollment_record');
  db.signOut();
  assert.equal(db.enrollCallCount, initialEnrollCount);
  assert.equal(db.participants.length, 1);

  // Test Section 3 (Consent): user reached Consent, clicks Withdraw from Study -> Yes, Withdraw
  db.startAnonymousSession();
  result = db.participantSelfWithdraw();
  assert.equal(result.status, 'no_enrollment_record');
  db.signOut();
  assert.equal(db.enrollCallCount, initialEnrollCount);
  assert.equal(db.participants.length, 1);

  // Test Section 4 (Registration Profile draft): user filled Q1-Q5 draft, withdraws before Questionnaire submission
  db.startAnonymousSession();
  result = db.participantSelfWithdraw();
  assert.equal(result.status, 'no_enrollment_record');
  db.signOut();
  assert.equal(db.enrollCallCount, initialEnrollCount);
  assert.equal(db.participants.length, 1);
  assert.equal(db.participants[0].id, existingCompleted.id);
  assert.equal(db.participants[0].completed, true);
});

test('Withdrawal at Section 7 removes incomplete participant and partial child rows while preserving completed participants, attribution, analytics, and exports', () => {
  const db = new SelfWithdrawalFlowHarness();

  // 1. Completed participant under Dr. Nasir (must survive untouched)
  const completedAnonUid = db.startAnonymousSession();
  const completedP = db.enrollParticipant('link-1');
  db.savePartialProgressThroughCdssAndPartialVignette(completedP.id);
  completedP.completed = true;
  completedP.completionStatus = 'completed';
  completedP.currentStage = 7;
  completedP.vignettesCompletedAt = '2026-02-01T10:35:00.000Z';
  completedP.completedAt = '2026-02-01T10:35:00.000Z';
  db.signOut();

  // Verify completed participant (and NULL/unexpected completion states) cannot self-withdraw
  db.currentAuthUid = completedAnonUid;
  db.currentIsAnonymous = true;
  assert.throws(() => db.participantSelfWithdraw(), /Completed or finalized study records cannot be self-withdrawn/);

  const originalStatus = completedP.completionStatus;
  (completedP as unknown as { completed: unknown }).completed = null;
  assert.throws(() => db.participantSelfWithdraw(), /Completed or finalized study records cannot be self-withdrawn/);
  completedP.completed = false;
  (completedP as unknown as { completionStatus: unknown }).completionStatus = 'unexpected_state';
  assert.throws(() => db.participantSelfWithdraw(), /Completed or finalized study records cannot be self-withdrawn/);
  completedP.completed = true;
  completedP.completionStatus = originalStatus;
  db.signOut();

  // 2. Second participant reaches Section 7 (incomplete) and withdraws
  db.startAnonymousSession();
  const section7IncompleteP = db.enrollParticipant(null);
  db.savePartialProgressThroughCdssAndPartialVignette(section7IncompleteP.id);
  assert.equal(db.participants.length, 2);

  const withdrawResult = db.participantSelfWithdraw();
  db.signOut();

  assert.equal(withdrawResult.status, 'withdrawn_deleted');
  assert.equal(withdrawResult.removedParticipantId, section7IncompleteP.id);

  // Confirm withdrawn participant & ALL partial child rows are removed
  assert.equal(db.participants.length, 1);
  assert.equal(db.participants[0].id, completedP.id);
  assert.equal(db.questionnaires.some(q => q.participantId === section7IncompleteP.id), false);
  assert.equal(db.aiInteractions.some(ai => ai.participantId === section7IncompleteP.id), false);
  assert.equal(db.followupEvents.some(fe => fe.participantId === section7IncompleteP.id), false);
  assert.equal(db.vignetteAnswers.some(v => v.participantId === section7IncompleteP.id), false);
  assert.equal(db.caseTimers.some(t => t.participantId === section7IncompleteP.id), false);
  assert.equal(db.researchEvents.some(ev => ev.participantId === section7IncompleteP.id), false);

  // Completed participant's records & researcher attribution remain completely intact
  assert.equal(db.questionnaires.length, 1);
  assert.equal(db.aiInteractions.length, 1);
  assert.equal(db.vignetteAnswers.length, 1);
  assert.equal(db.teamMembers.length, 1);
  assert.equal(db.recruitmentLinks.length, 1);

  // Confirm withdrawn session cannot accidentally continue or re-withdraw
  assert.throws(() => db.participantSelfWithdraw(), /restricted to anonymous participant sessions/);

  // Verify workflow counts, analytics, and CSV/ZIP exports reflect ONLY the completed participant
  const workflowStats = computeParticipantWorkflowStats(db.participants);
  assert.deepEqual(workflowStats, {
    totalRecruited: 1,
    started: 1,
    inProgress: 0,
    completed: 1,
    notStarted: 0,
    withdrawn: 0
  });

  const analytics = computeAnalytics(
    db.participants,
    db.questionnaires,
    db.aiInteractions,
    db.vignetteAnswers,
    INITIAL_CLINICAL_CASES
  );
  assert.equal(analytics.totalEnrolled, 1);
  assert.equal(analytics.completedCount, 1);

  const masterRows = buildMasterDatasetCsvRows({
    participants: db.participants,
    questionnaires: db.questionnaires,
    aiInteractions: db.aiInteractions,
    followupEvents: db.followupEvents,
    vignetteAnswers: db.vignetteAnswers,
    caseTimers: db.caseTimers,
    researchEvents: db.researchEvents,
    teamMembers: db.teamMembers,
    recruitmentLinks: db.recruitmentLinks,
    cases: INITIAL_CLINICAL_CASES,
    isDemoMode: false
  });
  assert.equal(masterRows.length, 1);
  assert.equal(masterRows[0].participant_id, completedP.id);

  const zipEntries = buildCompleteExportZipEntries({
    participants: db.participants,
    questionnaires: db.questionnaires,
    aiInteractions: db.aiInteractions,
    followupEvents: db.followupEvents,
    vignetteAnswers: db.vignetteAnswers,
    caseTimers: db.caseTimers,
    researchEvents: db.researchEvents,
    teamMembers: db.teamMembers,
    recruitmentLinks: db.recruitmentLinks,
    cases: INITIAL_CLINICAL_CASES,
    isDemoMode: false
  });
  for (const entry of zipEntries) {
    if (entry.name.endsWith('.csv')) {
      const text =
        typeof entry.content === 'string'
          ? entry.content
          : new TextDecoder().decode(entry.content);
      assert.equal(text.includes(section7IncompleteP.id), false);
    }
  }
});

test('Demo mode removeIncompleteDemoParticipant removes incomplete demo participant across Section 4 and Section 7 while protecting completed participants', async () => {
  installMemoryLocalStorage();
  const { researchStore } = await import('../src/services/researchStore.ts');

  const completedDemo: Participant = {
    id: 'demo-p-complete',
    code: 'DOC-9001',
    designation: 'Consultant',
    specialty: 'General Medicine',
    yearsSinceMbbsBracket: '6–10 years',
    institutionType: 'Teaching hospital',
    formalGenAiTraining: false,
    consentGiven: true,
    isDemo: true,
    createdAt: '2026-02-01T10:00:00.000Z',
    completed: true,
    completionStatus: 'completed',
    currentStage: 7
  };
  const sec4DraftDemo: Participant = {
    id: 'demo-p-sec4',
    code: 'DOC-9002',
    designation: 'Junior Resident',
    specialty: 'General Medicine',
    yearsSinceMbbsBracket: '1–5 years',
    institutionType: 'Teaching hospital',
    formalGenAiTraining: false,
    consentGiven: true,
    isDemo: true,
    createdAt: '2026-02-01T10:05:00.000Z',
    completed: false,
    currentStage: 4
  };
  const sec7IncompleteDemo: Participant = {
    ...sec4DraftDemo,
    id: 'demo-p-sec7',
    code: 'DOC-9003',
    currentStage: 6,
    completionStatus: 'in_progress'
  };

  researchStore.saveParticipant(completedDemo);
  researchStore.saveParticipant(sec4DraftDemo);
  researchStore.saveParticipant(sec7IncompleteDemo);
  researchStore.saveQuestionnaire({
    id: 'q-sec7',
    participantId: sec7IncompleteDemo.id,
    isDemo: true,
    designation: 'Junior Resident',
    specialty: 'General Medicine',
    yearsSinceMbbsBracket: '1–5 years',
    hospitalType: 'Teaching hospital',
    formalGenAiTraining: false,
    usedGenAiLast3Months: false,
    createdAt: '2026-02-01T10:06:00.000Z'
  });
  researchStore.saveAiInteraction({
    id: 'ai-sec7',
    participantId: sec7IncompleteDemo.id,
    caseId: 'sim-04',
    isDemo: true,
    aiAgreement: 'Completely agree',
    finalDiagnosis: 'Hyperosmolar Hyperglycaemic State (HHS)',
    finalConfidence: 4,
    willVerify: false,
    verificationTargets: '',
    switchedDiagnosis: false,
    completedAt: '2026-02-01T10:10:00.000Z'
  });
  researchStore.saveVignetteAnswer({
    id: 'vig-sec7',
    participantId: sec7IncompleteDemo.id,
    caseId: 'post-01',
    stage: 'post_ai',
    isDemo: true,
    mostLikelyDiagnosis: 'STEMI',
    redFlags: 'Shock',
    nextStep: 'PCI',
    confidence: 4,
    submittedAt: '2026-02-01T10:15:00.000Z'
  });

  // Completed demo record cannot be deleted by participant self-withdrawal
  assert.throws(
    () => researchStore.removeIncompleteDemoParticipant(completedDemo.id),
    /Completed study submissions cannot be self-withdrawn/
  );

  // Section 4 incomplete participant removal
  assert.equal(researchStore.removeIncompleteDemoParticipant(sec4DraftDemo.id), true);
  assert.equal(
    researchStore.getParticipants(true).some(p => p.id === sec4DraftDemo.id),
    false
  );

  // Section 7 incomplete participant + partial responses removal
  assert.equal(researchStore.removeIncompleteDemoParticipant(sec7IncompleteDemo.id), true);
  assert.equal(
    researchStore.getParticipants(true).some(p => p.id === sec7IncompleteDemo.id),
    false
  );
  assert.equal(
    researchStore.getQuestionnaires(true).some(q => q.participantId === sec7IncompleteDemo.id),
    false
  );
  assert.equal(
    researchStore.getAiInteractions(true).some(r => r.participantId === sec7IncompleteDemo.id),
    false
  );
  assert.equal(
    researchStore.getVignetteAnswers(true).some(v => v.participantId === sec7IncompleteDemo.id),
    false
  );

  // Completed participant survives
  assert.equal(
    researchStore.getParticipants(true).some(p => p.id === completedDemo.id),
    true
  );
});

test('parseParticipantSelfWithdrawRpcResponse accepts valid statuses and rejects malformed or unexpected RPC payloads', () => {
  const deleted = parseParticipantSelfWithdrawRpcResponse({
    status: 'withdrawn_deleted',
    removed_participant_id: '11111111-1111-1111-1111-111111111111',
    deleted_rows: 1
  });
  assert.deepEqual(deleted, {
    status: 'withdrawn_deleted',
    removedParticipantId: '11111111-1111-1111-1111-111111111111',
    deletedRows: 1
  });

  const noRecord = parseParticipantSelfWithdrawRpcResponse({
    status: 'no_enrollment_record',
    removed_participant_id: null,
    deleted_rows: 0
  });
  assert.deepEqual(noRecord, {
    status: 'no_enrollment_record',
    removedParticipantId: null,
    deletedRows: 0
  });

  for (const invalid of [
    null,
    undefined,
    'withdrawn_deleted',
    [],
    {},
    { status: 'unexpected_status' },
    { status: 'ok', removed_participant_id: null },
    { status: 'withdrawn_deleted', removed_participant_id: null, deleted_rows: 1 },
    { status: 'withdrawn_deleted', removed_participant_id: '', deleted_rows: 1 },
    { status: 'withdrawn_deleted', removed_participant_id: 'abc', deleted_rows: 0 },
    { status: 'withdrawn_deleted', removed_participant_id: 'abc', deleted_rows: 2 },
    { status: 'no_enrollment_record', removed_participant_id: 'abc', deleted_rows: 0 },
    { status: 'no_enrollment_record', removed_participant_id: null, deleted_rows: 1 }
  ]) {
    assert.throws(
      () => parseParticipantSelfWithdrawRpcResponse(invalid),
      /Unexpected|did not confirm|did not delete/i
    );
  }
});

test('shouldInvokeSelfWithdrawRpc and isParticipantCompletedForWithdrawal enforce unhydrated anonymous RPC and completed guards', () => {
  // Anonymous session active with null currentParticipant MUST invoke RPC (covers unhydrated or pre-enrollment anon sessions)
  assert.equal(shouldInvokeSelfWithdrawRpc(false, 'anonymous_participant'), true);
  // Hydrated participant record MUST invoke RPC
  assert.equal(shouldInvokeSelfWithdrawRpc(true, 'anonymous_participant'), true);
  assert.equal(shouldInvokeSelfWithdrawRpc(true, 'none'), true);
  // Pre-enrollment without anonymous session safely skips RPC
  assert.equal(shouldInvokeSelfWithdrawRpc(false, 'none'), false);
  assert.equal(shouldInvokeSelfWithdrawRpc(false, 'authenticated_user'), false);

  // Completed guard checks BOTH completed boolean AND completionStatus === 'completed'
  assert.equal(
    isParticipantCompletedForWithdrawal({ completed: true, completionStatus: 'in_progress' }),
    true
  );
  assert.equal(
    isParticipantCompletedForWithdrawal({ completed: false, completionStatus: 'completed' }),
    true
  );
  assert.equal(
    isParticipantCompletedForWithdrawal({ completed: false, completionStatus: 'registered' }),
    false
  );
  assert.equal(
    isParticipantCompletedForWithdrawal({ completed: false, completionStatus: 'in_progress' }),
    false
  );
  assert.equal(isParticipantCompletedForWithdrawal(null), false);
});

test('Frontend withdrawal safeguards block post-withdrawal restore flash, pause timers, lock stage navigation, and surface sign-out errors safely', () => {
  const flow = fs.readFileSync(
    path.join(process.cwd(), 'src/components/participant/ParticipantFlow.tsx'),
    'utf8'
  );
  const timer = fs.readFileSync(
    path.join(process.cwd(), 'src/hooks/useCaseActiveTimer.ts'),
    'utf8'
  );
  const stage6 = fs.readFileSync(
    path.join(process.cwd(), 'src/components/participant/Stage6AiSimulation.tsx'),
    'utf8'
  );
  const stage7 = fs.readFileSync(
    path.join(process.cwd(), 'src/components/participant/Stage7PostAiAssessment.tsx'),
    'utf8'
  );
  const service = fs.readFileSync(
    path.join(process.cwd(), 'src/services/supabaseResearchService.ts'),
    'utf8'
  );

  // 1. Session restoration skipped once withdrawn & withdrawn screen ordered before loading spinner
  assert.match(
    flow,
    /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(selfWithdrawLockRef\.current\s*\|\|\s*hasSelfWithdrawn\)\s*\{\s*setIsRestoringSession\(false\);\s*return;\s*\}/
  );
  const withdrawnScreenIdx = flow.indexOf('if (hasSelfWithdrawn) {');
  const restoringScreenIdx = flow.indexOf('if (!isDemoMode && (isRestoringSession || casesLoading))');
  assert.ok(withdrawnScreenIdx > 0 && restoringScreenIdx > withdrawnScreenIdx);

  // 2. Unhydrated anonymous session check before skipping RPC
  assert.ok(flow.includes('await researchStore.getAuthSessionType()'));
  assert.ok(flow.includes('shouldInvokeSelfWithdrawRpc(Boolean(currentParticipant), sessionType)'));

  // 3. Service validates RPC payload and throws on signOut error
  assert.ok(service.includes('parseParticipantSelfWithdrawRpcResponse(data)'));
  assert.match(service, /const\s*\{\s*error:\s*signOutError\s*\}\s*=\s*await\s+client\.auth\.signOut\(\)/);

  // 4. Timers paused during confirmation & withdrawal across Stage 6 and Stage 7
  assert.ok(flow.includes('isTimerPaused={showSelfWithdrawConfirm || isSelfWithdrawing || hasSelfWithdrawn}'));
  assert.ok(stage6.includes('isPaused: isTimerPaused'));
  assert.ok(stage7.includes('isPaused: isTimerPaused'));
  assert.ok(timer.includes('isPausedRef.current'));
  assert.match(timer, /if\s*\(!isPausedRef\.current\)\s*\{\s*void flushDelta\(caseId\);\s*\}/);

  // 5. Stage navigation protected by selfWithdrawLockRef and hasSelfWithdrawn
  assert.match(
    flow,
    /const handleJumpToStage = \(targetStage: number\) => \{\s*if \(selfWithdrawLockRef\.current \|\| hasSelfWithdrawn \|\| isSelfWithdrawing\) return;/
  );

  // 7. Sign-out failures surface warning + Retry Sign-Out without allowing study continuation
  assert.ok(flow.includes('selfWithdrawSignOutError'));
  assert.ok(flow.includes('Retry Sign-Out'));
  assert.ok(flow.includes('handleRetryWithdrawnSignOut'));
});

