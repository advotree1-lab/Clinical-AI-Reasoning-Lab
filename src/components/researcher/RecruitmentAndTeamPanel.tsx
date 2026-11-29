import React, { useState } from 'react';
import {
  Copy,
  Check,
  Link2,
  Users,
  ShieldCheck,
  Plus,
  Ban,
  RotateCcw,
  AlertCircle,
  CheckCircle2
} from 'lucide-react';
import {
  Participant,
  RecruitmentLink,
  ResearchTeamMember,
  ResearcherOperationalParticipant
} from '../../types';
import { researchStore } from '../../services/researchStore';
import {
  computeParticipantWorkflowStats,
  formatRecruitmentLinkStatusLabel,
  getRecruitmentLinkStatus
} from '../../utils/recruitmentStats';

interface RecruitmentAndTeamPanelProps {
  member: ResearchTeamMember | null;
  teamMembers: ResearchTeamMember[];
  recruitmentLinks: RecruitmentLink[];
  operationalParticipants: ResearcherOperationalParticipant[];
  participants: Participant[];
  isDemoMode: boolean;
  onLinksChanged?: () => Promise<void> | void;
}

export const RecruitmentAndTeamPanel: React.FC<RecruitmentAndTeamPanelProps> = ({
  member,
  teamMembers,
  recruitmentLinks,
  operationalParticipants,
  participants,
  isDemoMode,
  onLinksChanged
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [linkLabel, setLinkLabel] = useState<string>('');
  const [usageMode, setUsageMode] = useState<'one_time' | 'custom' | 'unlimited'>('one_time');
  const [customMaxUses, setCustomMaxUses] = useState<string>('10');
  const [expiryDays, setExpiryDays] = useState<string>('none');
  const [targetResearcherId, setTargetResearcherId] = useState<string>(member?.id || '');
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [togglingLinkId, setTogglingLinkId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const buildShareUrl = (token: string) =>
    `${window.location.origin}/?ref=${encodeURIComponent(token)}`;

  const handleCopyUrl = async (link: RecruitmentLink) => {
    const shareUrl = buildShareUrl(link.token);
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedId(link.id);
      window.setTimeout(() => setCopiedId(null), 2200);
    } catch {
      setCopiedId(null);
    }
  };

  if (isDemoMode) {
    return (
      <div className="p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-3">
        <h3 className="text-base font-bold text-slate-900">
          Recruitment Links &amp; Research Team Roster
        </h3>
        <p className="text-xs text-slate-600 leading-relaxed">
          Recruitment link generation, revocation, and team target metrics operate in live study mode. Sign in with an authorised team account to create or manage online recruitment links.
        </p>
      </div>
    );
  }

  const canManageLinks = member?.role === 'pi' || member?.role === 'researcher';
  const eligibleAssignees = teamMembers.filter(
    t => t.isActive && (t.role === 'researcher' || t.role === 'pi')
  );

  const handleCreateLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageLinks || isCreating) return;
    setActionMessage(null);

    let maxUses: number | null = 1;
    if (usageMode === 'custom') {
      const parsed = parseInt(customMaxUses, 10);
      if (Number.isNaN(parsed) || parsed <= 0) {
        setActionMessage({
          type: 'error',
          text: 'Custom usage limit must be a positive whole number.'
        });
        return;
      }
      maxUses = parsed;
    } else if (usageMode === 'unlimited') {
      maxUses = null;
    }

    const parsedExpiry = expiryDays === 'none' ? null : parseInt(expiryDays, 10);

    setIsCreating(true);
    try {
      const created = await researchStore.createLiveRecruitmentLink({
        label: linkLabel.trim() || (usageMode === 'one_time' ? 'One-Time Clinician Invitation' : 'Cohort Recruitment Link'),
        maxUses,
        expiresInDays: parsedExpiry,
        researcherId: member?.role === 'pi' && targetResearcherId ? targetResearcherId : undefined
      });
      setLinkLabel('');
      await onLinksChanged?.();

      try {
        await navigator.clipboard.writeText(buildShareUrl(created.token));
        setCopiedId(created.id);
        window.setTimeout(() => setCopiedId(null), 2500);
        setActionMessage({
          type: 'success',
          text: 'New recruitment link generated and copied to clipboard.'
        });
      } catch {
        setActionMessage({
          type: 'success',
          text: 'New recruitment link generated. Use Copy Link in the table below to share it.'
        });
      }
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to generate recruitment link.'
      });
    } finally {
      setIsCreating(false);
    }
  };

  const handleToggleLinkActive = async (link: RecruitmentLink, nextActive: boolean) => {
    if (togglingLinkId) return;
    setActionMessage(null);
    setTogglingLinkId(link.id);
    try {
      await researchStore.setLiveRecruitmentLinkActive(link.id, nextActive);
      await onLinksChanged?.();
      setActionMessage({
        type: 'success',
        text: nextActive
          ? 'Recruitment link reactivated.'
          : 'Recruitment link revoked. New participants can no longer enroll with it.'
      });
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to update recruitment link status.'
      });
    } finally {
      setTogglingLinkId(null);
    }
  };

  const linkOwnerById = new Map<string, string>();
  recruitmentLinks.forEach(l => linkOwnerById.set(l.id, l.researcherId));

  const getMemberWorkflowStats = (teamMemberRow: ResearchTeamMember) => {
    const matchesMember = (p: Participant | ResearcherOperationalParticipant) =>
      p.recruitedBy === teamMemberRow.id ||
      (p.recruitmentLinkId ? linkOwnerById.get(p.recruitmentLinkId) === teamMemberRow.id : false) ||
      (p.researcherCode
        ? p.researcherCode.toLowerCase() === teamMemberRow.researcherCode.toLowerCase()
        : false);

    const list =
      participants.length > 0
        ? participants.filter(matchesMember)
        : operationalParticipants.filter(matchesMember);
    return computeParticipantWorkflowStats(list);
  };

  const memberById = new Map<string, ResearchTeamMember>();
  teamMembers.forEach(t => memberById.set(t.id, t));

  return (
    <div className="space-y-6">
      {/* Role-Scoped Governance Notice */}
      <div className="p-4 rounded-xl bg-teal-50/70 border border-teal-200 text-xs text-teal-950 flex items-start gap-3 leading-relaxed">
        <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
        <div>
          <strong className="font-semibold text-teal-900 block">
            Secure Online Recruitment &amp; Attribution Controls
          </strong>
          {member?.role === 'pi'
            ? 'As Principal Investigator, you can generate, copy, revoke, and audit recruitment links across all active researchers. Participant enrollment via any link automatically binds immutable researcher attribution on the server.'
            : 'Generate single-use or capacity-limited online recruitment links for your clinical cohorts. Doctors opening your link see only the participant study flow and are automatically attributed to your researcher account.'}
        </div>
      </div>

      {/* Generate New Recruitment Link */}
      {canManageLinks && (
        <form
          onSubmit={e => void handleCreateLink(e)}
          className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-200">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Generate New Recruitment Link
              </h3>
              <p className="text-xs text-slate-500">
                Creates an unpredictable tokenised invitation URL (<code className="font-mono text-slate-700">/?ref=&lt;token&gt;</code>) with automatic server-side attribution.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Link Label (Optional)
              </label>
              <input
                type="text"
                value={linkLabel}
                onChange={e => setLinkLabel(e.target.value)}
                placeholder="e.g., Medicine Ward Batch 1"
                maxLength={100}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white focus:outline-none focus:border-teal-600"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Enrolment Limit
              </label>
              <select
                value={usageMode}
                onChange={e =>
                  setUsageMode(e.target.value as 'one_time' | 'custom' | 'unlimited')
                }
                className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white focus:outline-none focus:border-teal-600"
              >
                <option value="one_time">One-Time Enrolment (1 use)</option>
                <option value="custom">Custom Max Uses</option>
                <option value="unlimited">Unlimited Uses</option>
              </select>
              {usageMode === 'custom' && (
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={customMaxUses}
                  onChange={e => setCustomMaxUses(e.target.value)}
                  className="mt-2 w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-mono text-slate-900 bg-white"
                  placeholder="Max enrolments"
                />
              )}
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Link Validity Window
              </label>
              <select
                value={expiryDays}
                onChange={e => setExpiryDays(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white focus:outline-none focus:border-teal-600"
              >
                <option value="none">No Expiry</option>
                <option value="7">Expires in 7 days</option>
                <option value="30">Expires in 30 days</option>
                <option value="90">Expires in 90 days</option>
              </select>
            </div>

            {member?.role === 'pi' ? (
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Assign to Researcher
                </label>
                <select
                  value={targetResearcherId}
                  onChange={e => setTargetResearcherId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white focus:outline-none focus:border-teal-600"
                >
                  {eligibleAssignees.map(tm => (
                    <option key={tm.id} value={tm.id}>
                      {tm.fullName} ({tm.researcherCode})
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={isCreating}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-700 disabled:bg-slate-400 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{isCreating ? 'Generating...' : 'Generate New Link'}</span>
                </button>
              </div>
            )}
          </div>

          {member?.role === 'pi' && (
            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={isCreating}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-700 disabled:bg-slate-400 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{isCreating ? 'Generating...' : 'Generate New Link'}</span>
              </button>
            </div>
          )}

          {actionMessage && (
            <div
              className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
                actionMessage.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              {actionMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
              )}
              <span>{actionMessage.text}</span>
            </div>
          )}
        </form>
      )}

      {/* Recruitment Links Table */}
      <div className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-200">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-teal-600" />
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Recruitment Links ({recruitmentLinks.length})
              </h3>
              <p className="text-xs text-slate-500">
                Shareable referral URLs automatically attributed to the assigned researcher upon participant enrollment.
              </p>
            </div>
          </div>
        </div>

        {recruitmentLinks.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
            No recruitment links created yet. Use the generator above to issue your first invitation link.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-700">
                  <th className="p-3 font-semibold">Label</th>
                  <th className="p-3 font-semibold">Link Token</th>
                  {member?.role === 'pi' && <th className="p-3 font-semibold">Assigned Researcher</th>}
                  <th className="p-3 font-semibold">Created</th>
                  <th className="p-3 font-semibold text-right">Enrolments</th>
                  <th className="p-3 font-semibold">Status</th>
                  <th className="p-3 font-semibold">Expires</th>
                  <th className="p-3 font-semibold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recruitmentLinks.map(link => {
                  const owner = memberById.get(link.researcherId);
                  const computedStatus = getRecruitmentLinkStatus(link);
                  const statusLabel = formatRecruitmentLinkStatusLabel(computedStatus);
                  const shareUrl = buildShareUrl(link.token);
                  const canManageThisLink =
                    member?.role === 'pi' || link.researcherId === member?.id;
                  const isUpdating = togglingLinkId === link.id;

                  return (
                    <tr key={link.id} className="hover:bg-slate-50/70">
                      <td className="p-3 font-medium text-slate-900">
                        {link.label || 'Standard Referral Link'}
                      </td>
                      <td className="p-3 font-mono text-slate-600 text-[11px]">
                        {link.token.length > 18 ? `${link.token.slice(0, 12)}…${link.token.slice(-4)}` : link.token}
                      </td>
                      {member?.role === 'pi' && (
                        <td className="p-3 text-slate-700 whitespace-nowrap">
                          {owner ? `${owner.fullName} (${owner.researcherCode})` : link.researcherId.slice(0, 8)}
                        </td>
                      )}
                      <td className="p-3 font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                        {new Date(link.createdAt).toLocaleDateString()}
                      </td>
                      <td className="p-3 text-right font-mono tabular-nums text-slate-900 font-semibold whitespace-nowrap">
                        {link.usesCount} / {link.maxUses ?? '∞'}
                      </td>
                      <td className="p-3 font-mono whitespace-nowrap">
                        <span
                          className={
                            computedStatus === 'active'
                              ? 'text-emerald-700 font-semibold'
                              : computedStatus === 'exhausted'
                              ? 'text-amber-700 font-semibold'
                              : computedStatus === 'revoked'
                              ? 'text-rose-700 font-semibold'
                              : 'text-slate-500 font-semibold'
                          }
                        >
                          {statusLabel}
                        </span>
                      </td>
                      <td className="p-3 font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                        {link.expiresAt ? new Date(link.expiresAt).toLocaleDateString() : 'No expiry'}
                      </td>
                      <td className="p-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleCopyUrl(link)}
                            title={shareUrl}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded transition-colors whitespace-nowrap cursor-pointer"
                          >
                            {copiedId === link.id ? (
                              <>
                                <Check className="w-3 h-3 text-teal-700" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3 text-teal-700" />
                                <span>Copy Link</span>
                              </>
                            )}
                          </button>

                          {canManageThisLink && (
                            link.isActive ? (
                              <button
                                type="button"
                                disabled={isUpdating}
                                onClick={() => void handleToggleLinkActive(link, false)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer"
                              >
                                <Ban className="w-3 h-3" />
                                <span>{isUpdating ? '...' : 'Revoke'}</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={isUpdating}
                                onClick={() => void handleToggleLinkActive(link, true)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>{isUpdating ? '...' : 'Reactivate'}</span>
                              </button>
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Research Team Roster */}
      <div className="p-5 sm:p-6 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-4">
        <div className="flex items-center gap-2 pb-3 border-b border-slate-200">
          <Users className="w-4 h-4 text-teal-600" />
          <div>
            <h3 className="text-base font-bold text-slate-900">
              {member?.role === 'pi'
                ? `Authorized Research Team Roster (${teamMembers.length})`
                : 'My Research Team Profile & Recruitment Target'}
            </h3>
            <p className="text-xs text-slate-500">
              Active research staff accounts, recruitment targets, and verified workflow completion counts.
            </p>
          </div>
        </div>

        {teamMembers.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
            No team records loaded.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-700">
                  <th className="p-3 font-semibold">Code</th>
                  <th className="p-3 font-semibold">Name &amp; Email</th>
                  <th className="p-3 font-semibold">Role</th>
                  <th className="p-3 font-semibold text-right">Recruited / Target</th>
                  <th className="p-3 font-semibold text-right">Started</th>
                  <th className="p-3 font-semibold text-right">In Progress</th>
                  <th className="p-3 font-semibold text-right">Completed</th>
                  <th className="p-3 font-semibold text-right">Not Started</th>
                  <th className="p-3 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {teamMembers.map(tm => {
                  const stats = getMemberWorkflowStats(tm);
                  return (
                    <tr key={tm.id} className="hover:bg-slate-50/70">
                      <td className="p-3 font-mono font-bold text-slate-900">{tm.researcherCode}</td>
                      <td className="p-3">
                        <div className="font-semibold text-slate-900">{tm.fullName}</div>
                        <div className="text-[11px] text-slate-500">{tm.email}</div>
                      </td>
                      <td className="p-3 font-medium text-slate-700 whitespace-nowrap">
                        {tm.role === 'pi'
                          ? 'Principal Investigator'
                          : tm.role === 'assessor'
                          ? `Independent Assessor (Slot ${tm.assessorSlot ?? '?'})`
                          : 'Research Team Member'}
                      </td>
                      <td className="p-3 text-right font-mono tabular-nums text-slate-900 font-semibold">
                        {stats.totalRecruited} / {tm.recruitmentTarget}
                      </td>
                      <td className="p-3 text-right font-mono tabular-nums text-slate-800">
                        {stats.started}
                      </td>
                      <td className="p-3 text-right font-mono tabular-nums text-teal-700">
                        {stats.inProgress}
                      </td>
                      <td className="p-3 text-right font-mono tabular-nums text-emerald-700 font-semibold">
                        {stats.completed}
                      </td>
                      <td className="p-3 text-right font-mono tabular-nums text-slate-600">
                        {stats.notStarted}
                      </td>
                      <td className="p-3 font-mono">
                        <span className={tm.isActive ? 'text-emerald-700 font-semibold' : 'text-slate-400'}>
                          {tm.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
