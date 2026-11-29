import { Participant } from '../types';

export interface ParsedSelfWithdrawRpcResult {
  status: 'withdrawn_deleted' | 'no_enrollment_record';
  removedParticipantId: string | null;
  deletedRows: number;
}

export function isParticipantCompletedForWithdrawal(
  participant?: Pick<Participant, 'completed' | 'completionStatus'> | null
): boolean {
  if (!participant) return false;
  return Boolean(participant.completed) || participant.completionStatus === 'completed';
}

export function shouldInvokeSelfWithdrawRpc(
  hasParticipantRecord: boolean,
  sessionType: 'none' | 'anonymous_participant' | 'authenticated_user'
): boolean {
  return hasParticipantRecord || sessionType === 'anonymous_participant';
}

export function parseParticipantSelfWithdrawRpcResponse(
  data: unknown
): ParsedSelfWithdrawRpcResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Unexpected response from participant self-withdrawal service.');
  }

  const payload = data as {
    status?: unknown;
    removed_participant_id?: unknown;
    deleted_rows?: unknown;
  };

  if (payload.status !== 'withdrawn_deleted' && payload.status !== 'no_enrollment_record') {
    throw new Error('Unexpected status returned by participant self-withdrawal service.');
  }

  if (payload.status === 'withdrawn_deleted') {
    if (
      typeof payload.removed_participant_id !== 'string' ||
      payload.removed_participant_id.trim().length === 0
    ) {
      throw new Error('Participant self-withdrawal did not confirm removed participant ID.');
    }
    if (
      payload.deleted_rows !== undefined &&
      (typeof payload.deleted_rows !== 'number' || payload.deleted_rows !== 1)
    ) {
      throw new Error('Participant self-withdrawal did not delete the expected participant record.');
    }
    return {
      status: 'withdrawn_deleted',
      removedParticipantId: payload.removed_participant_id,
      deletedRows: payload.deleted_rows ?? 1
    };
  }

  if (
    payload.removed_participant_id !== undefined &&
    payload.removed_participant_id !== null
  ) {
    throw new Error('Unexpected participant ID returned for no_enrollment_record withdrawal.');
  }
  if (
    payload.deleted_rows !== undefined &&
    (typeof payload.deleted_rows !== 'number' || payload.deleted_rows !== 0)
  ) {
    throw new Error('Unexpected deleted row count returned for no_enrollment_record withdrawal.');
  }

  return {
    status: 'no_enrollment_record',
    removedParticipantId: null,
    deletedRows: 0
  };
}
