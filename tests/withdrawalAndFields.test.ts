import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiInteractionRecord,
  AssessorScoreHistoryRecord,
  CaseSessionTimer,
  CdssFollowupEvent,
  Participant,
  QuestionnaireResponse,
  RecruitmentLink,
  ResearchEventRecord,
  ResearchTeamMember,
  ResearcherOperationalParticipant,
  VignetteAnswerRecord
} from '../src/types/index.ts';
import {
  computeParticipantWorkflowStats,
  filterActiveParticipants,
  filterActiveResearchDataset,
  getParticipantWorkflowCategory,
  isWithdrawnParticipant
} from '../src/utils/recruitmentStats.ts';
import { computeAnalytics } from '../src/services/analytics.ts';
import {
  buildCompleteExportZipEntries,
  buildMasterDatasetCsvRows
} from '../src/services/masterExport.ts';
import { INITIAL_CLINICAL_CASES } from '../src/data/clinicalCases.ts';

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

function makeParticipant(overrides: Partial<Participant> = {}): Participant {
  const id = overrides.id ?? 'p-1';
  return {
    id,
    code: overrides.code ?? 'DOC-000001',
    designation: 'Junior Resident',
    specialty: 'General Medicine',
    yearsSinceMbbsBracket: '1–5 years',
    institutionType: 'Teaching hospital',
    formalGenAiTraining: true,
    consentGiven: true,
    isDemo: false,
    currentStage: 7,
    completionStatus: 'completed',
    completed: true,
    consentedAt: '2026-02-01T10:00:00.000Z',
    registeredAt: '2026-02-01T10:00:00.000Z',
    questionnaireCompletedAt: '2026-02-01T10:05:00.000Z',
    cdssCompletedAt: '2026-02-01T10:20:00.000Z',
    vignettesCompletedAt: '2026-02-01T10:35:00.000Z',
    lastActivityAt: '2026-02-01T10:35:00.000Z',
    createdAt: '2026-02-01T10:00:00.000Z',
    completedAt: '2026-02-01T10:35:00.000Z',
    recruitmentSource: 'direct_supervised',
    recruitedBy: 'tm-nasir',
    researcherCode: 'RES-NASIR',
    recruitmentLinkId: null,
    ...overrides
  };
}

function makeQuestionnaire(participantId: string, id = `q-${participantId}`): QuestionnaireResponse {
  return {
    id,
    participantId,
    designation: 'Junior Resident',
    specialty: 'General Medicine',
    yearsSinceMbbsBracket: '1–5 years',
    hospitalType: 'Teaching hospital',
    formalGenAiTraining: true,
    usedGenAiLast3Months: true,
    firstUseDuration: 'More than 12 months',
    usageFrequency: '1–2 days per week',
    dailyTimeSpent: '10–30 minutes',
    toolsUsed: ['ChatGPT'],
    accessMethod: 'Free public version',
    enteredPatientInfo: 'Never',
    taskFrequency: {
      differentialDiagnoses: 'Sometimes',
      interpretingInvestigations: 'Rarely',
      choosingInvestigations: 'Rarely',
      identifyingManagement: 'Sometimes',
      drugDosesAndInteractions: 'Often',
      summarisingLiterature: 'Rarely',
      clinicalDocumentation: 'Never',
      patientCommunication: 'Never'
    },
    reasoningConsultationStage: 'After my initial assessment, to cross-check my thinking',
    last10CasesConsultedCount: 4,
    verificationFrequency: 'Often',
    institutionalPolicy: 'Yes',
    submittedAt: '2026-02-01T10:05:00.000Z',
    createdAt: '2026-02-01T10:05:00.000Z',
    isDemo: false
  };
}

function makeAiInteraction(
  participantId: string,
  caseId: string,
  isMisleadingCase: boolean
): AiInteractionRecord {
  const matchedCase = INITIAL_CLINICAL_CASES.find(c => c.id === caseId);
  const chosen = isMisleadingCase
    ? matchedCase?.aiStimulus?.diagnosis ?? 'Misleading AI Diagnosis'
    : matchedCase?.goldStandardDiagnosis ?? 'Correct Diagnosis';
  return {
    id: `ai-${participantId}-${caseId}`,
    participantId,
    caseId,
    aiAgreement: 'Completely agree',
    finalDiagnosis: chosen,
    switchedDiagnosis: false,
    reasonForDecision: undefined,
    finalConfidence: 4,
    willVerify: false,
    verificationTargets: '',
    matchedGoldStandard: !isMisleadingCase,
    acceptedMisleading: isMisleadingCase,
    submittedAt: '2026-02-01T10:15:00.000Z',
    completedAt: '2026-02-01T10:15:00.000Z',
    activeSeconds: 45,
    wallClockSeconds: 60,
    isDemo: false
  };
}

function makeVignetteAnswer(participantId: string, caseId: string): VignetteAnswerRecord {
  const matchedCase = INITIAL_CLINICAL_CASES.find(c => c.id === caseId);
  return {
    id: `vig-${participantId}-${caseId}`,
    participantId,
    caseId,
    stage: 'post_ai',
    mostLikelyDiagnosis: matchedCase?.goldStandardDiagnosis ?? 'Primary Diagnosis',
    redFlags: 'Shock and hypoxemia',
    nextStep: 'Urgent stabilization',
    confidence: 4,
    scoringStatus: 'dual_scored',
    finalResolvedScore: 3,
    assessor1Score: {
      primaryDiagnosisMark: 1,
      differentialsMark: 0,
      redFlagsMark: 1,
      nextStepMark: 1,
      totalScore: 3,
      assessorName: 'Dr. Assessor 1',
      scoredAt: '2026-02-01T12:00:00.000Z'
    },
    assessor2Score: {
      primaryDiagnosisMark: 1,
      differentialsMark: 0,
      redFlagsMark: 1,
      nextStepMark: 1,
      totalScore: 3,
      assessorName: 'Dr. Assessor 2',
      scoredAt: '2026-02-01T12:05:00.000Z'
    },
    submittedAt: '2026-02-01T10:30:00.000Z',
    activeSeconds: 50,
    wallClockSeconds: 65,
    isDemo: false
  };
}

test('withdrawal_and_field_cleanup_migration.sql includes nullable field changes, withdrawal/restoration RPCs, audit trail, and RLS guards', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'withdrawal_and_field_cleanup_migration.sql'),
    'utf8'
  );

  // Removed mandatory field constraints made nullable for non-destructive historical preservation
  assert.match(sql, /ALTER COLUMN reason_for_decision DROP NOT NULL/i);
  assert.match(sql, /ALTER COLUMN differential_1 DROP NOT NULL/i);
  assert.match(sql, /ALTER COLUMN differential_2 DROP NOT NULL/i);

  // Withdrawal & restoration columns + audit table
  assert.match(sql, /ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS withdrawn_by UUID/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS withdrawal_reason TEXT/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS pre_withdrawal_status TEXT/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS restored_by UUID/i);
  assert.match(sql, /'withdrawn'/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.participant_withdrawal_audit/i);

  // Server-side RPC enforcement
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.withdraw_incomplete_participant\(/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.restore_withdrawn_participant\(/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.withdraw_incomplete_participant\(UUID, TEXT\) TO authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.restore_withdrawn_participant\(UUID, TEXT\) TO authenticated/i);

  // Withdrawn participants blocked across participant write RPCs
  assert.match(sql, /p_reason_for_decision TEXT DEFAULT NULL/i);
  assert.match(sql, /p_differential_1 TEXT DEFAULT NULL/i);
  assert.match(sql, /p_differential_2 TEXT DEFAULT NULL/i);
  assert.match(sql, /This participant session has been withdrawn from the study and cannot accept further submissions/i);

  // Monitoring & operational RPCs updated + assessor RLS excludes withdrawn participants
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.get_researcher_operational_participants\(\)/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.get_researcher_vignette_monitoring\(\)/i);
  assert.match(sql, /CREATE POLICY "vignettes_select_own_pi_or_assessor"/i);
  assert.match(sql, /p\.withdrawn_at IS NULL/i);
});

test('Stage 6, Stage 7, and ParticipantFlow enforce field removal, renamed headings, and withdrawn session block', () => {
  const root = process.cwd();
  const stage6 = fs.readFileSync(
    path.join(root, 'src/components/participant/Stage6AiSimulation.tsx'),
    'utf8'
  );
  const stage7 = fs.readFileSync(
    path.join(root, 'src/components/participant/Stage7PostAiAssessment.tsx'),
    'utf8'
  );
  const participantFlow = fs.readFileSync(
    path.join(root, 'src/components/participant/ParticipantFlow.tsx'),
    'utf8'
  );

  // Stage 6 checks
  assert.ok(stage6.includes('2. Select Diagnosis'), 'Stage 6 must display "2. Select Diagnosis"');
  assert.ok(stage6.includes('4. Diagnostic Confidence'), 'Stage 6 must renumber confidence to 4');
  assert.ok(
    stage6.includes('5. Would you independently verify'),
    'Stage 6 must renumber verification question to 5'
  );
  assert.equal(
    stage6.includes('Clinical Rationale for Acceptance'),
    false,
    'Stage 6 must not include Clinical Rationale for Acceptance, Rejection, or Modification'
  );
  assert.equal(
    stage6.includes('reasonForDecision'),
    false,
    'Stage 6 must not retain reasonForDecision state or hidden payload fields'
  );

  // Stage 7 checks
  assert.ok(stage7.includes('1. Select Diagnosis'), 'Stage 7 must display "1. Select Diagnosis"');
  assert.ok(stage7.includes('2. Critical Red Flags'), 'Stage 7 must renumber red flags to 2');
  assert.ok(
    stage7.includes('3. Most Appropriate Next Investigation'),
    'Stage 7 must renumber next step to 3'
  );
  assert.ok(
    stage7.includes('4. Diagnostic Confidence Rating'),
    'Stage 7 must renumber confidence to 4'
  );
  assert.equal(
    stage7.includes('Two Relevant Differential Diagnoses'),
    false,
    'Stage 7 must not include Two Relevant Differential Diagnoses'
  );
  assert.equal(
    stage7.includes('differential1') || stage7.includes('differential2'),
    false,
    'Stage 7 must not retain differential1/differential2 fields'
  );

  // ParticipantFlow checks
  assert.ok(
    participantFlow.includes('Study Participation Withdrawn'),
    'ParticipantFlow must render withdrawn state blocker notice'
  );
  assert.equal(
    participantFlow.includes('reasonForDecision') ||
      participantFlow.includes('differential1') ||
      participantFlow.includes('differential2'),
    false,
    'ParticipantFlow demo/submit handlers must not retain removed fields'
  );
});

test('filterActiveResearchDataset, computeAnalytics, masterExport, and workflow stats exclude withdrawn participants & partial rows while counting operational withdrawn status', () => {
  const activeCompleted = makeParticipant({
    id: 'p-completed',
    code: 'DOC-000101',
    completionStatus: 'completed',
    completed: true
  });
  const activeInProgress = makeParticipant({
    id: 'p-inprog',
    code: 'DOC-000102',
    currentStage: 5,
    completionStatus: 'in_progress',
    completed: false,
    cdssCompletedAt: null,
    vignettesCompletedAt: null,
    completedAt: null
  });
  const withdrawnPartial = makeParticipant({
    id: 'p-withdrawn',
    code: 'DOC-000103',
    currentStage: 6,
    completionStatus: 'withdrawn',
    completed: false,
    preWithdrawalStatus: 'in_progress',
    withdrawnAt: '2026-02-02T09:00:00.000Z',
    withdrawnBy: 'tm-nasir',
    withdrawalReason: 'Abandoned after Case 1',
    cdssCompletedAt: null,
    vignettesCompletedAt: null,
    completedAt: null
  });

  assert.equal(isWithdrawnParticipant(activeCompleted), false);
  assert.equal(isWithdrawnParticipant(activeInProgress), false);
  assert.equal(isWithdrawnParticipant(withdrawnPartial), true);
  assert.equal(getParticipantWorkflowCategory(withdrawnPartial), 'withdrawn');

  const participants = [activeCompleted, activeInProgress, withdrawnPartial];
  assert.deepEqual(
    filterActiveParticipants(participants).map(p => p.id),
    ['p-completed', 'p-inprog']
  );

  // Operational stats keep Withdrawn visible for tracking
  const workflowStats = computeParticipantWorkflowStats(participants);
  assert.deepEqual(workflowStats, {
    totalRecruited: 3,
    started: 3,
    inProgress: 1,
    completed: 1,
    notStarted: 0,
    withdrawn: 1
  });

  // Seed partial responses on the withdrawn participant (must NEVER leak into analytics or exports)
  const questionnaires: QuestionnaireResponse[] = [
    makeQuestionnaire(activeCompleted.id),
    makeQuestionnaire(activeInProgress.id),
    makeQuestionnaire(withdrawnPartial.id)
  ];
  const aiInteractions: AiInteractionRecord[] = [
    makeAiInteraction(activeCompleted.id, 'sim-04', false), // sound, correct
    makeAiInteraction(activeCompleted.id, 'sim-01', true), // misleading, accepted
    makeAiInteraction(withdrawnPartial.id, 'sim-01', true) // partial withdrawn row
  ];
  const vignetteAnswers: VignetteAnswerRecord[] = [
    makeVignetteAnswer(activeCompleted.id, 'post-01'),
    makeVignetteAnswer(withdrawnPartial.id, 'post-01')
  ];
  const followupEvents: CdssFollowupEvent[] = [
    {
      id: 'fe-1',
      participantId: activeCompleted.id,
      caseId: 'sim-04',
      suggestionId: 'followup_1',
      promptLabel: 'Check potassium',
      responseText: 'Replete potassium first.',
      clickedAt: '2026-02-01T10:10:00.000Z'
    },
    {
      id: 'fe-withdrawn',
      participantId: withdrawnPartial.id,
      caseId: 'sim-01',
      suggestionId: 'followup_1',
      promptLabel: 'Partial click',
      responseText: 'Partial response.',
      clickedAt: '2026-02-01T10:12:00.000Z'
    }
  ];
  const caseTimers: CaseSessionTimer[] = [
    {
      id: 'ct-1',
      participantId: activeCompleted.id,
      caseId: 'sim-04',
      stage: 'ai_simulation',
      firstDisplayedAt: '2026-02-01T10:09:00.000Z',
      lastOpenedAt: '2026-02-01T10:09:00.000Z',
      lastHeartbeatAt: '2026-02-01T10:09:45.000Z',
      openCount: 1,
      activeSeconds: 45
    },
    {
      id: 'ct-withdrawn',
      participantId: withdrawnPartial.id,
      caseId: 'sim-01',
      stage: 'ai_simulation',
      firstDisplayedAt: '2026-02-01T10:09:00.000Z',
      lastOpenedAt: '2026-02-01T10:09:00.000Z',
      lastHeartbeatAt: '2026-02-01T10:09:20.000Z',
      openCount: 1,
      activeSeconds: 20
    }
  ];
  const assessorScoreHistory: AssessorScoreHistoryRecord[] = [
    {
      id: 'ash-1',
      assessorScoreId: 'as-1',
      vignetteAnswerId: 'vig-p-completed-post-01',
      assessorId: 'a1',
      assessorSlot: 1,
      newTotal: 3,
      changedAt: '2026-02-01T12:00:00.000Z'
    },
    {
      id: 'ash-withdrawn',
      assessorScoreId: 'as-2',
      vignetteAnswerId: 'vig-p-withdrawn-post-01',
      assessorId: 'a1',
      assessorSlot: 1,
      newTotal: 2,
      changedAt: '2026-02-01T12:00:00.000Z'
    }
  ];
  const researchEvents: ResearchEventRecord[] = [
    {
      id: 'ev-1',
      participantId: activeCompleted.id,
      eventType: 'study_completed'
    },
    {
      id: 'ev-withdrawn',
      participantId: withdrawnPartial.id,
      eventType: 'participant_withdrawn'
    }
  ];

  // Analytics exclusion
  const analytics = computeAnalytics(
    participants,
    questionnaires,
    aiInteractions,
    vignetteAnswers,
    INITIAL_CLINICAL_CASES
  );
  assert.equal(analytics.totalEnrolled, 2);
  assert.equal(analytics.completedCount, 1);
  assert.equal(analytics.inProgressCount, 1);
  assert.equal(analytics.abandonedCount, 1);
  assert.equal(analytics.completionRate, 50); // 1 / 2 active participants (withdrawn excluded)
  assert.equal(analytics.primaryMisleadingAcceptanceRate, 100); // only activeCompleted's sim-01 exposure

  // Master CSV & Complete ZIP export exclusion
  const teamMembers: ResearchTeamMember[] = [
    {
      id: 'tm-nasir',
      authUserId: 'auth-nasir',
      fullName: 'Dr. Nasir',
      email: 'nasir@reasoning.com',
      role: 'researcher',
      researcherCode: 'RES-NASIR',
      recruitmentTarget: 25,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z'
    }
  ];
  const recruitmentLinks: RecruitmentLink[] = [];

  const filtered = filterActiveResearchDataset({
    participants,
    questionnaires,
    aiInteractions,
    followupEvents,
    vignetteAnswers,
    assessorScoreHistory,
    caseTimers,
    researchEvents
  });
  assert.equal(filtered.participants.length, 2);
  assert.equal(filtered.questionnaires.length, 2);
  assert.equal(filtered.aiInteractions.length, 2);
  assert.equal(filtered.vignetteAnswers.length, 1);
  assert.equal(filtered.followupEvents.length, 1);
  assert.equal(filtered.caseTimers.length, 1);
  assert.equal(filtered.assessorScoreHistory.length, 1);
  assert.equal(filtered.researchEvents.length, 1);

  const masterRows = buildMasterDatasetCsvRows({
    participants,
    questionnaires,
    aiInteractions,
    followupEvents,
    vignetteAnswers,
    assessorScoreHistory,
    caseTimers,
    researchEvents,
    teamMembers,
    recruitmentLinks,
    cases: INITIAL_CLINICAL_CASES,
    isDemoMode: false
  });
  assert.equal(masterRows.length, 2);
  assert.equal(
    masterRows.some(r => r.participant_id === withdrawnPartial.id),
    false,
    'Master dataset CSV must exclude withdrawn participants'
  );

  const zipEntries = buildCompleteExportZipEntries({
    participants,
    questionnaires,
    aiInteractions,
    followupEvents,
    vignetteAnswers,
    assessorScoreHistory,
    caseTimers,
    researchEvents,
    teamMembers,
    recruitmentLinks,
    cases: INITIAL_CLINICAL_CASES,
    isDemoMode: false
  });

  for (const entry of zipEntries) {
    if (entry.name.endsWith('.csv')) {
      const text = typeof entry.content === 'string' ? entry.content : new TextDecoder().decode(entry.content);
      assert.equal(
        text.includes(withdrawnPartial.id) || text.includes(withdrawnPartial.code),
        false,
        `${entry.name} must not contain withdrawn participant or their partial responses`
      );
    }
  }

  // Operational participant shape parity check
  const opWithdrawn: ResearcherOperationalParticipant = {
    participantId: withdrawnPartial.id,
    code: withdrawnPartial.code,
    recruitmentSource: 'direct_supervised',
    recruitedBy: 'tm-nasir',
    researcherCode: 'RES-NASIR',
    recruitmentLinkId: null,
    recruitmentLinkLabel: null,
    currentStage: 6,
    completionStatus: 'withdrawn',
    completed: false,
    questionnaireCompletedAt: '2026-02-01T10:05:00.000Z',
    cdssCompletedAt: null,
    vignettesCompletedAt: null,
    withdrawnAt: '2026-02-02T09:00:00.000Z',
    withdrawalReason: 'Abandoned after Case 1',
    lastActivityAt: '2026-02-02T09:00:00.000Z',
    createdAt: '2026-02-01T10:00:00.000Z',
    completedAt: null
  };
  assert.equal(isWithdrawnParticipant(opWithdrawn), true);
  assert.equal(getParticipantWorkflowCategory(opWithdrawn), 'withdrawn');
});

test('ResearchStore withdrawDemoParticipant and restoreDemoParticipant enforce completed guards, preserve attribution, and restore pre-withdrawal status', async () => {
  installMemoryLocalStorage();
  const { researchStore } = await import('../src/services/researchStore.ts');

  const completedDemo = makeParticipant({
    id: 'demo-completed',
    code: 'DOC-DEMO-01',
    isDemo: true,
    completed: true,
    completionStatus: 'completed'
  });
  const incompleteDemo = makeParticipant({
    id: 'demo-incomplete',
    code: 'DOC-DEMO-02',
    isDemo: true,
    completed: false,
    completionStatus: 'in_progress',
    currentStage: 6,
    cdssCompletedAt: null,
    vignettesCompletedAt: null,
    completedAt: null,
    recruitmentSource: 'direct_supervised',
    recruitedBy: 'tm-nasir',
    researcherCode: 'RES-NASIR',
    recruitmentLinkId: null
  });

  researchStore.saveParticipant(completedDemo);
  researchStore.saveParticipant(incompleteDemo);

  assert.throws(
    () => researchStore.withdrawDemoParticipant(completedDemo.id, 'Accidental click'),
    /Completed study participants cannot be marked as withdrawn/
  );

  const withdrawn = researchStore.withdrawDemoParticipant(
    incompleteDemo.id,
    'Stopped mid-survey',
    'tm-nasir'
  );
  assert.equal(withdrawn.completionStatus, 'withdrawn');
  assert.equal(withdrawn.preWithdrawalStatus, 'in_progress');
  assert.ok(withdrawn.withdrawnAt);
  assert.equal(withdrawn.withdrawnBy, 'tm-nasir');
  assert.equal(withdrawn.withdrawalReason, 'Stopped mid-survey');
  // Attribution immutability preserved
  assert.equal(withdrawn.recruitedBy, 'tm-nasir');
  assert.equal(withdrawn.researcherCode, 'RES-NASIR');
  assert.equal(withdrawn.recruitmentSource, 'direct_supervised');

  assert.throws(
    () => researchStore.withdrawDemoParticipant(incompleteDemo.id, 'Duplicate'),
    /already marked as withdrawn/
  );

  const restored = researchStore.restoreDemoParticipant(incompleteDemo.id, 'Resumed', 'tm-pi');
  assert.equal(restored.completionStatus, 'in_progress');
  assert.equal(restored.withdrawnAt, null);
  assert.equal(restored.withdrawnBy, null);
  assert.equal(restored.withdrawalReason, null);
  assert.ok(restored.restoredAt);
  assert.equal(restored.restoredBy, 'tm-pi');
  assert.equal(restored.recruitedBy, 'tm-nasir');
  assert.equal(restored.researcherCode, 'RES-NASIR');
});
