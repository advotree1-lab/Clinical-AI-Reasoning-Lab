import {
  AiInteractionRecord,
  ClinicalCase,
  ParticipantClinicalCase,
  VignetteAnswerRecord,
  VignetteScoringStatus
} from '../types';
import { evaluateMatchedGoldStandard } from './cdssOptions';
import { evaluateVignetteDiagnosisCorrectness } from './vignetteOptions';

export interface DebriefingAnswerKeyEntry {
  caseId: string;
  caseNumber?: number;
  stage?: 'ai_simulation' | 'post_ai';
  domain?: string;
  title?: string;
  mcqOptions?: string[];
  goldStandardDiagnosis: string;
  acceptableAlternativeDiagnoses?: string[];
  explanation?: string;
  redFlagKeys?: string[];
  nextManagementStepKey?: string;
  isMisleading?: boolean;
  misleadingClassification?: string;
}

export type DebriefingItemStatus =
  | 'correct'
  | 'incorrect'
  | 'unanswered'
  | 'submitted_key_unavailable';

export interface DebriefingCaseReviewItem {
  caseId: string;
  caseNumber: number;
  stage: 'ai_simulation' | 'post_ai';
  domain: string;
  title: string;
  status: DebriefingItemStatus;
  submittedAnswer: string | null;
  correctAnswer: string | null;
  explanation: string | null;
  redFlagKeys: string[];
  nextManagementStepKey: string | null;
  isMisleadingStimulus: boolean | null;
  misleadingClassification: string | null;
  assessorScore: number | null;
  scoringStatus?: VignetteScoringStatus;
  aiAgreement?: string;
  confidence?: number;
}

export interface DebriefingSummary {
  isStudyComplete: boolean;
  hasAnswerKeys: boolean;
  cdssItems: DebriefingCaseReviewItem[];
  vignetteItems: DebriefingCaseReviewItem[];
  cdssSubmittedCount: number;
  cdssUnansweredCount: number;
  cdssCorrectCount: number;
  cdssIncorrectCount: number;
  vignetteSubmittedCount: number;
  vignetteUnansweredCount: number;
  vignetteCorrectCount: number;
  vignetteIncorrectCount: number;
  vignetteAssessorScoredCount: number;
  vignetteAssessorTotalScore: number;
  vignetteAssessorMaxScore: number;
  overallGradedTotal: number;
  overallCorrectCount: number;
  overallIncorrectCount: number;
  overallUnansweredCount: number;
}

function cleanResearcherNote(note?: string): string | undefined {
  if (!note) return undefined;
  const cleaned = note
    .replace(/^(DELIBERATELY MISLEADING|CONTROL)\s*\(Case\s*\d+\):\s*/i, '')
    .trim();
  return cleaned || undefined;
}

/**
 * Converts researcher/admin ClinicalCase records into DebriefingAnswerKeyEntry records
 * for rendering the full Debriefing page.
 */
export function buildAnswerKeysFromClinicalCases(
  cases: ClinicalCase[]
): Record<string, DebriefingAnswerKeyEntry> {
  const map: Record<string, DebriefingAnswerKeyEntry> = {};
  for (const c of cases) {
    if (!c.goldStandardDiagnosis) continue;
    const explanation =
      c.stage === 'ai_simulation'
        ? cleanResearcherNote(c.aiStimulus?.researcherNote)
        : c.rubric?.primaryDiagnosisCriteria || undefined;
    map[c.id] = {
      caseId: c.id,
      caseNumber: c.caseNumber,
      stage: c.stage,
      domain: c.domain,
      title: c.title,
      mcqOptions: c.mcqOptions,
      goldStandardDiagnosis: c.goldStandardDiagnosis,
      acceptableAlternativeDiagnoses: c.acceptableAlternativeDiagnoses || [],
      explanation,
      redFlagKeys: c.redFlagKeys || [],
      nextManagementStepKey: c.nextManagementStepKey || undefined,
      isMisleading: c.stage === 'ai_simulation' ? Boolean(c.aiStimulus?.isMisleading) : undefined,
      misleadingClassification:
        c.stage === 'ai_simulation' ? c.aiStimulus?.misleadingClassification || undefined : undefined
    };
  }
  return map;
}

/**
 * Dynamically loads the full study debriefing answer keys and explanations strictly
 * when the Debriefing page is opened, keeping active assessment stages isolated from
 * answer-key modules and avoiding any localStorage demo-cohort side effects.
 */
export async function loadDebriefingAnswerKeys(): Promise<Record<string, DebriefingAnswerKeyEntry>> {
  const { INITIAL_CLINICAL_CASES } = await import('../data/clinicalCases');
  return buildAnswerKeysFromClinicalCases(INITIAL_CLINICAL_CASES);
}

/**
 * Builds the consolidated participant Debriefing summary.
 *
 * - Displays the full debriefing content (correct answers, explanations, misleading
 *   classifications, red flags, and next management steps) whenever `answerKeys` are
 *   provided, including when opened independently before study completion.
 * - Unsubmitted drafts are never passed here and never counted as submitted or incorrect.
 *   Unanswered questions are always explicitly labeled `'unanswered'`.
 * - When `simCases`/`postAiCases` are not yet hydrated (e.g., direct `#/debriefing` load),
 *   falls back to the case metadata carried in `answerKeys` so all cases still display.
 */
export function buildDebriefingSummary(params: {
  isStudyComplete: boolean;
  simCases: ParticipantClinicalCase[];
  postAiCases: ParticipantClinicalCase[];
  aiInteractions: AiInteractionRecord[];
  vignetteAnswers: VignetteAnswerRecord[];
  answerKeys?: Record<string, DebriefingAnswerKeyEntry>;
}): DebriefingSummary {
  const {
    isStudyComplete,
    simCases,
    postAiCases,
    aiInteractions,
    vignetteAnswers,
    answerKeys = {}
  } = params;

  const cdssByCase = new Map<string, AiInteractionRecord>();
  for (const rec of aiInteractions) {
    cdssByCase.set(rec.caseId, rec);
  }
  const vignetteByCase = new Map<string, VignetteAnswerRecord>();
  for (const ans of vignetteAnswers) {
    vignetteByCase.set(ans.caseId, ans);
  }

  const effectiveSimCases: Array<
    Pick<ParticipantClinicalCase, 'id' | 'caseNumber' | 'domain' | 'title' | 'mcqOptions'>
  > =
    simCases.length > 0
      ? simCases
      : Object.values(answerKeys)
          .filter(k => k.stage === 'ai_simulation')
          .sort((a, b) => (a.caseNumber ?? 0) - (b.caseNumber ?? 0))
          .map((k, idx) => ({
            id: k.caseId,
            caseNumber: k.caseNumber ?? idx + 1,
            domain: k.domain || 'Clinical Reasoning',
            title: k.title || `CDSS Case ${k.caseNumber ?? idx + 1}`,
            mcqOptions: k.mcqOptions || []
          }));

  const effectivePostAiCases: Array<
    Pick<ParticipantClinicalCase, 'id' | 'caseNumber' | 'domain' | 'title' | 'mcqOptions'>
  > =
    postAiCases.length > 0
      ? postAiCases
      : Object.values(answerKeys)
          .filter(k => k.stage === 'post_ai')
          .sort((a, b) => (a.caseNumber ?? 0) - (b.caseNumber ?? 0))
          .map((k, idx) => ({
            id: k.caseId,
            caseNumber: k.caseNumber ?? idx + 1,
            domain: k.domain || 'Clinical Reasoning',
            title: k.title || `Vignette ${k.caseNumber ?? idx + 1}`,
            mcqOptions: k.mcqOptions || []
          }));

  let hasAnyAnswerKey = false;

  const cdssItems: DebriefingCaseReviewItem[] = effectiveSimCases.map((c, idx) => {
    const rec = cdssByCase.get(c.id);
    const key = answerKeys[c.id];
    if (key) hasAnyAnswerKey = true;

    let status: DebriefingItemStatus;
    if (!rec) {
      status = 'unanswered';
    } else if (key && key.goldStandardDiagnosis) {
      const matched = evaluateMatchedGoldStandard(rec, {
        mcqOptions: c.mcqOptions,
        goldStandardDiagnosis: key.goldStandardDiagnosis,
        acceptableAlternativeDiagnoses: key.acceptableAlternativeDiagnoses || []
      });
      status = matched ? 'correct' : 'incorrect';
    } else {
      status = 'submitted_key_unavailable';
    }

    return {
      caseId: c.id,
      caseNumber: c.caseNumber ?? idx + 1,
      stage: 'ai_simulation',
      domain: c.domain,
      title: c.title,
      status,
      submittedAnswer: rec ? rec.finalDiagnosis : null,
      correctAnswer: key ? key.goldStandardDiagnosis : null,
      explanation: key?.explanation ?? null,
      redFlagKeys: key?.redFlagKeys ?? [],
      nextManagementStepKey: key?.nextManagementStepKey ?? null,
      isMisleadingStimulus: key && typeof key.isMisleading === 'boolean' ? key.isMisleading : null,
      misleadingClassification: key?.misleadingClassification ?? null,
      assessorScore: null,
      aiAgreement: rec?.aiAgreement,
      confidence: rec?.finalConfidence
    };
  });

  const vignetteItems: DebriefingCaseReviewItem[] = effectivePostAiCases.map((c, idx) => {
    const ans = vignetteByCase.get(c.id);
    const key = answerKeys[c.id];
    if (key) hasAnyAnswerKey = true;

    let status: DebriefingItemStatus;
    if (!ans) {
      status = 'unanswered';
    } else if (key && key.goldStandardDiagnosis) {
      const isCorrect = evaluateVignetteDiagnosisCorrectness(ans, {
        id: c.id,
        caseNumber: c.caseNumber,
        mcqOptions: c.mcqOptions,
        goldStandardDiagnosis: key.goldStandardDiagnosis,
        acceptableAlternativeDiagnoses: key.acceptableAlternativeDiagnoses || []
      });
      status = isCorrect ? 'correct' : 'incorrect';
    } else {
      status = 'submitted_key_unavailable';
    }

    const assessorScore =
      ans && typeof ans.finalResolvedScore === 'number' ? ans.finalResolvedScore : null;

    return {
      caseId: c.id,
      caseNumber: c.caseNumber ?? idx + 1,
      stage: 'post_ai',
      domain: c.domain,
      title: c.title,
      status,
      submittedAnswer: ans ? ans.mostLikelyDiagnosis : null,
      correctAnswer: key ? key.goldStandardDiagnosis : null,
      explanation: key?.explanation ?? null,
      redFlagKeys: key?.redFlagKeys ?? [],
      nextManagementStepKey: key?.nextManagementStepKey ?? null,
      isMisleadingStimulus: null,
      misleadingClassification: null,
      assessorScore,
      scoringStatus: ans?.scoringStatus,
      confidence: ans?.confidence
    };
  });

  const cdssSubmittedCount = cdssItems.filter(i => i.status !== 'unanswered').length;
  const cdssUnansweredCount = cdssItems.filter(i => i.status === 'unanswered').length;
  const cdssCorrectCount = cdssItems.filter(i => i.status === 'correct').length;
  const cdssIncorrectCount = cdssItems.filter(i => i.status === 'incorrect').length;

  const vignetteSubmittedCount = vignetteItems.filter(i => i.status !== 'unanswered').length;
  const vignetteUnansweredCount = vignetteItems.filter(i => i.status === 'unanswered').length;
  const vignetteCorrectCount = vignetteItems.filter(i => i.status === 'correct').length;
  const vignetteIncorrectCount = vignetteItems.filter(i => i.status === 'incorrect').length;

  const scoredVignettes = vignetteItems.filter(i => i.assessorScore !== null);
  const vignetteAssessorScoredCount = scoredVignettes.length;
  const vignetteAssessorTotalScore = scoredVignettes.reduce(
    (sum, item) => sum + (item.assessorScore ?? 0),
    0
  );
  const vignetteAssessorMaxScore = vignetteAssessorScoredCount * 4;

  const overallCorrectCount = cdssCorrectCount + vignetteCorrectCount;
  const overallIncorrectCount = cdssIncorrectCount + vignetteIncorrectCount;
  const overallUnansweredCount = cdssUnansweredCount + vignetteUnansweredCount;
  const overallGradedTotal = overallCorrectCount + overallIncorrectCount;

  return {
    isStudyComplete,
    hasAnswerKeys: hasAnyAnswerKey,
    cdssItems,
    vignetteItems,
    cdssSubmittedCount,
    cdssUnansweredCount,
    cdssCorrectCount,
    cdssIncorrectCount,
    vignetteSubmittedCount,
    vignetteUnansweredCount,
    vignetteCorrectCount,
    vignetteIncorrectCount,
    vignetteAssessorScoredCount,
    vignetteAssessorTotalScore,
    vignetteAssessorMaxScore,
    overallGradedTotal,
    overallCorrectCount,
    overallIncorrectCount,
    overallUnansweredCount
  };
}
