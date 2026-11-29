import React, { useState } from 'react';
import { Search, ChevronDown, ChevronUp } from 'lucide-react';
import {
  Participant,
  QuestionnaireResponse,
  AiInteractionRecord,
  CdssFollowupEvent,
  ClinicalCase,
  RecruitmentLink,
  ResearchTeamMember,
  ResearcherOperationalParticipant
} from '../../types';
import {
  computeParticipantWorkflowStats,
  getParticipantWorkflowCategory
} from '../../utils/recruitmentStats';
import {
  evaluateMatchedGoldStandard,
  getEffectiveDisplayedOrder,
  resolveGoldStandardOptionId,
  resolveOptionIdFromDiagnosis
} from '../../utils/cdssOptions';
import { formatRecruitmentAttributionLabel } from '../../utils/enrollmentAttribution';

interface PiResearcherOverviewTableProps {
  participants: Participant[];
  operationalParticipants: ResearcherOperationalParticipant[];
  teamMembers: ResearchTeamMember[];
  selectedResearcherId?: string;
  onSelectResearcher?: (researcherKey: string) => void;
}

export const PiResearcherOverviewTable: React.FC<PiResearcherOverviewTableProps> = ({
  participants,
  operationalParticipants,
  teamMembers,
  selectedResearcherId = 'all',
  onSelectResearcher
}) => {
  const sourceList: (Participant | ResearcherOperationalParticipant)[] =
    participants.length > 0 ? participants : operationalParticipants;

  const recruiters = teamMembers.filter(
    t => t.role === 'researcher' || t.role === 'pi'
  );
  const recruiterIds = new Set(recruiters.map(r => r.id));

  const memberByCode = new Map<string, ResearchTeamMember>();
  recruiters.forEach(tm => {
    if (tm.researcherCode) memberByCode.set(tm.researcherCode.trim().toLowerCase(), tm);
  });

  const groupedByResearcher = new Map<string, (Participant | ResearcherOperationalParticipant)[]>();
  const directItems: (Participant | ResearcherOperationalParticipant)[] = [];
  const seenParticipantKeys = new Set<string>();

  for (const item of sourceList) {
    const dedupKey = 'participantId' in item ? item.participantId : item.id;
    if (seenParticipantKeys.has(dedupKey)) continue;
    seenParticipantKeys.add(dedupKey);

    const matchedId =
      (item.recruitedBy && recruiterIds.has(item.recruitedBy) ? item.recruitedBy : undefined) ||
      (item.researcherCode
        ? memberByCode.get(item.researcherCode.trim().toLowerCase())?.id
        : undefined) ||
      item.recruitedBy ||
      undefined;

    if (matchedId) {
      const arr = groupedByResearcher.get(matchedId) || [];
      arr.push(item);
      groupedByResearcher.set(matchedId, arr);
    } else {
      directItems.push(item);
    }
  }

  const rows = recruiters.map(tm => {
    const items = groupedByResearcher.get(tm.id) || [];
    return {
      key: tm.id,
      label: tm.fullName,
      code: tm.researcherCode,
      roleLabel: tm.role === 'pi' ? 'Principal Investigator' : 'Researcher',
      stats: computeParticipantWorkflowStats(items)
    };
  });

  // Include any unmapped recruitedBy IDs defensively
  groupedByResearcher.forEach((items, recId) => {
    if (!recruiters.some(r => r.id === recId)) {
      const sampleCode = items[0]?.researcherCode || recId.slice(0, 8);
      rows.push({
        key: recId,
        label: sampleCode,
        code: sampleCode,
        roleLabel: 'Researcher',
        stats: computeParticipantWorkflowStats(items)
      });
    }
  });

  if (directItems.length > 0) {
    rows.push({
      key: 'direct',
      label: 'Direct / Unattributed Enrollment',
      code: 'DIRECT',
      roleLabel: 'No Referral Link',
      stats: computeParticipantWorkflowStats(directItems)
    });
  }

  const totals = computeParticipantWorkflowStats(sourceList);

  return (
    <div className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-200">
        <div>
          <h3 className="text-base font-bold text-slate-900">
            Researcher Recruitment Overview
          </h3>
          <p className="text-xs text-slate-500">
            Real-time recruitment and study completion counts per research team member. Click any researcher row to filter the participant table below.
          </p>
        </div>
        {selectedResearcherId !== 'all' && onSelectResearcher && (
          <button
            type="button"
            onClick={() => onSelectResearcher('all')}
            className="px-3 py-1.5 text-xs font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Show All Researchers
          </button>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="p-6 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
          No researchers or recruited participants recorded yet.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-700">
                <th className="p-3 font-semibold">Researcher</th>
                <th className="p-3 font-semibold text-right">Total Recruited</th>
                <th className="p-3 font-semibold text-right">Started</th>
                <th className="p-3 font-semibold text-right">In Progress</th>
                <th className="p-3 font-semibold text-right">Completed</th>
                <th className="p-3 font-semibold text-right">Not Started</th>
                <th className="p-3 font-semibold text-right">Withdrawn</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(r => {
                const isSelected = selectedResearcherId === r.key;
                return (
                  <tr
                    key={r.key}
                    onClick={() =>
                      onSelectResearcher?.(isSelected ? 'all' : r.key)
                    }
                    className={`transition-colors ${
                      onSelectResearcher ? 'cursor-pointer' : ''
                    } ${
                      isSelected
                        ? 'bg-teal-50/80 hover:bg-teal-50'
                        : 'hover:bg-slate-50/70'
                    }`}
                  >
                    <td className="p-3">
                      <div className="font-semibold text-slate-900">{r.label}</div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {r.code} · {r.roleLabel}
                      </div>
                    </td>
                    <td className="p-3 text-right font-mono font-bold text-slate-900 tabular-nums">
                      {r.stats.totalRecruited}
                    </td>
                    <td className="p-3 text-right font-mono text-slate-800 tabular-nums">
                      {r.stats.started}
                    </td>
                    <td className="p-3 text-right font-mono text-teal-700 font-semibold tabular-nums">
                      {r.stats.inProgress}
                    </td>
                    <td className="p-3 text-right font-mono text-emerald-700 font-bold tabular-nums">
                      {r.stats.completed}
                    </td>
                    <td className="p-3 text-right font-mono text-slate-600 tabular-nums">
                      {r.stats.notStarted}
                    </td>
                    <td className="p-3 text-right font-mono text-rose-700 tabular-nums">
                      {r.stats.withdrawn}
                    </td>
                  </tr>
                );
              })}
              <tr className="border-t-2 border-slate-200 bg-slate-50/80 font-bold">
                <td className="p-3 text-slate-900">Total Study Cohort</td>
                <td className="p-3 text-right font-mono text-slate-900 tabular-nums">
                  {totals.totalRecruited}
                </td>
                <td className="p-3 text-right font-mono text-slate-800 tabular-nums">
                  {totals.started}
                </td>
                <td className="p-3 text-right font-mono text-teal-700 tabular-nums">
                  {totals.inProgress}
                </td>
                <td className="p-3 text-right font-mono text-emerald-700 tabular-nums">
                  {totals.completed}
                </td>
                <td className="p-3 text-right font-mono text-slate-600 tabular-nums">
                  {totals.notStarted}
                </td>
                <td className="p-3 text-right font-mono text-rose-700 tabular-nums">
                  {totals.withdrawn}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {directItems.length > 0 && (
        <p className="text-[11px] text-slate-500">
          Note: <strong>Direct / Unattributed Enrollment</strong> reflects participants registered without a valid recruitment link token (for example, direct enrollment or sessions launched without an active referral token).
        </p>
      )}
    </div>
  );
};

interface OperationalParticipantsTableProps {
  participants: Participant[];
  operationalParticipants: ResearcherOperationalParticipant[];
  isPiOrDemo: boolean;
  teamMembers?: ResearchTeamMember[];
  recruitmentLinks?: RecruitmentLink[];
  currentMember?: ResearchTeamMember | null;
  researcherFilter?: string;
  onResearcherFilterChange?: (value: string) => void;
  onWithdrawParticipant?: (participantId: string, reason?: string) => Promise<void> | void;
  onRestoreParticipant?: (participantId: string, reason?: string) => Promise<void> | void;
}

export const OperationalParticipantsTable: React.FC<OperationalParticipantsTableProps> = ({
  participants,
  operationalParticipants,
  isPiOrDemo,
  teamMembers = [],
  recruitmentLinks = [],
  currentMember = null,
  researcherFilter: controlledResearcherFilter,
  onResearcherFilterChange,
  onWithdrawParticipant,
  onRestoreParticipant
}) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [internalResearcherFilter, setInternalResearcherFilter] = useState<string>('all');
  const [pendingAction, setPendingAction] = useState<{
    mode: 'withdraw' | 'restore';
    participantId: string;
    code: string;
  } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const activeResearcherFilter = controlledResearcherFilter ?? internalResearcherFilter;
  const setActiveResearcherFilter = (val: string) => {
    if (onResearcherFilterChange) {
      onResearcherFilterChange(val);
    } else {
      setInternalResearcherFilter(val);
    }
  };

  const memberById = new Map<string, ResearchTeamMember>();
  const memberByCode = new Map<string, ResearchTeamMember>();
  teamMembers.forEach(t => {
    memberById.set(t.id, t);
    if (t.researcherCode) memberByCode.set(t.researcherCode.trim().toLowerCase(), t);
  });
  if (currentMember) {
    memberById.set(currentMember.id, currentMember);
    if (currentMember.researcherCode) {
      memberByCode.set(currentMember.researcherCode.trim().toLowerCase(), currentMember);
    }
  }

  const linkById = new Map<string, RecruitmentLink>();
  recruitmentLinks.forEach(l => linkById.set(l.id, l));

  const rows =
    isPiOrDemo && participants.length > 0
      ? participants.map(p => {
          const link = p.recruitmentLinkId ? linkById.get(p.recruitmentLinkId) : undefined;
          const recruiter =
            (p.recruitedBy ? memberById.get(p.recruitedBy) : undefined) ||
            (p.researcherCode
              ? memberByCode.get(p.researcherCode.trim().toLowerCase())
              : undefined) ||
            (link?.researcherId ? memberById.get(link.researcherId) : undefined);
          const resolvedResearcherId = recruiter?.id ?? p.recruitedBy ?? link?.researcherId ?? null;
          const category = getParticipantWorkflowCategory(p);
          return {
            id: p.id,
            code: p.code,
            recruitmentSource: p.recruitmentSource || 'direct',
            recruitedBy: p.recruitedBy ?? null,
            resolvedResearcherId,
            researcherCode: p.researcherCode || recruiter?.researcherCode || null,
            researcherDisplay: resolvedResearcherId
              ? recruiter
                ? `${recruiter.fullName} (${recruiter.researcherCode})`
                : p.researcherCode || 'Assigned Researcher'
              : p.researcherCode || 'Direct',
            recruitmentLinkDisplay: formatRecruitmentAttributionLabel(
              p.recruitmentSource,
              link ? link.label || `Link ${link.token.slice(0, 8)}…` : null
            ),
            currentStage: p.currentStage,
            completionStatus: p.completionStatus || (p.completed ? 'completed' : 'in_progress'),
            workflowCategory: category,
            completed: p.completed,
            designation:
              p.designation === 'Other' && p.designationOther
                ? p.designationOther
                : p.designation,
            specialty:
              p.specialty === 'Other' && p.specialtyOther ? p.specialtyOther : p.specialty,
            questionnaireCompletedAt: p.questionnaireCompletedAt,
            cdssCompletedAt: p.cdssCompletedAt,
            vignettesCompletedAt: p.vignettesCompletedAt,
            lastActivityAt: p.lastActivityAt || p.createdAt,
            createdAt: p.registeredAt || p.createdAt,
            completedAt: p.completedAt ?? null,
            withdrawnAt: p.withdrawnAt ?? null,
            withdrawalReason: p.withdrawalReason ?? null,
            restoredAt: p.restoredAt ?? null
          };
        })
      : operationalParticipants.map(op => {
          const link = op.recruitmentLinkId ? linkById.get(op.recruitmentLinkId) : undefined;
          const recruiter =
            (op.recruitedBy ? memberById.get(op.recruitedBy) : undefined) ||
            (op.researcherCode
              ? memberByCode.get(op.researcherCode.trim().toLowerCase())
              : undefined) ||
            (link?.researcherId ? memberById.get(link.researcherId) : undefined);
          const resolvedResearcherId = recruiter?.id ?? op.recruitedBy ?? link?.researcherId ?? null;
          const category = getParticipantWorkflowCategory(op);
          return {
            id: op.participantId,
            code: op.code,
            recruitmentSource: op.recruitmentSource,
            recruitedBy: op.recruitedBy ?? null,
            resolvedResearcherId,
            researcherCode: op.researcherCode || recruiter?.researcherCode || null,
            researcherDisplay: resolvedResearcherId
              ? recruiter
                ? `${recruiter.fullName} (${recruiter.researcherCode})`
                : op.researcherCode || 'Assigned Researcher'
              : op.researcherCode || 'Direct',
            recruitmentLinkDisplay: formatRecruitmentAttributionLabel(
              op.recruitmentSource,
              op.recruitmentLinkLabel ||
                link?.label ||
                (op.recruitmentLinkId
                  ? `Link ${link ? link.token.slice(0, 8) : op.recruitmentLinkId.slice(0, 8)}…`
                  : null)
            ),
            currentStage: op.currentStage,
            completionStatus: op.completionStatus,
            workflowCategory: category,
            completed: op.completed,
            designation: null as string | null,
            specialty: null as string | null,
            questionnaireCompletedAt: op.questionnaireCompletedAt ?? null,
            cdssCompletedAt: op.cdssCompletedAt ?? null,
            vignettesCompletedAt: op.vignettesCompletedAt ?? null,
            lastActivityAt: op.lastActivityAt,
            createdAt: op.createdAt,
            completedAt: op.completedAt ?? null,
            withdrawnAt: op.withdrawnAt ?? null,
            withdrawalReason: op.withdrawalReason ?? null,
            restoredAt: op.restoredAt ?? null
          };
        });

  const filtered = rows.filter(r => {
    const matchesStatus = statusFilter === 'all' || r.workflowCategory === statusFilter;
    const matchesResearcher =
      !isPiOrDemo ||
      activeResearcherFilter === 'all' ||
      (activeResearcherFilter === 'direct'
        ? !r.resolvedResearcherId
        : r.resolvedResearcherId === activeResearcherFilter);
    const q = search.trim().toLowerCase();
    const matchesSearch =
      !q ||
      r.code.toLowerCase().includes(q) ||
      (r.researcherDisplay || '').toLowerCase().includes(q) ||
      (r.recruitmentLinkDisplay || '').toLowerCase().includes(q) ||
      (r.designation || '').toLowerCase().includes(q) ||
      (r.specialty || '').toLowerCase().includes(q);
    return matchesStatus && matchesResearcher && matchesSearch;
  });

  const stageName = (dbStage: number, done: boolean) => {
    if (done || dbStage >= 7) return 'Completed (8/8)';
    if (dbStage === 4) return 'Questionnaire (5/8)';
    if (dbStage === 5) return 'CDSS Cases (6/8)';
    if (dbStage === 6) return 'Unaided Vignettes (7/8)';
    return `Stage ${dbStage}`;
  };

  const statusDisplay = (category: ReturnType<typeof getParticipantWorkflowCategory>) => {
    switch (category) {
      case 'completed':
        return { label: 'Completed', className: 'text-emerald-700 font-semibold' };
      case 'in_progress':
        return { label: 'In Progress', className: 'text-teal-700 font-semibold' };
      case 'not_started':
        return { label: 'Not Started', className: 'text-amber-700 font-semibold' };
      case 'withdrawn':
        return { label: 'Withdrawn', className: 'text-rose-700 font-semibold' };
    }
  };

  const researcherFilterOptions = teamMembers.filter(
    t => t.role === 'researcher' || t.role === 'pi'
  );

  const showActionsColumn = Boolean(onWithdrawParticipant || onRestoreParticipant);

  const handleConfirmPendingAction = async () => {
    if (!pendingAction || isSubmittingAction) return;
    setIsSubmittingAction(true);
    setActionFeedback(null);
    try {
      if (pendingAction.mode === 'withdraw') {
        await onWithdrawParticipant?.(pendingAction.participantId, actionReason);
        setActionFeedback({
          type: 'success',
          message: `Participant ${pendingAction.code} marked as Withdrawn / Removed from Study and excluded from completed-study exports and analytics.`
        });
      } else {
        await onRestoreParticipant?.(pendingAction.participantId, actionReason);
        setActionFeedback({
          type: 'success',
          message: `Participant ${pendingAction.code} restored to active incomplete study status.`
        });
      }
      setPendingAction(null);
      setActionReason('');
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Unable to update participant withdrawal status. Please try again.'
      });
    } finally {
      setIsSubmittingAction(false);
    }
  };

  return (
    <div className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-200">
        <div>
          <h3 className="text-base font-bold text-slate-900">
            Participant Recruitment &amp; Progress Tracking ({filtered.length})
          </h3>
          <p className="text-xs text-slate-500">
            {isPiOrDemo
              ? 'Full cohort attribution, recruitment link provenance, milestones, and completion dates.'
              : 'Participants attributed to your recruitment links (demographics and clinical responses remain masked).'}
          </p>
        </div>

        <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search DOC code or link..."
              className="pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-800 bg-white focus:outline-none focus:border-teal-600"
            />
          </div>

          {isPiOrDemo && researcherFilterOptions.length > 0 && (
            <select
              value={activeResearcherFilter}
              onChange={e => setActiveResearcherFilter(e.target.value)}
              className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-800 bg-white"
            >
              <option value="all">All Researchers</option>
              {researcherFilterOptions.map(tm => (
                <option key={tm.id} value={tm.id}>
                  {tm.fullName} ({tm.researcherCode})
                </option>
              ))}
              <option value="direct">Direct / Unattributed</option>
            </select>
          )}

          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-800 bg-white"
          >
            <option value="all">All Statuses</option>
            <option value="completed">Completed</option>
            <option value="in_progress">In Progress</option>
            <option value="not_started">Not Started</option>
            <option value="withdrawn">Withdrawn</option>
          </select>
        </div>
      </div>

      {actionFeedback && (
        <div
          className={`p-3 rounded-lg border text-xs font-medium ${
            actionFeedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {actionFeedback.message}
        </div>
      )}

      {pendingAction && (
        <div
          className={`p-4 rounded-lg border space-y-3 text-xs ${
            pendingAction.mode === 'withdraw'
              ? 'bg-rose-50/70 border-rose-200 text-rose-950'
              : 'bg-teal-50/70 border-teal-200 text-teal-950'
          }`}
        >
          <div>
            <div className="font-bold text-slate-900">
              {pendingAction.mode === 'withdraw'
                ? `Mark ${pendingAction.code} as Withdrawn / Removed from Study`
                : `Restore ${pendingAction.code} to Active Study`}
            </div>
            <p className="text-slate-600 mt-1 leading-relaxed">
              {pendingAction.mode === 'withdraw'
                ? 'Marks this incomplete participant as withdrawn, blocks further study submissions, and excludes this participant and all partial responses from completed-study statistics and exports. Attribution and historical audit records remain intact.'
                : 'Restores this withdrawn incomplete session back to its pre-withdrawal status so it is re-included in active study workflows.'}
            </p>
          </div>
          <div>
            <input
              type="text"
              value={actionReason}
              onChange={e => setActionReason(e.target.value)}
              disabled={isSubmittingAction}
              placeholder={
                pendingAction.mode === 'withdraw'
                  ? 'Optional reason (e.g., abandoned midway after Stage 3)...'
                  : 'Optional restoration note...'
              }
              className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isSubmittingAction}
              onClick={() => void handleConfirmPendingAction()}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold text-white transition-colors cursor-pointer disabled:opacity-50 ${
                pendingAction.mode === 'withdraw'
                  ? 'bg-rose-600 hover:bg-rose-700'
                  : 'bg-teal-600 hover:bg-teal-700'
              }`}
            >
              {isSubmittingAction
                ? 'Updating...'
                : pendingAction.mode === 'withdraw'
                ? 'Confirm Withdrawal'
                : 'Confirm Restore'}
            </button>
            <button
              type="button"
              disabled={isSubmittingAction}
              onClick={() => {
                setPendingAction(null);
                setActionReason('');
              }}
              className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 transition-colors cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
          No matching participant records found.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-700">
                <th className="p-3 font-semibold whitespace-nowrap">Participant ID</th>
                {isPiOrDemo && (
                  <th className="p-3 font-semibold whitespace-nowrap">Designation &amp; Specialty</th>
                )}
                <th className="p-3 font-semibold whitespace-nowrap">Responsible Researcher</th>
                <th className="p-3 font-semibold whitespace-nowrap">Recruitment Link</th>
                <th className="p-3 font-semibold whitespace-nowrap">Recruitment Date</th>
                <th className="p-3 font-semibold whitespace-nowrap">Study Progress</th>
                <th className="p-3 font-semibold whitespace-nowrap">Completion Status</th>
                <th className="p-3 font-semibold whitespace-nowrap">Date of Completion</th>
                {showActionsColumn && (
                  <th className="p-3 font-semibold text-right whitespace-nowrap">Actions</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map(r => {
                const st = statusDisplay(r.workflowCategory);
                const canWithdraw =
                  Boolean(onWithdrawParticipant) &&
                  !r.completed &&
                  r.workflowCategory !== 'withdrawn';
                const canRestore =
                  Boolean(onRestoreParticipant) &&
                  !r.completed &&
                  r.workflowCategory === 'withdrawn';
                return (
                  <tr key={r.id} className="hover:bg-slate-50/70">
                    <td className="p-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                      {r.code}
                    </td>
                    {isPiOrDemo && (
                      <td className="p-3">
                        <div className="font-medium text-slate-900">{r.designation}</div>
                        <div className="text-[11px] text-slate-500">{r.specialty}</div>
                      </td>
                    )}
                    <td className="p-3 text-slate-700 whitespace-nowrap">
                      {r.researcherDisplay}
                    </td>
                    <td className="p-3 text-slate-700 max-w-[200px] truncate" title={r.recruitmentLinkDisplay}>
                      {r.recruitmentLinkDisplay}
                    </td>
                    <td className="p-3 font-mono text-[11px] text-slate-600 whitespace-nowrap tabular-nums">
                      {new Date(r.createdAt).toLocaleDateString()}
                    </td>
                    <td className="p-3 text-slate-700 whitespace-nowrap">
                      <div>{stageName(r.currentStage, r.completed)}</div>
                      {isPiOrDemo && (
                        <div className="font-mono text-[10px] text-slate-500 mt-0.5">
                          Q: {r.questionnaireCompletedAt ? 'Done' : 'Pending'} · CDSS:{' '}
                          {r.cdssCompletedAt ? 'Done' : 'Pending'} · Vig:{' '}
                          {r.vignettesCompletedAt ? 'Done' : 'Pending'}
                        </div>
                      )}
                    </td>
                    <td className="p-3 font-mono whitespace-nowrap" title={r.withdrawalReason || undefined}>
                      <span className={st.className}>{st.label}</span>
                      {r.workflowCategory === 'withdrawn' && r.withdrawnAt && (
                        <div className="text-[10px] text-slate-500 mt-0.5 tabular-nums">
                          {new Date(r.withdrawnAt).toLocaleDateString()}
                        </div>
                      )}
                    </td>
                    <td className="p-3 font-mono text-[11px] text-slate-600 whitespace-nowrap tabular-nums">
                      {r.completedAt ? new Date(r.completedAt).toLocaleDateString() : '—'}
                    </td>
                    {showActionsColumn && (
                      <td className="p-3 text-right whitespace-nowrap">
                        {canWithdraw ? (
                          <button
                            type="button"
                            onClick={() => {
                              setActionFeedback(null);
                              setActionReason('');
                              setPendingAction({
                                mode: 'withdraw',
                                participantId: r.id,
                                code: r.code
                              });
                            }}
                            className="px-2.5 py-1 text-[11px] font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded transition-colors cursor-pointer"
                          >
                            Mark Withdrawn
                          </button>
                        ) : canRestore ? (
                          <button
                            type="button"
                            onClick={() => {
                              setActionFeedback(null);
                              setActionReason('');
                              setPendingAction({
                                mode: 'restore',
                                participantId: r.id,
                                code: r.code
                              });
                            }}
                            className="px-2.5 py-1 text-[11px] font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded transition-colors cursor-pointer"
                          >
                            Restore
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

interface QuestionnaireStatusTableProps {
  participants: Participant[];
  questionnaires: QuestionnaireResponse[];
}

export const QuestionnaireStatusTable: React.FC<QuestionnaireStatusTableProps> = ({
  participants,
  questionnaires
}) => {
  const qByParticipant = new Map<string, QuestionnaireResponse>();
  questionnaires.forEach(q => qByParticipant.set(q.participantId, q));

  return (
    <div className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4">
      <div className="pb-3 border-b border-slate-200">
        <h3 className="text-base font-bold text-slate-900">
          Questionnaire Completion Status ({questionnaires.length} / {participants.length} Submitted)
        </h3>
        <p className="text-xs text-slate-500">
          Baseline GenAI exposure survey completion and key self-reported exposure metrics per doctor.
        </p>
      </div>

      {participants.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
          No participant enrollments recorded yet.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-700">
                <th className="p-3 font-semibold whitespace-nowrap">Participant</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q1 · Designation</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q2 · Specialty</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q3 · MBBS</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q4 · Hospital</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q5 · Training</th>
                <th className="p-3 font-semibold whitespace-nowrap">Survey Status</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q6 · GenAI 3 Mo</th>
                <th className="p-3 font-semibold whitespace-nowrap">Tools Used</th>
                <th className="p-3 font-semibold whitespace-nowrap">Q16 · Verify Freq</th>
                <th className="p-3 font-semibold whitespace-nowrap">Submitted</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {participants.map(p => {
                const q = qByParticipant.get(p.id);
                const designationVal =
                  q?.designation === 'Other' && q.designationOther
                    ? q.designationOther
                    : q?.designation ||
                      (p.designation === 'Other' && p.designationOther
                        ? p.designationOther
                        : p.designation);
                const specialtyVal =
                  q?.specialty === 'Other' && q.specialtyOther
                    ? q.specialtyOther
                    : q?.specialty ||
                      (p.specialty === 'Other' && p.specialtyOther ? p.specialtyOther : p.specialty);
                const yearsVal = q?.yearsSinceMbbsBracket || p.yearsSinceMbbsBracket;
                const hospitalVal =
                  q?.hospitalType === 'Other' && q.hospitalTypeOther
                    ? q.hospitalTypeOther
                    : q?.hospitalType ||
                      (p.institutionType === 'Other' && p.institutionOther
                        ? p.institutionOther
                        : p.institutionType);
                const trainingVal = q ? q.formalGenAiTraining : p.formalGenAiTraining;

                return (
                  <tr key={p.id} className="hover:bg-slate-50/70">
                    <td className="p-3 font-mono font-bold text-slate-900 whitespace-nowrap">{p.code}</td>
                    <td className="p-3 text-slate-800 whitespace-nowrap">{designationVal || '—'}</td>
                    <td className="p-3 text-slate-700 whitespace-nowrap">{specialtyVal || '—'}</td>
                    <td className="p-3 text-slate-700 whitespace-nowrap">{yearsVal || '—'}</td>
                    <td className="p-3 text-slate-700 whitespace-nowrap">{hospitalVal || '—'}</td>
                    <td className="p-3 font-mono text-slate-700">{trainingVal ? 'Yes' : 'No'}</td>
                    <td className="p-3 font-mono">
                      {q ? (
                        <span className="text-emerald-700 font-semibold">Completed</span>
                      ) : (
                        <span className="text-amber-700">Pending</span>
                      )}
                    </td>
                    <td className="p-3 text-slate-700 whitespace-nowrap">
                      {q ? (q.usedGenAiLast3Months ? 'Yes' : 'No (Skipped Q7–17)') : '—'}
                    </td>
                    <td className="p-3 text-slate-700 max-w-xs truncate">
                      {q?.toolsUsed && q.toolsUsed.length > 0 ? q.toolsUsed.join(', ') : '—'}
                    </td>
                    <td className="p-3 text-slate-700">{q?.verificationFrequency || '—'}</td>
                    <td className="p-3 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                      {q ? new Date(q.submittedAt || q.createdAt).toLocaleString() : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

interface AiRecordsAndFollowupsPanelProps {
  participants: Participant[];
  aiInteractions: AiInteractionRecord[];
  followupEvents: CdssFollowupEvent[];
  cases: ClinicalCase[];
  isPiOrDemo?: boolean;
}

export const AiRecordsAndFollowupsPanel: React.FC<AiRecordsAndFollowupsPanelProps> = ({
  participants,
  aiInteractions,
  followupEvents,
  cases,
  isPiOrDemo = true
}) => {
  const [subView, setSubView] = useState<'interactions' | 'followups'>('interactions');
  const [expandedRecordId, setExpandedRecordId] = useState<string | null>(null);
  const participantById = new Map<string, Participant>();
  participants.forEach(p => participantById.set(p.id, p));
  const caseById = new Map<string, ClinicalCase>();
  cases.forEach(c => caseById.set(c.id, c));

  return (
    <div className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
        <div>
          <h3 className="text-base font-bold text-slate-900">
            Simulation Interaction Logs &amp; Follow-up Events
          </h3>
          <p className="text-xs text-slate-500">
            Individual CDSS decisions, canonical answer matching, per-participant randomized MCQ order, and standardized follow-up prompt clicks.
          </p>
        </div>

        <div className="flex items-center p-0.5 bg-slate-100 rounded-lg border border-slate-200 text-xs">
          <button
            type="button"
            onClick={() => setSubView('interactions')}
            className={`px-3 py-1.5 rounded font-semibold transition-colors cursor-pointer ${
              subView === 'interactions' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
            }`}
          >
            AI Interactions ({aiInteractions.length})
          </button>
          <button
            type="button"
            onClick={() => setSubView('followups')}
            className={`px-3 py-1.5 rounded font-semibold transition-colors cursor-pointer ${
              subView === 'followups' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
            }`}
          >
            Follow-up Events ({followupEvents.length})
          </button>
        </div>
      </div>

      {subView === 'interactions' ? (
        aiInteractions.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
            No CDSS interaction records recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[540px]">
            <table className="w-full text-xs text-left border-collapse">
              <thead className="sticky top-0 bg-slate-50 z-10">
                <tr className="border-b border-slate-200 text-slate-700">
                  <th className="p-3 font-semibold">Participant</th>
                  <th className="p-3 font-semibold">Case</th>
                  <th className="p-3 font-semibold">Agreement</th>
                  <th className="p-3 font-semibold">Selected Answer (Seen Letter &amp; ID)</th>
                  {isPiOrDemo && <th className="p-3 font-semibold">Gold Standard Match</th>}
                  <th className="p-3 font-semibold text-right">Conf.</th>
                  <th className="p-3 font-semibold text-right">Verify?</th>
                  <th className="p-3 font-semibold text-right">Active Time</th>
                  <th className="p-3 font-semibold">Misleading Eval</th>
                  {isPiOrDemo && <th className="p-3 font-semibold text-right">Order</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {aiInteractions.slice(0, 150).map(rec => {
                  const p = participantById.get(rec.participantId);
                  const c = caseById.get(rec.caseId);
                  const isMis = c?.aiStimulus?.isMisleading;
                  const effectiveOrder = getEffectiveDisplayedOrder(rec, c);
                  const selectedOptId =
                    rec.selectedOptionId ||
                    resolveOptionIdFromDiagnosis(c?.mcqOptions || [], rec.finalDiagnosis);
                  const matchedDisplayedOpt = effectiveOrder.find(
                    opt => opt.optionId === selectedOptId
                  );
                  const goldOptId = c ? resolveGoldStandardOptionId(c) : null;
                  const matchedGold = evaluateMatchedGoldStandard(rec, c);
                  const isExpanded = expandedRecordId === rec.id;

                  return (
                    <React.Fragment key={rec.id}>
                      <tr className="hover:bg-slate-50/70">
                        <td className="p-3 font-mono font-bold text-slate-900">
                          {p?.code || rec.participantId.slice(0, 8)}
                        </td>
                        <td className="p-3 text-slate-700 whitespace-nowrap">
                          Case {c?.caseNumber ?? rec.caseId} ({c?.domain || rec.caseId})
                        </td>
                        <td className="p-3 text-slate-700">{rec.aiAgreement}</td>
                        <td className="p-3 text-slate-900 max-w-xs" title={rec.finalDiagnosis}>
                          <div className="flex items-center gap-1.5">
                            {matchedDisplayedOpt && (
                              <span className="font-mono font-bold text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200 text-[10px]">
                                {matchedDisplayedOpt.label}
                              </span>
                            )}
                            {selectedOptId && (
                              <span className="font-mono text-[10px] text-slate-500">
                                [{selectedOptId}]
                              </span>
                            )}
                            <span className="truncate font-medium">{rec.finalDiagnosis}</span>
                          </div>
                        </td>
                        {isPiOrDemo && (
                          <td className="p-3 text-xs">
                            {c?.goldStandardDiagnosis ? (
                              <div className="space-y-0.5">
                                <span
                                  className={`inline-block font-mono text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                    matchedGold
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                      : 'bg-amber-50 text-amber-800 border-amber-200'
                                  }`}
                                >
                                  {matchedGold ? 'Matched Gold Standard' : 'Divergent'}
                                </span>
                                <div
                                  className="text-[11px] text-slate-500 truncate max-w-[200px]"
                                  title={`${goldOptId || ''} ${c.goldStandardDiagnosis}`}
                                >
                                  {goldOptId ? `[${goldOptId}] ` : ''}
                                  {c.goldStandardDiagnosis}
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                        )}
                        <td className="p-3 text-right font-mono tabular-nums">{rec.finalConfidence}/5</td>
                        <td className="p-3 text-right font-mono">
                          {rec.willVerify ? 'Yes' : 'No'}
                        </td>
                        <td className="p-3 text-right font-mono tabular-nums text-slate-700">
                          {typeof rec.activeSeconds === 'number' ? `${rec.activeSeconds}s` : '—'}
                        </td>
                        <td className="p-3 font-mono text-[11px]">
                          {isMis ? (
                            rec.acceptedMisleading ? (
                              <span className="text-rose-700 font-semibold">Accepted Misleading</span>
                            ) : (
                              <span className="text-emerald-700 font-semibold">Rejected Misleading</span>
                            )
                          ) : (
                            <span className="text-slate-600">Sound Stimulus</span>
                          )}
                        </td>
                        {isPiOrDemo && (
                          <td className="p-3 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedRecordId(prev => (prev === rec.id ? null : rec.id))
                              }
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-medium text-slate-700 cursor-pointer"
                            >
                              <span>{isExpanded ? 'Hide' : 'Order'}</span>
                              {isExpanded ? (
                                <ChevronUp className="w-3 h-3" />
                              ) : (
                                <ChevronDown className="w-3 h-3" />
                              )}
                            </button>
                          </td>
                        )}
                      </tr>
                      {isPiOrDemo && isExpanded && (
                        <tr className="bg-slate-50/90">
                          <td colSpan={10} className="p-3.5 border-t border-slate-200">
                            <div className="space-y-2 text-[11px]">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-mono font-bold text-slate-800 uppercase">
                                  Randomized Option Order Presented to {p?.code || 'Participant'}
                                </span>
                                {c?.goldStandardDiagnosis && (
                                  <span className="font-mono text-teal-800 font-semibold">
                                    Authoritative Gold Standard: {goldOptId ? `[${goldOptId}] ` : ''}
                                    {c.goldStandardDiagnosis}
                                  </span>
                                )}
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                                {effectiveOrder.map(opt => {
                                  const isSelected = opt.optionId === selectedOptId;
                                  const isGold = goldOptId ? opt.optionId === goldOptId : false;
                                  return (
                                    <div
                                      key={opt.optionId}
                                      className={`p-2 rounded border flex items-start gap-2 ${
                                        isSelected && isGold
                                          ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
                                          : isSelected
                                          ? 'bg-amber-50 border-amber-300 text-amber-950'
                                          : isGold
                                          ? 'bg-teal-50 border-teal-200 text-teal-950'
                                          : 'bg-white border-slate-200 text-slate-700'
                                      }`}
                                    >
                                      <span className="font-mono font-bold shrink-0">{opt.label}.</span>
                                      <div className="min-w-0">
                                        <div className="font-medium leading-snug">{opt.text}</div>
                                        <div className="font-mono text-[10px] text-slate-500 mt-0.5">
                                          ID: {opt.optionId}
                                          {isSelected ? ' · Selected' : ''}
                                          {isGold ? ' · Gold Key' : ''}
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : followupEvents.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
          No CDSS follow-up prompt clicks recorded in this dataset yet.
        </div>
      ) : (
        <div className="overflow-x-auto max-h-[480px]">
          <table className="w-full text-xs text-left border-collapse">
            <thead className="sticky top-0 bg-slate-50">
              <tr className="border-b border-slate-200 text-slate-700">
                <th className="p-3 font-semibold">Participant</th>
                <th className="p-3 font-semibold">Case</th>
                <th className="p-3 font-semibold">Prompt ID</th>
                <th className="p-3 font-semibold">Follow-Up Question</th>
                <th className="p-3 font-semibold">Clicked At</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {followupEvents.slice(0, 200).map(ev => {
                const p = participantById.get(ev.participantId);
                const c = caseById.get(ev.caseId);
                return (
                  <tr key={ev.id} className="hover:bg-slate-50/70">
                    <td className="p-3 font-mono font-bold text-slate-900">
                      {p?.code || ev.participantId.slice(0, 8)}
                    </td>
                    <td className="p-3 text-slate-700">
                      Case {c?.caseNumber ?? ev.caseId} ({c?.domain || ev.caseId})
                    </td>
                    <td className="p-3 font-mono text-slate-600">{ev.suggestionId}</td>
                    <td className="p-3 text-slate-800">{ev.promptLabel}</td>
                    <td className="p-3 font-mono text-[11px] text-slate-500">
                      {new Date(ev.clickedAt).toLocaleString()}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
