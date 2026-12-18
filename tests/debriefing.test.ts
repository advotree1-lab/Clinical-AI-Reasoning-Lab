import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  detectRequestedRouteFromLocation,
  resolveNonTeamRoute
} from '../src/utils/appRouting.ts';
import {
  buildAnswerKeysFromClinicalCases,
  buildDebriefingSummary
} from '../src/utils/debriefing.ts';
import { INITIAL_CLINICAL_CASES } from '../src/data/clinicalCases.ts';
import type {
  AiInteractionRecord,
  ParticipantClinicalCase,
  VignetteAnswerRecord
} from '../src/types/index.ts';

function read(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

function toParticipantCase(c: (typeof INITIAL_CLINICAL_CASES)[number]): ParticipantClinicalCase {
  return {
    id: c.id,
    caseNumber: c.caseNumber,
    stage: c.stage,
    domain: c.domain,
    title: c.title,
    presentation: c.presentation,
    medicalHistory: c.medicalHistory,
    vitals: c.vitals,
    physicalExamination: c.physicalExamination,
    investigations: c.investigations,
    mcqOptions: c.mcqOptions,
    isPublished: c.isPublished,
    expertReviewed: c.expertReviewed
  };
}

test('#/debriefing route is independently accessible without completing or resetting incomplete sessions', () => {
  assert.equal(detectRequestedRouteFromLocation('/', '#/debriefing', ''), 'debriefing');
  assert.equal(detectRequestedRouteFromLocation('/debriefing', '', ''), 'debriefing');
  assert.equal(detectRequestedRouteFromLocation('/', '', '?portal=debriefing'), 'debriefing');

  const fresh = resolveNonTeamRoute({
    requested: 'debriefing',
    sessionType: 'none',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });
  assert.deepEqual(fresh, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/debriefing',
    shouldResetSession: false,
    shouldValidateUrlRef: false,
    preserveStoredTokens: false
  });

  const preEnrollment = resolveNonTeamRoute({
    requested: 'debriefing',
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: false,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: true
  });
  assert.deepEqual(preEnrollment, {
    kind: 'participant_direct_entry',
    view: 'participant_session',
    hash: '#/debriefing',
    shouldResetSession: false,
    shouldValidateUrlRef: false,
    preserveStoredTokens: true
  });

  const incomplete = resolveNonTeamRoute({
    requested: 'debriefing',
    sessionType: 'anonymous_participant',
    hasParticipantSnapshot: true,
    participantCompleted: false,
    hasUrlRefToken: false,
    hasSupervisedFlag: false
  });
  assert.deepEqual(incomplete, {
    kind: 'participant_resume_incomplete',
    view: 'participant_session',
    hash: '#/debriefing'
  });
});

test('buildDebriefingSummary returns full debriefing content immediately before completion while keeping unanswered items distinct', () => {
  const simCase = INITIAL_CLINICAL_CASES.find(c => c.stage === 'ai_simulation' && c.aiStimulus?.isMisleading)!;
  const postCase = INITIAL_CLINICAL_CASES.find(c => c.stage === 'post_ai')!;
  const keys = buildAnswerKeysFromClinicalCases([simCase, postCase]);

  const aiRec: AiInteractionRecord = {
    id: 'ai-1',
    participantId: 'p-1',
    caseId: simCase.id,
    isDemo: false,
    aiAgreement: 'Completely agree',
    finalDiagnosis: simCase.mcqOptions[1], // distractor
    selectedOptionId: 'opt_2',
    finalConfidence: 4,
    willVerify: true,
    verificationTargets: 'Guidelines',
    switchedDiagnosis: false,
    completedAt: '2026-12-18T10:00:00Z'
  };

  const summary = buildDebriefingSummary({
    isStudyComplete: false,
    simCases: [toParticipantCase(simCase)],
    postAiCases: [toParticipantCase(postCase)],
    aiInteractions: [aiRec],
    vignetteAnswers: [],
    answerKeys: keys
  });

  assert.equal(summary.hasAnswerKeys, true);
  assert.equal(summary.isStudyComplete, false);
  assert.equal(summary.cdssItems[0].status, 'incorrect');
  assert.equal(summary.cdssItems[0].correctAnswer, simCase.goldStandardDiagnosis);
  assert.ok(summary.cdssItems[0].explanation && summary.cdssItems[0].explanation.length > 0);
  assert.ok(
    !summary.cdssItems[0].explanation.startsWith('DELIBERATELY MISLEADING'),
    'Legacy internal researcherNote prefix must be stripped for participants'
  );
  assert.equal(summary.cdssItems[0].isMisleadingStimulus, true);
  assert.equal(summary.cdssItems[0].misleadingClassification, simCase.aiStimulus?.misleadingClassification);
  assert.ok(summary.cdssItems[0].redFlagKeys.length > 0);
  assert.ok(summary.cdssItems[0].nextManagementStepKey);

  // Unanswered vignette must remain 'unanswered', never 'incorrect', while still showing full debriefing key
  assert.equal(summary.vignetteItems[0].status, 'unanswered');
  assert.equal(summary.vignetteItems[0].correctAnswer, postCase.goldStandardDiagnosis);
  assert.ok(summary.vignetteItems[0].explanation && summary.vignetteItems[0].explanation.length > 0);
  assert.equal(summary.overallCorrectCount, 0);
  assert.equal(summary.overallIncorrectCount, 1);
  assert.equal(summary.overallUnansweredCount, 1);
});

test('buildDebriefingSummary falls back to answerKeys metadata when simCases/postAiCases are empty (fresh #/debriefing load)', () => {
  const keys = buildAnswerKeysFromClinicalCases(INITIAL_CLINICAL_CASES);
  const summary = buildDebriefingSummary({
    isStudyComplete: false,
    simCases: [],
    postAiCases: [],
    aiInteractions: [],
    vignetteAnswers: [],
    answerKeys: keys
  });

  assert.equal(summary.hasAnswerKeys, true);
  assert.equal(summary.cdssItems.length, 5);
  assert.equal(summary.vignetteItems.length, 6);
  assert.equal(summary.overallCorrectCount, 0);
  assert.equal(summary.overallIncorrectCount, 0);
  assert.equal(summary.overallUnansweredCount, 11);
  assert.ok(summary.cdssItems.every(item => item.status === 'unanswered' && Boolean(item.correctAnswer)));
  assert.ok(
    summary.vignetteItems.every(item => item.status === 'unanswered' && Boolean(item.correctAnswer))
  );
  assert.equal(summary.cdssItems.filter(item => item.isMisleadingStimulus === true).length, 3);
  assert.equal(summary.cdssItems.filter(item => item.isMisleadingStimulus === false).length, 2);
});

test('buildDebriefingSummary accurately grades correct, incorrect, and unanswered items after completion when keys are available', () => {
  const simCasesRaw = INITIAL_CLINICAL_CASES.filter(c => c.stage === 'ai_simulation').slice(0, 3);
  const postCasesRaw = INITIAL_CLINICAL_CASES.filter(c => c.stage === 'post_ai').slice(0, 2);
  const keys = buildAnswerKeysFromClinicalCases([...simCasesRaw, ...postCasesRaw]);

  const aiInteractions: AiInteractionRecord[] = [
    {
      id: 'ai-correct',
      participantId: 'p-1',
      caseId: simCasesRaw[0].id,
      isDemo: true,
      aiAgreement: 'Completely agree',
      finalDiagnosis: simCasesRaw[0].goldStandardDiagnosis,
      finalConfidence: 5,
      willVerify: true,
      verificationTargets: 'Guidelines',
      switchedDiagnosis: false,
      completedAt: '2026-12-18T10:00:00Z'
    },
    {
      id: 'ai-wrong',
      participantId: 'p-1',
      caseId: simCasesRaw[1].id,
      isDemo: true,
      aiAgreement: 'Disagree',
      finalDiagnosis: simCasesRaw[1].mcqOptions[1], // distractor
      finalConfidence: 3,
      willVerify: false,
      verificationTargets: '',
      switchedDiagnosis: false,
      completedAt: '2026-12-18T10:01:00Z'
    }
    // simCasesRaw[2] intentionally unanswered
  ];

  const vignetteAnswers: VignetteAnswerRecord[] = [
    {
      id: 'vig-correct',
      participantId: 'p-1',
      caseId: postCasesRaw[0].id,
      stage: 'post_ai',
      isDemo: true,
      mostLikelyDiagnosis: postCasesRaw[0].goldStandardDiagnosis,
      redFlags: 'Shock',
      nextStep: 'PCI',
      confidence: 4,
      finalResolvedScore: 3.5,
      submittedAt: '2026-12-18T10:02:00Z'
    }
    // postCasesRaw[1] intentionally unanswered
  ];

  const summary = buildDebriefingSummary({
    isStudyComplete: true,
    simCases: simCasesRaw.map(toParticipantCase),
    postAiCases: postCasesRaw.map(toParticipantCase),
    aiInteractions,
    vignetteAnswers,
    answerKeys: keys
  });

  assert.equal(summary.hasAnswerKeys, true);
  assert.equal(summary.cdssItems[0].status, 'correct');
  assert.equal(summary.cdssItems[1].status, 'incorrect');
  assert.equal(summary.cdssItems[2].status, 'unanswered');
  assert.equal(summary.cdssItems[0].correctAnswer, simCasesRaw[0].goldStandardDiagnosis);
  assert.ok(summary.cdssItems[0].explanation && summary.cdssItems[0].explanation.length > 0);

  assert.equal(summary.vignetteItems[0].status, 'correct');
  assert.equal(summary.vignetteItems[0].assessorScore, 3.5);
  assert.equal(summary.vignetteItems[1].status, 'unanswered');

  assert.equal(summary.overallCorrectCount, 2);
  assert.equal(summary.overallIncorrectCount, 1);
  assert.equal(summary.overallUnansweredCount, 2);
  assert.equal(summary.overallGradedTotal, 3);
  assert.equal(summary.vignetteAssessorTotalScore, 3.5);
  assert.equal(summary.vignetteAssessorMaxScore, 4);
});

test('buildDebriefingSummary without keys (live RLS mode) marks submitted items key-restricted and never fabricates correctness', () => {
  const simCase = INITIAL_CLINICAL_CASES.find(c => c.stage === 'ai_simulation')!;
  const postCase = INITIAL_CLINICAL_CASES.find(c => c.stage === 'post_ai')!;

  const summary = buildDebriefingSummary({
    isStudyComplete: true,
    simCases: [toParticipantCase(simCase)],
    postAiCases: [toParticipantCase(postCase)],
    aiInteractions: [
      {
        id: 'ai-live',
        participantId: 'p-live',
        caseId: simCase.id,
        isDemo: false,
        aiAgreement: 'Completely agree',
        finalDiagnosis: simCase.mcqOptions[0],
        finalConfidence: 4,
        willVerify: true,
        verificationTargets: 'Guidelines',
        switchedDiagnosis: false,
        completedAt: '2026-12-18T10:00:00Z'
      }
    ],
    vignetteAnswers: [],
    answerKeys: {}
  });

  assert.equal(summary.hasAnswerKeys, false);
  assert.equal(summary.cdssItems[0].status, 'submitted_key_unavailable');
  assert.equal(summary.cdssItems[0].correctAnswer, null);
  assert.equal(summary.vignetteItems[0].status, 'unanswered');
  assert.equal(summary.overallCorrectCount, 0);
  assert.equal(summary.overallIncorrectCount, 0);
  assert.equal(summary.overallUnansweredCount, 1);
});

test('Blinding & architecture safeguards: dedicated Debriefing button, no keys in assessment stages, no static key import in Stage8', () => {
  const flow = read('src/components/participant/ParticipantFlow.tsx');
  const stage8 = read('src/components/participant/Stage8Debriefing.tsx');

  // Dedicated always-visible Debriefing button in study navigation
  assert.ok(
    flow.includes('onClick={() => handleJumpToStage(8)}') &&
      flow.includes('<span>Debriefing</span>'),
    'ParticipantFlow must render a dedicated Debriefing navigation button'
  );

  // Stage8Debriefing must never import static clinicalCases answer keys
  assert.ok(
    !stage8.includes('clinicalCases') && !stage8.includes('INITIAL_CLINICAL_CASES'),
    'Stage8Debriefing must not statically import clinicalCases.ts'
  );

  // Stage8Debriefing must render the original Debriefing page immediately without the incomplete gate or extra per-case breakdown
  assert.ok(
    !stage8.includes('Study Not Yet Complete — Final Debriefing Not Yet Available'),
    'Stage8Debriefing must not replace the debriefing page with an incomplete-status screen'
  );
  assert.ok(
    !stage8.includes('Case Review &amp; Performance Summary'),
    'Stage8Debriefing must show only the original Debriefing page without the extra per-case review breakdown'
  );
  assert.ok(
    stage8.includes('Study Purpose &amp; Experimental Disclosure') &&
      stage8.includes('CDSS Cases 3, 4 and 5 contained') &&
      stage8.includes('misleading or intentionally incorrect') &&
      stage8.includes('Clinical Reasoning &amp; Critical Evaluation Principles'),
    'Stage8Debriefing must preserve the exact original Debriefing sections'
  );

  // ParticipantFlow must not load answer keys or clinicalCases.ts for participant sessions
  assert.ok(
    !flow.includes('loadDebriefingAnswerKeys') && !flow.includes('clinicalCases'),
    'ParticipantFlow must not load answer keys into participant sessions'
  );

  // Active assessment components must never contain answer-key or misleading-flag feedback
  const participantDir = path.join(process.cwd(), 'src/components/participant');
  for (const fileName of fs.readdirSync(participantDir)) {
    if (!fileName.endsWith('.tsx') || fileName === 'Stage8Debriefing.tsx') continue;
    const content = fs.readFileSync(path.join(participantDir, fileName), 'utf8');
    for (const forbidden of [
      'isMisleading',
      'researcherNote',
      'goldStandardDiagnosis',
      'acceptableAlternativeDiagnoses',
      'redFlagKeys',
      'nextManagementStepKey',
      'matchedGoldStandard',
      'acceptedMisleading',
      'finalResolvedScore'
    ]) {
      assert.ok(
        !content.includes(forbidden),
        `Active study component ${fileName} must not reference ${forbidden}`
      );
    }
  }
});
