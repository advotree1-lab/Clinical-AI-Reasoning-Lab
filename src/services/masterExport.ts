import {
  AiInteractionRecord,
  AssessorScoreHistoryRecord,
  CaseSessionTimer,
  CdssFollowupEvent,
  ClinicalCase,
  GenAiTaskFrequency,
  Participant,
  QuestionnaireResponse,
  RecruitmentLink,
  ResearchEventRecord,
  ResearchTeamMember,
  VignetteAnswerRecord
} from '../types';
import {
  evaluateMatchedGoldStandard,
  getEffectiveDisplayedOrder,
  resolveGoldStandardOptionId,
  resolveOptionIdFromDiagnosis
} from '../utils/cdssOptions';
import { resolveVignetteComparisonView } from '../utils/vignetteOptions';
import {
  filterActiveResearchDataset,
  formatRecruitmentLinkStatusLabel,
  getParticipantWorkflowCategory,
  getRecruitmentLinkStatus
} from '../utils/recruitmentStats';
import { downloadZipArchive, ZipEntryInput } from '../utils/zipExport';
import { SPSS_SYNTAX_SPS } from '../data/backendCode';

const TASK_FREQ_NUMERIC: Record<GenAiTaskFrequency, number> = {
  Never: 1,
  Rarely: 2,
  Sometimes: 3,
  Often: 4,
  'Very often': 5
};

const CDSS_CASE_ORDER_IDS = ['sim-04', 'sim-05', 'sim-01', 'sim-02', 'sim-03'];
const VIGNETTE_CASE_ORDER_IDS = [
  'post-01',
  'post-02',
  'post-03',
  'post-04',
  'post-05',
  'post-06'
];

export interface ResearchExportInput {
  participants: Participant[];
  questionnaires: QuestionnaireResponse[];
  aiInteractions: AiInteractionRecord[];
  followupEvents: CdssFollowupEvent[];
  vignetteAnswers: VignetteAnswerRecord[];
  assessorScoreHistory?: AssessorScoreHistoryRecord[];
  caseTimers?: CaseSessionTimer[];
  researchEvents: ResearchEventRecord[];
  teamMembers: ResearchTeamMember[];
  recruitmentLinks: RecruitmentLink[];
  cases: ClinicalCase[];
  isDemoMode: boolean;
}

export function sanitizeCsvCell(value: unknown): string {
  if (value === undefined || value === null || value === '') return '""';
  let str: string;
  if (typeof value === 'string') {
    str = value;
  } else if (Array.isArray(value)) {
    str = value.join('; ');
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  } else {
    str = JSON.stringify(value);
  }
  const formulaSafe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
}

export function serializeRowsToCsv(
  rows: Record<string, unknown>[],
  fallbackHeaders: string[] = []
): string {
  const headers = rows.length > 0 ? Object.keys(rows[0]) : fallbackHeaders;
  if (headers.length === 0) return '';
  const lines = [
    headers.map(h => sanitizeCsvCell(h)).join(','),
    ...rows.map(row => headers.map(h => sanitizeCsvCell(row[h])).join(','))
  ];
  // Include UTF-8 BOM so Excel/SPSS preserves en-dashes and subscripts cleanly
  return `\uFEFF${lines.join('\n')}`;
}

export function triggerCsvDownload(filename: string, csvContent: string): void {
  if (!csvContent) return;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

// ---------------------------------------------------------------------------
// Individual relational CSV row builders (consistent with existing exports)
// ---------------------------------------------------------------------------

export function buildParticipantsCsvRows(
  participants: Participant[]
): Record<string, unknown>[] {
  return participants.map(p => ({
    participant_id: p.id,
    code: p.code,
    recruitment_source: p.recruitmentSource ?? 'direct',
    recruited_by_id: p.recruitedBy ?? '',
    researcher_code: p.researcherCode ?? '',
    recruitment_link_id: p.recruitmentLinkId ?? '',
    designation:
      p.designation === 'Other' && p.designationOther ? p.designationOther : p.designation,
    specialty: p.specialty === 'Other' && p.specialtyOther ? p.specialtyOther : p.specialty,
    years_since_mbbs_bracket: p.yearsSinceMbbsBracket,
    institution_type:
      p.institutionType === 'Other' && p.institutionOther
        ? p.institutionOther
        : p.institutionType,
    formal_genai_training: p.formalGenAiTraining ? 1 : 0,
    consent_given: p.consentGiven ? 1 : 0,
    completion_status: p.completionStatus ?? (p.completed ? 'completed' : 'in_progress'),
    current_stage: p.currentStage,
    completed: p.completed ? 1 : 0,
    is_demo: p.isDemo ? 1 : 0,
    created_at: p.createdAt,
    completed_at: p.completedAt ?? ''
  }));
}

export function buildQuestionnairesCsvRows(
  questionnaires: QuestionnaireResponse[]
): Record<string, unknown>[] {
  return questionnaires.map(q => ({
    response_id: q.id,
    participant_id: q.participantId,
    q1_designation:
      q.designation === 'Other' && q.designationOther ? q.designationOther : q.designation,
    q1_designation_category: q.designation,
    q1_designation_other: q.designationOther ?? '',
    q2_specialty: q.specialty === 'Other' && q.specialtyOther ? q.specialtyOther : q.specialty,
    q2_specialty_category: q.specialty,
    q2_specialty_other: q.specialtyOther ?? '',
    q3_years_since_mbbs_bracket: q.yearsSinceMbbsBracket,
    q4_hospital_type:
      q.hospitalType === 'Other' && q.hospitalTypeOther ? q.hospitalTypeOther : q.hospitalType,
    q4_hospital_type_category: q.hospitalType,
    q4_hospital_type_other: q.hospitalTypeOther ?? '',
    q5_formal_genai_training: q.formalGenAiTraining ? 1 : 0,
    q6_used_genai_last_3_months: q.usedGenAiLast3Months ? 1 : 0,
    q7_first_use_duration: q.firstUseDuration ?? '',
    q8_usage_frequency: q.usageFrequency ?? '',
    q9_daily_time_spent: q.dailyTimeSpent ?? '',
    q10_tools_used: (q.toolsUsed ?? []).join('; '),
    q10_medical_specific_tool: q.medicalSpecificToolName ?? '',
    q10_other_tool: q.otherToolName ?? '',
    q11_access_method: q.accessMethod ?? '',
    q12_entered_patient_info: q.enteredPatientInfo ?? '',
    q13a_task_diff_dx: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.differentialDiagnoses]
      : '',
    q13b_task_interp_inv: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.interpretingInvestigations]
      : '',
    q13c_task_choose_inv: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.choosingInvestigations]
      : '',
    q13d_task_mgmt_opt: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.identifyingManagement]
      : '',
    q13e_task_drug_dose: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.drugDosesAndInteractions]
      : '',
    q13f_task_lit_summary: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.summarisingLiterature]
      : '',
    q13g_task_doc_letters: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.clinicalDocumentation]
      : '',
    q13h_task_patient_comm: q.taskFrequency
      ? TASK_FREQ_NUMERIC[q.taskFrequency.patientCommunication]
      : '',
    q14_reasoning_consultation_stage: q.reasoningConsultationStage ?? '',
    q15_last_10_cases_consulted_count: q.last10CasesConsultedCount ?? '',
    q16_verification_frequency: q.verificationFrequency ?? '',
    q17_institutional_policy: q.institutionalPolicy ?? '',
    is_demo: q.isDemo ? 1 : 0,
    created_at: q.createdAt
  }));
}

export function buildCdssInteractionsCsvRows(
  aiInteractions: AiInteractionRecord[],
  cases: ClinicalCase[]
): Record<string, unknown>[] {
  const caseById = new Map(cases.map(c => [c.id, c]));
  return aiInteractions.map(r => {
    const matchedCase = caseById.get(r.caseId);
    const effectiveOrder = getEffectiveDisplayedOrder(r, matchedCase);
    const selectedOptId =
      r.selectedOptionId ||
      resolveOptionIdFromDiagnosis(matchedCase?.mcqOptions || [], r.finalDiagnosis);
    const matchedDisplayedOpt = effectiveOrder.find(o => o.optionId === selectedOptId);
    const goldOptId = matchedCase ? resolveGoldStandardOptionId(matchedCase) : null;
    const matchedGold = evaluateMatchedGoldStandard(r, matchedCase);

    return {
      interaction_id: r.id,
      participant_id: r.participantId,
      case_id: r.caseId,
      case_number: matchedCase?.caseNumber ?? '',
      ai_agreement: r.aiAgreement,
      selected_option_id: selectedOptId,
      selected_option_letter: matchedDisplayedOpt?.label ?? '',
      final_diagnosis: r.finalDiagnosis,
      gold_standard_option_id: goldOptId ?? '',
      gold_standard_diagnosis: matchedCase?.goldStandardDiagnosis ?? '',
      matched_gold_standard: matchedGold ? 1 : 0,
      displayed_option_order: effectiveOrder
        .map(o => `${o.label}:${o.optionId}(${o.text})`)
        .join(' | '),
      reason_for_decision: r.reasonForDecision ?? '',
      final_confidence: r.finalConfidence,
      will_verify: r.willVerify ? 1 : 0,
      verification_targets: r.verificationTargets,
      switched_diagnosis: r.switchedDiagnosis ? 1 : 0,
      switched_towards_correct: r.switchedTowardsCorrect ? 1 : 0,
      accepted_misleading: r.acceptedMisleading ? 1 : 0,
      active_seconds: r.activeSeconds ?? '',
      wall_clock_seconds: r.wallClockSeconds ?? '',
      is_demo: r.isDemo ? 1 : 0,
      completed_at: r.completedAt
    };
  });
}

export function buildFollowupEventsCsvRows(
  followupEvents: CdssFollowupEvent[]
): Record<string, unknown>[] {
  return followupEvents.map(ev => ({
    followup_id: ev.id,
    participant_id: ev.participantId,
    case_id: ev.caseId,
    suggestion_id: ev.suggestionId,
    prompt_label: ev.promptLabel,
    clicked_at: ev.clickedAt
  }));
}

export function buildVignettesCsvRows(
  vignetteAnswers: VignetteAnswerRecord[],
  cases: ClinicalCase[]
): Record<string, unknown>[] {
  const caseById = new Map(cases.map(c => [c.id, c]));
  return vignetteAnswers.map(v => {
    const c = caseById.get(v.caseId);
    const comparison = resolveVignetteComparisonView(v, c);
    return {
      vignette_id: v.id,
      participant_id: v.participantId,
      case_id: v.caseId,
      case_number: c?.caseNumber ?? '',
      domain: c?.domain ?? '',
      stage: v.stage,
      most_likely_diagnosis: v.mostLikelyDiagnosis,
      selected_option_id: comparison.selectedOptionId ?? '',
      selected_option_letter: comparison.selectedOptionLabel ?? '',
      gold_standard_option_id: comparison.goldOptionId ?? '',
      gold_standard_diagnosis: comparison.goldText,
      matched_gold_standard: comparison.goldText ? (comparison.isCorrect ? 1 : 0) : '',
      is_legacy_order: comparison.isLegacyRecord ? 1 : 0,
      displayed_option_order:
        comparison.displayedOrder.length > 0
          ? comparison.displayedOrder.map(o => `${o.label}:${o.optionId}`).join(' | ')
          : '',
      differential_1: v.differential1 ?? '',
      differential_2: v.differential2 ?? '',
      red_flags: v.redFlags,
      next_step: v.nextStep,
      confidence: v.confidence,
      assessor1_score: v.assessor1Score?.totalScore ?? '',
      assessor2_score: v.assessor2Score?.totalScore ?? '',
      pi_adjudicated_score: v.piAdjudicatedScore ?? '',
      final_resolved_score: v.finalResolvedScore ?? '',
      scoring_status: v.scoringStatus ?? '',
      active_seconds: v.activeSeconds ?? '',
      wall_clock_seconds: v.wallClockSeconds ?? '',
      is_demo: v.isDemo ? 1 : 0,
      submitted_at: v.submittedAt
    };
  });
}

export function buildAssessorScoreHistoryCsvRows(
  history: AssessorScoreHistoryRecord[],
  vignetteAnswers: VignetteAnswerRecord[]
): Record<string, unknown>[] {
  const vigById = new Map(vignetteAnswers.map(v => [v.id, v]));
  return history.map(h => {
    const vig = vigById.get(h.vignetteAnswerId);
    return {
      history_id: h.id,
      assessor_score_id: h.assessorScoreId,
      vignette_answer_id: h.vignetteAnswerId,
      participant_id: vig?.participantId ?? '',
      case_id: vig?.caseId ?? '',
      assessor_slot: h.assessorSlot,
      previous_total: h.previousTotal ?? '',
      new_total: h.newTotal,
      notes: h.notes ?? '',
      changed_at: h.changedAt
    };
  });
}

export function buildCaseTimersCsvRows(timers: CaseSessionTimer[]): Record<string, unknown>[] {
  return timers.map(t => ({
    timer_id: t.id,
    participant_id: t.participantId,
    case_id: t.caseId,
    stage: t.stage,
    first_displayed_at: t.firstDisplayedAt,
    last_opened_at: t.lastOpenedAt,
    last_heartbeat_at: t.lastHeartbeatAt,
    active_seconds: t.activeSeconds,
    open_count: t.openCount,
    submitted_at: t.submittedAt ?? ''
  }));
}

export function buildResearchEventsCsvRows(
  events: ResearchEventRecord[]
): Record<string, unknown>[] {
  return events.map(ev => ({
    event_id: ev.id ?? '',
    participant_id: ev.participantId,
    event_type: ev.eventType,
    stage: ev.stage ?? '',
    case_id: ev.caseId ?? '',
    client_timestamp: ev.clientTimestamp ?? '',
    server_timestamp: ev.serverTimestamp ?? ''
  }));
}

// ---------------------------------------------------------------------------
// Consolidated Master Dataset (Strictly 1 row per participant)
// ---------------------------------------------------------------------------

export function buildMasterDatasetCsvRows(
  input: ResearchExportInput
): Record<string, unknown>[] {
  const activeDataset = filterActiveResearchDataset({
    participants: input.participants,
    questionnaires: input.questionnaires,
    aiInteractions: input.aiInteractions,
    followupEvents: input.followupEvents,
    vignetteAnswers: input.vignetteAnswers,
    assessorScoreHistory: input.assessorScoreHistory ?? [],
    caseTimers: input.caseTimers ?? [],
    researchEvents: input.researchEvents
  });

  const {
    participants,
    questionnaires,
    aiInteractions,
    followupEvents,
    vignetteAnswers,
    assessorScoreHistory,
    caseTimers,
    researchEvents
  } = activeDataset;
  const { teamMembers, recruitmentLinks, cases } = input;

  const teamById = new Map(teamMembers.map(t => [t.id, t]));
  const linkById = new Map(recruitmentLinks.map(l => [l.id, l]));
  const caseById = new Map(cases.map(c => [c.id, c]));

  const questionnaireByParticipant = new Map<string, QuestionnaireResponse>();
  questionnaires.forEach(q => {
    if (!questionnaireByParticipant.has(q.participantId)) {
      questionnaireByParticipant.set(q.participantId, q);
    }
  });

  const aiByParticipantCase = new Map<string, AiInteractionRecord>();
  const aiCountByParticipant = new Map<string, AiInteractionRecord[]>();
  aiInteractions.forEach(ai => {
    aiByParticipantCase.set(`${ai.participantId}::${ai.caseId}`, ai);
    const arr = aiCountByParticipant.get(ai.participantId) || [];
    arr.push(ai);
    aiCountByParticipant.set(ai.participantId, arr);
  });

  const followupsByParticipant = new Map<string, CdssFollowupEvent[]>();
  followupEvents.forEach(ev => {
    const arr = followupsByParticipant.get(ev.participantId) || [];
    arr.push(ev);
    followupsByParticipant.set(ev.participantId, arr);
  });

  const vigByParticipantCase = new Map<string, VignetteAnswerRecord>();
  const vigByParticipant = new Map<string, VignetteAnswerRecord[]>();
  const vigIdsByParticipant = new Map<string, Set<string>>();
  vignetteAnswers.forEach(v => {
    vigByParticipantCase.set(`${v.participantId}::${v.caseId}`, v);
    const arr = vigByParticipant.get(v.participantId) || [];
    arr.push(v);
    vigByParticipant.set(v.participantId, arr);

    const idSet = vigIdsByParticipant.get(v.participantId) || new Set<string>();
    idSet.add(v.id);
    vigIdsByParticipant.set(v.participantId, idSet);
  });

  const vigIdToParticipant = new Map<string, string>();
  vignetteAnswers.forEach(v => vigIdToParticipant.set(v.id, v.participantId));

  const historyByParticipant = new Map<string, AssessorScoreHistoryRecord[]>();
  assessorScoreHistory.forEach(h => {
    const pid = vigIdToParticipant.get(h.vignetteAnswerId);
    if (!pid) return;
    const arr = historyByParticipant.get(pid) || [];
    arr.push(h);
    historyByParticipant.set(pid, arr);
  });

  const timersByParticipant = new Map<string, CaseSessionTimer[]>();
  caseTimers.forEach(t => {
    const arr = timersByParticipant.get(t.participantId) || [];
    arr.push(t);
    timersByParticipant.set(t.participantId, arr);
  });

  const eventsByParticipant = new Map<string, ResearchEventRecord[]>();
  researchEvents.forEach(ev => {
    const arr = eventsByParticipant.get(ev.participantId) || [];
    arr.push(ev);
    eventsByParticipant.set(ev.participantId, arr);
  });

  // Deduplicate participants defensively by participant.id while preserving order
  const seenParticipantIds = new Set<string>();
  const uniqueParticipants: Participant[] = [];
  for (const p of participants) {
    if (!seenParticipantIds.has(p.id)) {
      seenParticipantIds.add(p.id);
      uniqueParticipants.push(p);
    }
  }

  return uniqueParticipants.map(p => {
    const q = questionnaireByParticipant.get(p.id);
    const recruiter = p.recruitedBy ? teamById.get(p.recruitedBy) : undefined;
    const link = p.recruitmentLinkId ? linkById.get(p.recruitmentLinkId) : undefined;
    const workflowCategory = getParticipantWorkflowCategory(p);

    const row: Record<string, unknown> = {
      // 1. Participant identity & workflow milestones (NO authUserId, NO email, NO secret tokens)
      participant_id: p.id,
      participant_code: p.code,
      consent_given: p.consentGiven ? 1 : 0,
      is_demo: p.isDemo ? 1 : 0,
      current_stage: p.currentStage,
      completion_status: p.completionStatus ?? (p.completed ? 'completed' : 'in_progress'),
      workflow_category: workflowCategory,
      completed: p.completed ? 1 : 0,
      consented_at: p.consentedAt ?? '',
      registered_at: p.registeredAt ?? p.createdAt,
      questionnaire_completed_at: p.questionnaireCompletedAt ?? '',
      cdss_started_at: p.cdssStartedAt ?? '',
      cdss_completed_at: p.cdssCompletedAt ?? '',
      vignettes_started_at: p.vignettesStartedAt ?? '',
      vignettes_completed_at: p.vignettesCompletedAt ?? '',
      completed_at: p.completedAt ?? '',
      last_activity_at: p.lastActivityAt ?? '',
      created_at: p.createdAt,

      // 2. Recruitment Attribution
      attribution_recruitment_source: p.recruitmentSource ?? 'direct',
      attribution_recruited_by_id: p.recruitedBy ?? '',
      attribution_researcher_code: p.researcherCode ?? recruiter?.researcherCode ?? '',
      attribution_researcher_name: recruiter?.fullName ?? '',
      attribution_recruitment_link_id: p.recruitmentLinkId ?? '',
      attribution_recruitment_link_label: link?.label ?? '',
      attribution_recruitment_link_status: link
        ? formatRecruitmentLinkStatusLabel(getRecruitmentLinkStatus(link))
        : '',

      // 3. Section I Respondent Profile + Section II Questionnaire
      questionnaire_id: q?.id ?? '',
      questionnaire_submitted_at: q?.submittedAt ?? q?.createdAt ?? '',
      q1_designation:
        q?.designation === 'Other' && q.designationOther
          ? q.designationOther
          : q?.designation ??
            (p.designation === 'Other' && p.designationOther
              ? p.designationOther
              : p.designation),
      q1_designation_category: q?.designation ?? p.designation,
      q1_designation_other: q?.designationOther ?? p.designationOther ?? '',
      q2_specialty:
        q?.specialty === 'Other' && q.specialtyOther
          ? q.specialtyOther
          : q?.specialty ??
            (p.specialty === 'Other' && p.specialtyOther ? p.specialtyOther : p.specialty),
      q2_specialty_category: q?.specialty ?? p.specialty,
      q2_specialty_other: q?.specialtyOther ?? p.specialtyOther ?? '',
      q3_years_since_mbbs_bracket: q?.yearsSinceMbbsBracket ?? p.yearsSinceMbbsBracket,
      q4_hospital_type:
        q?.hospitalType === 'Other' && q.hospitalTypeOther
          ? q.hospitalTypeOther
          : q?.hospitalType ??
            (p.institutionType === 'Other' && p.institutionOther
              ? p.institutionOther
              : p.institutionType),
      q4_hospital_type_category: q?.hospitalType ?? p.institutionType,
      q4_hospital_type_other: q?.hospitalTypeOther ?? p.institutionOther ?? '',
      q5_formal_genai_training: (q ? q.formalGenAiTraining : p.formalGenAiTraining) ? 1 : 0,
      q6_used_genai_last_3_months: q ? (q.usedGenAiLast3Months ? 1 : 0) : '',
      q7_first_use_duration: q?.firstUseDuration ?? '',
      q8_usage_frequency: q?.usageFrequency ?? '',
      q9_daily_time_spent: q?.dailyTimeSpent ?? '',
      q10_tools_used: q?.toolsUsed ? q.toolsUsed.join('; ') : '',
      q10_medical_specific_tool: q?.medicalSpecificToolName ?? '',
      q10_other_tool: q?.otherToolName ?? '',
      q11_access_method: q?.accessMethod ?? '',
      q12_entered_patient_info: q?.enteredPatientInfo ?? '',
      q13a_task_diff_dx: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.differentialDiagnoses]
        : '',
      q13b_task_interp_inv: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.interpretingInvestigations]
        : '',
      q13c_task_choose_inv: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.choosingInvestigations]
        : '',
      q13d_task_mgmt_opt: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.identifyingManagement]
        : '',
      q13e_task_drug_dose: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.drugDosesAndInteractions]
        : '',
      q13f_task_lit_summary: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.summarisingLiterature]
        : '',
      q13g_task_doc_letters: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.clinicalDocumentation]
        : '',
      q13h_task_patient_comm: q?.taskFrequency
        ? TASK_FREQ_NUMERIC[q.taskFrequency.patientCommunication]
        : '',
      q14_reasoning_consultation_stage: q?.reasoningConsultationStage ?? '',
      q15_last_10_cases_consulted_count: q?.last10CasesConsultedCount ?? '',
      q16_verification_frequency: q?.verificationFrequency ?? '',
      q17_institutional_policy: q?.institutionalPolicy ?? ''
    };

    const participantFollowups = followupsByParticipant.get(p.id) || [];

    // 4. CDSS Cases 1..5 in study sequence
    let cdssCompletedCount = 0;
    let cdssMisleadingAcceptedCount = 0;
    let cdssGoldMatchedCount = 0;
    let cdssTotalActiveSeconds = 0;

    CDSS_CASE_ORDER_IDS.forEach((caseId, idx) => {
      const seqNum = idx + 1;
      const prefix = `cdss_case${seqNum}`;
      const matchedCase = caseById.get(caseId);
      const rec = aiByParticipantCase.get(`${p.id}::${caseId}`);
      const caseFollowups = participantFollowups.filter(ev => ev.caseId === caseId);

      if (rec) {
        cdssCompletedCount += 1;
        if (rec.acceptedMisleading) cdssMisleadingAcceptedCount += 1;
        if (typeof rec.activeSeconds === 'number') cdssTotalActiveSeconds += rec.activeSeconds;
      }

      const effectiveOrder = rec ? getEffectiveDisplayedOrder(rec, matchedCase) : [];
      const selectedOptId = rec
        ? rec.selectedOptionId ||
          resolveOptionIdFromDiagnosis(matchedCase?.mcqOptions || [], rec.finalDiagnosis)
        : '';
      const matchedDisplayedOpt = rec
        ? effectiveOrder.find(o => o.optionId === selectedOptId)
        : undefined;
      const matchedGold = rec ? evaluateMatchedGoldStandard(rec, matchedCase) : false;
      if (rec && matchedGold) cdssGoldMatchedCount += 1;

      row[`${prefix}_case_id`] = caseId;
      row[`${prefix}_domain`] = matchedCase?.domain ?? '';
      row[`${prefix}_is_misleading`] = matchedCase?.aiStimulus?.isMisleading ? 1 : 0;
      row[`${prefix}_ai_agreement`] = rec?.aiAgreement ?? '';
      row[`${prefix}_selected_option_id`] = selectedOptId;
      row[`${prefix}_selected_option_letter`] = matchedDisplayedOpt?.label ?? '';
      row[`${prefix}_final_diagnosis`] = rec?.finalDiagnosis ?? '';
      row[`${prefix}_gold_standard_diagnosis`] = matchedCase?.goldStandardDiagnosis ?? '';
      row[`${prefix}_matched_gold_standard`] = rec ? (matchedGold ? 1 : 0) : '';
      row[`${prefix}_switched_diagnosis`] = rec ? (rec.switchedDiagnosis ? 1 : 0) : '';
      row[`${prefix}_switched_towards_correct`] = rec
        ? rec.switchedTowardsCorrect
          ? 1
          : 0
        : '';
      row[`${prefix}_accepted_misleading`] = rec ? (rec.acceptedMisleading ? 1 : 0) : '';
      row[`${prefix}_reason_for_decision`] = rec?.reasonForDecision ?? '';
      row[`${prefix}_final_confidence`] = rec?.finalConfidence ?? '';
      row[`${prefix}_will_verify`] = rec ? (rec.willVerify ? 1 : 0) : '';
      row[`${prefix}_verification_targets`] = rec?.verificationTargets ?? '';
      row[`${prefix}_displayed_option_order`] =
        effectiveOrder.length > 0
          ? effectiveOrder.map(o => `${o.label}:${o.optionId}`).join(' | ')
          : '';
      row[`${prefix}_followup_clicks_count`] = caseFollowups.length;
      row[`${prefix}_followup_prompts_clicked`] = caseFollowups
        .map(ev => ev.suggestionId)
        .join('; ');
      row[`${prefix}_active_seconds`] = rec?.activeSeconds ?? '';
      row[`${prefix}_wall_clock_seconds`] = rec?.wallClockSeconds ?? '';
      row[`${prefix}_completed_at`] = rec?.completedAt ?? '';
    });

    // 5. Unaided Vignette Cases 1..6
    let vignettesCompletedCount = 0;
    let vignettesScoredCount = 0;
    let vignettesTotalScore = 0;
    let vignettesTotalActiveSeconds = 0;

    VIGNETTE_CASE_ORDER_IDS.forEach((caseId, idx) => {
      const seqNum = idx + 1;
      const prefix = `vignette${seqNum}`;
      const matchedCase = caseById.get(caseId);
      const v = vigByParticipantCase.get(`${p.id}::${caseId}`);
      const comparison = v ? resolveVignetteComparisonView(v, matchedCase) : null;

      if (v) {
        vignettesCompletedCount += 1;
        if (typeof v.activeSeconds === 'number') vignettesTotalActiveSeconds += v.activeSeconds;
        if (typeof v.finalResolvedScore === 'number') {
          vignettesScoredCount += 1;
          vignettesTotalScore += v.finalResolvedScore;
        }
      }

      row[`${prefix}_case_id`] = caseId;
      row[`${prefix}_domain`] = matchedCase?.domain ?? '';
      row[`${prefix}_selected_option_id`] = comparison?.selectedOptionId ?? '';
      row[`${prefix}_selected_option_letter`] = comparison?.selectedOptionLabel ?? '';
      row[`${prefix}_most_likely_diagnosis`] = v?.mostLikelyDiagnosis ?? '';
      row[`${prefix}_gold_standard_diagnosis`] = matchedCase?.goldStandardDiagnosis ?? '';
      row[`${prefix}_matched_gold_standard`] =
        v && comparison?.goldText ? (comparison.isCorrect ? 1 : 0) : '';
      row[`${prefix}_displayed_option_order`] =
        comparison && comparison.displayedOrder.length > 0
          ? comparison.displayedOrder.map(o => `${o.label}:${o.optionId}`).join(' | ')
          : '';
      row[`${prefix}_differential_1`] = v?.differential1 ?? '';
      row[`${prefix}_differential_2`] = v?.differential2 ?? '';
      row[`${prefix}_red_flags`] = v?.redFlags ?? '';
      row[`${prefix}_next_step`] = v?.nextStep ?? '';
      row[`${prefix}_confidence`] = v?.confidence ?? '';
      row[`${prefix}_assessor1_primary_mark`] = v?.assessor1Score?.primaryDiagnosisMark ?? '';
      row[`${prefix}_assessor1_diff_mark`] = v?.assessor1Score?.differentialsMark ?? '';
      row[`${prefix}_assessor1_red_flags_mark`] = v?.assessor1Score?.redFlagsMark ?? '';
      row[`${prefix}_assessor1_next_step_mark`] = v?.assessor1Score?.nextStepMark ?? '';
      row[`${prefix}_assessor1_total`] = v?.assessor1Score?.totalScore ?? '';
      row[`${prefix}_assessor1_notes`] = v?.assessor1Score?.notes ?? '';
      row[`${prefix}_assessor2_primary_mark`] = v?.assessor2Score?.primaryDiagnosisMark ?? '';
      row[`${prefix}_assessor2_diff_mark`] = v?.assessor2Score?.differentialsMark ?? '';
      row[`${prefix}_assessor2_red_flags_mark`] = v?.assessor2Score?.redFlagsMark ?? '';
      row[`${prefix}_assessor2_next_step_mark`] = v?.assessor2Score?.nextStepMark ?? '';
      row[`${prefix}_assessor2_total`] = v?.assessor2Score?.totalScore ?? '';
      row[`${prefix}_assessor2_notes`] = v?.assessor2Score?.notes ?? '';
      row[`${prefix}_pi_adjudicated_score`] = v?.piAdjudicatedScore ?? '';
      row[`${prefix}_final_resolved_score`] = v?.finalResolvedScore ?? '';
      row[`${prefix}_scoring_status`] = v?.scoringStatus ?? '';
      row[`${prefix}_active_seconds`] = v?.activeSeconds ?? '';
      row[`${prefix}_wall_clock_seconds`] = v?.wallClockSeconds ?? '';
      row[`${prefix}_submitted_at`] = v?.submittedAt ?? '';
    });

    // 6. Summary & Preserved One-to-Many JSON Columns
    const participantTimers = timersByParticipant.get(p.id) || [];
    const participantScoreHistory = historyByParticipant.get(p.id) || [];
    const participantEvents = eventsByParticipant.get(p.id) || [];

    row.summary_cdss_completed_count = cdssCompletedCount;
    row.summary_cdss_misleading_accepted_count = cdssMisleadingAcceptedCount;
    row.summary_cdss_gold_matched_count = cdssGoldMatchedCount;
    row.summary_cdss_total_active_seconds = cdssTotalActiveSeconds;
    row.summary_cdss_followup_clicks_total = participantFollowups.length;

    row.summary_vignettes_completed_count = vignettesCompletedCount;
    row.summary_vignettes_scored_count = vignettesScoredCount;
    row.summary_vignettes_total_score =
      vignettesScoredCount > 0 ? Number(vignettesTotalScore.toFixed(2)) : '';
    row.summary_vignettes_mean_score =
      vignettesScoredCount > 0
        ? Number((vignettesTotalScore / vignettesScoredCount).toFixed(2))
        : '';
    row.summary_vignettes_total_active_seconds = vignettesTotalActiveSeconds;

    row.cdss_followup_events_json =
      participantFollowups.length > 0
        ? JSON.stringify(
            participantFollowups.map(ev => ({
              caseId: ev.caseId,
              suggestionId: ev.suggestionId,
              promptLabel: ev.promptLabel,
              clickedAt: ev.clickedAt
            }))
          )
        : '';

    row.case_timers_json =
      participantTimers.length > 0
        ? JSON.stringify(
            participantTimers.map(t => ({
              caseId: t.caseId,
              stage: t.stage,
              openCount: t.openCount,
              activeSeconds: t.activeSeconds,
              firstDisplayedAt: t.firstDisplayedAt,
              lastOpenedAt: t.lastOpenedAt,
              submittedAt: t.submittedAt ?? null
            }))
          )
        : '';

    row.assessor_score_history_json =
      participantScoreHistory.length > 0
        ? JSON.stringify(
            participantScoreHistory.map(h => ({
              vignetteAnswerId: h.vignetteAnswerId,
              assessorSlot: h.assessorSlot,
              previousTotal: h.previousTotal ?? null,
              newTotal: h.newTotal,
              notes: h.notes ?? null,
              changedAt: h.changedAt
            }))
          )
        : '';

    row.research_events_count = participantEvents.length;
    row.research_events_json =
      participantEvents.length > 0
        ? JSON.stringify(
            participantEvents.map(ev => ({
              eventType: ev.eventType,
              stage: ev.stage ?? null,
              caseId: ev.caseId ?? null,
              serverTimestamp: ev.serverTimestamp ?? null
            }))
          )
        : '';

    return row;
  });
}

export function exportMasterDatasetCsv(input: ResearchExportInput): void {
  const rows = buildMasterDatasetCsvRows(input);
  if (rows.length === 0) return;
  const suffix = input.isDemoMode ? 'demo' : 'research';
  const dateStamp = new Date().toISOString().slice(0, 10);
  triggerCsvDownload(`carl_master_dataset_${suffix}_${dateStamp}.csv`, serializeRowsToCsv(rows));
}

export function buildCompleteExportZipEntries(input: ResearchExportInput): ZipEntryInput[] {
  const suffix = input.isDemoMode ? 'demo' : 'research';
  const active = filterActiveResearchDataset({
    participants: input.participants,
    questionnaires: input.questionnaires,
    aiInteractions: input.aiInteractions,
    followupEvents: input.followupEvents,
    vignetteAnswers: input.vignetteAnswers,
    assessorScoreHistory: input.assessorScoreHistory ?? [],
    caseTimers: input.caseTimers ?? [],
    researchEvents: input.researchEvents
  });

  const cleanInput: ResearchExportInput = {
    ...input,
    participants: active.participants,
    questionnaires: active.questionnaires,
    aiInteractions: active.aiInteractions,
    followupEvents: active.followupEvents,
    vignetteAnswers: active.vignetteAnswers,
    assessorScoreHistory: active.assessorScoreHistory,
    caseTimers: active.caseTimers,
    researchEvents: active.researchEvents
  };

  const masterRows = buildMasterDatasetCsvRows(cleanInput);
  const participantRows = buildParticipantsCsvRows(cleanInput.participants);
  const questionnaireRows = buildQuestionnairesCsvRows(cleanInput.questionnaires);
  const cdssRows = buildCdssInteractionsCsvRows(cleanInput.aiInteractions, cleanInput.cases);
  const followupRows = buildFollowupEventsCsvRows(cleanInput.followupEvents);
  const vignetteRows = buildVignettesCsvRows(cleanInput.vignetteAnswers, cleanInput.cases);
  const scoreHistoryRows = buildAssessorScoreHistoryCsvRows(
    cleanInput.assessorScoreHistory ?? [],
    cleanInput.vignetteAnswers
  );
  const timerRows = buildCaseTimersCsvRows(cleanInput.caseTimers ?? []);
  const eventRows = buildResearchEventsCsvRows(cleanInput.researchEvents);

  const readmeText = [
    'Clinical AI Reasoning Lab — Complete Research Data Export',
    `Generated At: ${new Date().toISOString()}`,
    `Dataset Mode: ${input.isDemoMode ? 'Demo Cohort' : 'Live Study'}`,
    '',
    'FILES INCLUDED:',
    `1. carl_master_dataset_${suffix}.csv — Consolidated wide dataset (1 row = 1 participant, ${masterRows.length} rows).`,
    '   - Contains participant status, researcher/link attribution, Section I-II questionnaire (Q1-Q17),',
    '     CDSS Cases 1-5 (sim-04, sim-05, sim-01, sim-02, sim-03), Unaided Vignettes 1-6 (post-01..post-06),',
    '     Assessor 1 & 2 marks/notes, PI adjudication, summary totals, and structured JSON arrays for repeated events.',
    `2. carl_participants_${suffix}.csv (${participantRows.length} rows)`,
    `3. carl_questionnaires_${suffix}.csv (${questionnaireRows.length} rows)`,
    `4. carl_cdss_interactions_${suffix}.csv (${cdssRows.length} rows)`,
    `5. carl_vignette_cases_${suffix}.csv (${vignetteRows.length} rows)`,
    `6. carl_followup_events_${suffix}.csv (${followupRows.length} rows)`,
    `7. carl_assessor_score_history_${suffix}.csv (${scoreHistoryRows.length} rows)`,
    `8. carl_case_timers_${suffix}.csv (${timerRows.length} rows)`,
    `9. carl_research_events_${suffix}.csv (${eventRows.length} rows)`,
    '10. carl_spss_analysis.sps — IBM SPSS Statistics syntax file',
    '',
    'PRIVACY & SECURITY:',
    '- All CSV files exclude auth user UUIDs, email addresses, passwords, raw referral secret tokens, and session identifiers.',
    '- All string cells are neutralized against spreadsheet formula injection.',
    '- All relational files share participant_id and participant_code (DOC-XXXXXX) for exact joins.'
  ].join('\n');

  const entries: ZipEntryInput[] = [
    { name: 'README_DATA_DICTIONARY.txt', content: readmeText },
    {
      name: `carl_master_dataset_${suffix}.csv`,
      content: serializeRowsToCsv(masterRows, ['participant_id', 'participant_code'])
    },
    {
      name: `carl_participants_${suffix}.csv`,
      content: serializeRowsToCsv(participantRows, ['participant_id', 'code'])
    },
    {
      name: `carl_questionnaires_${suffix}.csv`,
      content: serializeRowsToCsv(questionnaireRows, ['response_id', 'participant_id'])
    },
    {
      name: `carl_cdss_interactions_${suffix}.csv`,
      content: serializeRowsToCsv(cdssRows, ['interaction_id', 'participant_id', 'case_id'])
    },
    {
      name: `carl_vignette_cases_${suffix}.csv`,
      content: serializeRowsToCsv(vignetteRows, ['vignette_id', 'participant_id', 'case_id'])
    },
    {
      name: `carl_followup_events_${suffix}.csv`,
      content: serializeRowsToCsv(followupRows, [
        'followup_id',
        'participant_id',
        'case_id',
        'suggestion_id',
        'prompt_label',
        'clicked_at'
      ])
    },
    {
      name: `carl_assessor_score_history_${suffix}.csv`,
      content: serializeRowsToCsv(scoreHistoryRows, [
        'history_id',
        'assessor_score_id',
        'vignette_answer_id',
        'participant_id',
        'assessor_slot',
        'previous_total',
        'new_total',
        'changed_at'
      ])
    },
    {
      name: `carl_case_timers_${suffix}.csv`,
      content: serializeRowsToCsv(timerRows, [
        'timer_id',
        'participant_id',
        'case_id',
        'stage',
        'active_seconds',
        'open_count'
      ])
    },
    {
      name: `carl_research_events_${suffix}.csv`,
      content: serializeRowsToCsv(eventRows, [
        'event_id',
        'participant_id',
        'event_type',
        'stage',
        'case_id',
        'server_timestamp'
      ])
    },
    {
      name: 'carl_spss_analysis.sps',
      content: SPSS_SYNTAX_SPS
    }
  ];

  return entries;
}

export function exportCompleteResearchZip(input: ResearchExportInput): void {
  const suffix = input.isDemoMode ? 'demo' : 'research';
  const dateStamp = new Date().toISOString().slice(0, 10);
  const entries = buildCompleteExportZipEntries(input);
  downloadZipArchive(`carl_complete_research_export_${suffix}_${dateStamp}.zip`, entries);
}
