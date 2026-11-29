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
  currentStage?: number;
  questionnaireCompletedAt?: string | null;
  cdssCompletedAt?: string | null;
  vignettesCompletedAt?: string | null;
}

export function getParticipantWorkflowCategory(
  p: WorkflowTrackableParticipant
): ParticipantWorkflowCategory {
  if (p.completed || p.completionStatus === 'completed') {
    return 'completed';
  }
  if (p.completionStatus === 'abandoned') {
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
    currentStage: p.currentStage,
    questionnaireCompletedAt: p.questionnaireCompletedAt,
    cdssCompletedAt: p.cdssCompletedAt,
    vignettesCompletedAt: p.vignettesCompletedAt
  };
}
