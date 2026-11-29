import {
  Participant,
  ParticipantCompletionStatus,
  RecruitmentLink,
  ResearcherOperationalParticipant
} from '../types';

export type ParticipantWorkflowCategory =
  | 'completed'
  | 'in_progress'
  | 'not_started'
  | 'withdrawn';

export interface ParticipantWorkflowStats {
  totalRecruited: number;
  started: number;
  inProgress: number;
  completed: number;
  notStarted: number;
  withdrawn: number;
}

export interface WorkflowTrackableParticipant {
  completed: boolean;
  completionStatus?: ParticipantCompletionStatus;
  withdrawnAt?: string | null;
  currentStage?: number;
  questionnaireCompletedAt?: string | null;
  cdssCompletedAt?: string | null;
  vignettesCompletedAt?: string | null;
}

export function isWithdrawnParticipant(
  p: Pick<WorkflowTrackableParticipant, 'completed' | 'completionStatus' | 'withdrawnAt'>
): boolean {
  if (p.completed || p.completionStatus === 'completed') return false;
  return (
    p.completionStatus === 'withdrawn' ||
    p.completionStatus === 'abandoned' ||
    Boolean(p.withdrawnAt)
  );
}

export function getParticipantWorkflowCategory(
  p: WorkflowTrackableParticipant
): ParticipantWorkflowCategory {
  if (p.completed || p.completionStatus === 'completed') {
    return 'completed';
  }
  if (isWithdrawnParticipant(p)) {
    return 'withdrawn';
  }
  const hasBegunTasks =
    p.completionStatus === 'in_progress' ||
    Boolean(p.questionnaireCompletedAt) ||
    Boolean(p.cdssCompletedAt) ||
    Boolean(p.vignettesCompletedAt) ||
    (typeof p.currentStage === 'number' && p.currentStage >= 5);

  if (!hasBegunTasks && (p.completionStatus === 'registered' || !p.completionStatus)) {
    return 'not_started';
  }
  return 'in_progress';
}

export function filterActiveParticipants<
  T extends Pick<WorkflowTrackableParticipant, 'completed' | 'completionStatus' | 'withdrawnAt'>
>(items: T[]): T[] {
  return items.filter(item => !isWithdrawnParticipant(item));
}

export function filterActiveResearchDataset<
  TParticipant extends Participant,
  TOperational extends ResearcherOperationalParticipant,
  TQuestionnaire extends { participantId: string },
  TAiInteraction extends { participantId: string },
  TFollowupEvent extends { participantId: string },
  TVignetteAnswer extends { participantId: string; id?: string },
  TScoreHistory extends { vignetteAnswerId: string },
  TCaseTimer extends { participantId: string },
  TResearchEvent extends { participantId: string }
>(input: {
  participants: TParticipant[];
  operationalParticipants?: TOperational[];
  questionnaires?: TQuestionnaire[];
  aiInteractions?: TAiInteraction[];
  followupEvents?: TFollowupEvent[];
  vignetteAnswers?: TVignetteAnswer[];
  assessorScoreHistory?: TScoreHistory[];
  caseTimers?: TCaseTimer[];
  researchEvents?: TResearchEvent[];
}): {
  withdrawnIds: Set<string>;
  participants: TParticipant[];
  operationalParticipants: TOperational[];
  questionnaires: TQuestionnaire[];
  aiInteractions: TAiInteraction[];
  followupEvents: TFollowupEvent[];
  vignetteAnswers: TVignetteAnswer[];
  assessorScoreHistory: TScoreHistory[];
  caseTimers: TCaseTimer[];
  researchEvents: TResearchEvent[];
} {
  const withdrawnIds = new Set<string>();
  input.participants.forEach(p => {
    if (isWithdrawnParticipant(p)) {
      withdrawnIds.add(p.id);
    }
  });
  (input.operationalParticipants ?? []).forEach(op => {
    if (isWithdrawnParticipant(op)) {
      withdrawnIds.add(op.participantId);
    }
  });

  const activeParticipants = input.participants.filter(p => !withdrawnIds.has(p.id));
  const activeOperationalParticipants = (input.operationalParticipants ?? []).filter(
    op => !withdrawnIds.has(op.participantId)
  );
  const activeVignetteAnswers = (input.vignetteAnswers ?? []).filter(
    v => !withdrawnIds.has(v.participantId)
  );
  const activeVignetteIds = new Set(
    activeVignetteAnswers
      .map(v => v.id)
      .filter((id): id is string => Boolean(id))
  );

  return {
    withdrawnIds,
    participants: activeParticipants,
    operationalParticipants: activeOperationalParticipants,
    questionnaires: (input.questionnaires ?? []).filter(q => !withdrawnIds.has(q.participantId)),
    aiInteractions: (input.aiInteractions ?? []).filter(ai => !withdrawnIds.has(ai.participantId)),
    followupEvents: (input.followupEvents ?? []).filter(ev => !withdrawnIds.has(ev.participantId)),
    vignetteAnswers: activeVignetteAnswers,
    assessorScoreHistory: (input.assessorScoreHistory ?? []).filter(h =>
      activeVignetteIds.has(h.vignetteAnswerId)
    ),
    caseTimers: (input.caseTimers ?? []).filter(t => !withdrawnIds.has(t.participantId)),
    researchEvents: (input.researchEvents ?? []).filter(ev => !withdrawnIds.has(ev.participantId))
  };
}

export function computeParticipantWorkflowStats(
  items: WorkflowTrackableParticipant[]
): ParticipantWorkflowStats {
  let completed = 0;
  let inProgress = 0;
  let notStarted = 0;
  let withdrawn = 0;
  let started = 0;

  for (const item of items) {
    const category = getParticipantWorkflowCategory(item);
    if (category === 'completed') {
      completed += 1;
      started += 1;
    } else if (category === 'in_progress') {
      inProgress += 1;
      started += 1;
    } else if (category === 'not_started') {
      notStarted += 1;
    } else {
      withdrawn += 1;
      const beganBeforeWithdrawal =
        Boolean(item.questionnaireCompletedAt) ||
        Boolean(item.cdssCompletedAt) ||
        Boolean(item.vignettesCompletedAt) ||
        (typeof item.currentStage === 'number' && item.currentStage >= 5);
      if (beganBeforeWithdrawal) {
        started += 1;
      }
    }
  }

  return {
    totalRecruited: items.length,
    started,
    inProgress,
    completed,
    notStarted,
    withdrawn
  };
}

export type ComputedRecruitmentLinkStatus = 'active' | 'exhausted' | 'revoked' | 'expired';

export function getRecruitmentLinkStatus(
  link: Pick<RecruitmentLink, 'isActive' | 'maxUses' | 'usesCount' | 'expiresAt'>,
  now: Date = new Date()
): ComputedRecruitmentLinkStatus {
  if (!link.isActive) return 'revoked';
  if (link.expiresAt && new Date(link.expiresAt) <= now) return 'expired';
  if (link.maxUses !== null && link.maxUses !== undefined && link.usesCount >= link.maxUses) {
    return 'exhausted';
  }
  return 'active';
}

export function formatRecruitmentLinkStatusLabel(status: ComputedRecruitmentLinkStatus): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'exhausted':
      return 'Exhausted';
    case 'revoked':
      return 'Revoked';
    case 'expired':
      return 'Expired';
  }
}

export function normalizeTrackableFromParticipantOrOp(
  p: Participant | ResearcherOperationalParticipant
): WorkflowTrackableParticipant {
  return {
    completed: p.completed,
    completionStatus: p.completionStatus,
    withdrawnAt: p.withdrawnAt,
    currentStage: p.currentStage,
    questionnaireCompletedAt: p.questionnaireCompletedAt,
    cdssCompletedAt: p.cdssCompletedAt,
    vignettesCompletedAt: p.vignettesCompletedAt
  };
}
