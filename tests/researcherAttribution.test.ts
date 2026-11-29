import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Participant,
  ParticipantCompletionStatus,
  RecruitmentLink,
  RecruitmentSource,
  ResearchTeamMember,
  ResearcherOperationalParticipant
} from '../src/types/index.ts';
import {
  buildEnrollParticipantRpcPayload,
  formatRecruitmentAttributionLabel
} from '../src/utils/enrollmentAttribution.ts';
import {
  computeParticipantWorkflowStats,
  getParticipantWorkflowCategory
} from '../src/utils/recruitmentStats.ts';
import { buildParticipantsCsvRows } from '../src/services/masterExport.ts';

interface StoredHandoff {
  id: string;
  handoffToken: string;
  researcherId: string;
  researcherCode: string;
  createdByAuthUserId: string;
  expiresAtMs: number;
  consumedAtMs: number | null;
  consumedByParticipantId: string | null;
}

interface SessionUser {
  authUserId: string;
  isAnonymous: boolean;
}

/**
 * In-memory faithful model of the Supabase PostgreSQL schema & SECURITY DEFINER RPCs:
 *   - create_supervised_handoff()
 *   - enroll_participant(...)
 *   - get_researcher_operational_participants()
 */
class AttributionDbHarness {
  teamMembers: ResearchTeamMember[] = [];
  recruitmentLinks: RecruitmentLink[] = [];
  handoffs: StoredHandoff[] = [];
  participants: Array<Participant & { authUserId: string }> = [];
  currentUser: SessionUser | null = null;
  private codeCounter = 0;

  signInAsTeamMember(authUserId: string): void {
    this.currentUser = { authUserId, isAnonymous: false };
  }

  signOutAndStartAnonymousSession(): string {
    const anonUid = `anon-${crypto.randomUUID()}`;
    this.currentUser = { authUserId: anonUid, isAnonymous: true };
    return anonUid;
  }

  resumeAnonymousSession(anonUid: string): void {
    this.currentUser = { authUserId: anonUid, isAnonymous: true };
  }

  createSupervisedHandoff(nowMs = Date.now()): {
    handoffToken: string;
    researcherCode: string;
    expiresAt: string;
  } {
    if (!this.currentUser || this.currentUser.isAnonymous) {
      throw new Error('Authenticated research team credentials required.');
    }

    const member = this.teamMembers.find(
      m =>
        m.authUserId === this.currentUser!.authUserId &&
        m.isActive &&
        (m.role === 'pi' || m.role === 'researcher')
    );
    if (!member) {
      throw new Error('Active Principal Investigator or Researcher membership required.');
    }

    const handoffToken = crypto.randomBytes(24).toString('hex');
    const expiresAtMs = nowMs + 12 * 60 * 60 * 1000;
    this.handoffs.push({
      id: crypto.randomUUID(),
      handoffToken,
      researcherId: member.id,
      researcherCode: member.researcherCode,
      createdByAuthUserId: this.currentUser.authUserId,
      expiresAtMs,
      consumedAtMs: null,
      consumedByParticipantId: null
    });

    return {
      handoffToken,
      researcherCode: member.researcherCode,
      expiresAt: new Date(expiresAtMs).toISOString()
    };
  }

  enrollParticipant(
    rawPayload: Record<string, unknown>,
    nowMs = Date.now()
  ): Participant & { authUserId: string } {
    if (!this.currentUser) {
      throw new Error('Authentication required before participant enrollment.');
    }
    if (this.teamMembers.some(m => m.authUserId === this.currentUser!.authUserId)) {
      throw new Error('Research team accounts cannot enroll as study participants.');
    }
    if (rawPayload.p_consent_given !== true) {
      throw new Error('Informed consent is required before enrollment.');
    }

    const existing = this.participants.find(
      p => p.authUserId === this.currentUser!.authUserId
    );
    if (existing) {
      return existing;
    }

    const cleanReferral =
      typeof rawPayload.p_referral_token === 'string' && rawPayload.p_referral_token.trim()
        ? rawPayload.p_referral_token.trim()
        : null;
    const cleanHandoff =
      typeof rawPayload.p_supervised_handoff_token === 'string' &&
      rawPayload.p_supervised_handoff_token.trim()
        ? rawPayload.p_supervised_handoff_token.trim()
        : null;

    let recruitmentSource: RecruitmentSource = 'direct';
    let recruitedBy: string | undefined;
    let researcherCode: string | undefined;
    let recruitmentLinkId: string | null = null;
    let consumedHandoff: StoredHandoff | null = null;

    if (cleanReferral) {
      const link = this.recruitmentLinks.find(l => l.token === cleanReferral);
      if (!link || !link.isActive) {
        throw new Error('Invalid or inactive recruitment link token.');
      }
      if (link.expiresAt && new Date(link.expiresAt).getTime() <= nowMs) {
        throw new Error('Recruitment link has expired.');
      }
      if (link.maxUses !== null && link.maxUses !== undefined && link.usesCount >= link.maxUses) {
        throw new Error('Recruitment link maximum usage reached.');
      }
      const member = this.teamMembers.find(m => m.id === link.researcherId && m.isActive);
      if (!member) {
        throw new Error('Recruiting researcher account is inactive.');
      }
      link.usesCount += 1;
      recruitmentSource = 'team';
      recruitedBy = member.id;
      researcherCode = member.researcherCode;
      recruitmentLinkId = link.id;
    } else if (cleanHandoff) {
      const handoff = this.handoffs.find(h => h.handoffToken === cleanHandoff);
      if (!handoff) {
        throw new Error('Invalid supervised handoff token.');
      }
      if (handoff.consumedAtMs !== null) {
        throw new Error('Supervised handoff token has already been used.');
      }
      if (handoff.expiresAtMs <= nowMs) {
        throw new Error('Supervised handoff token has expired.');
      }
      const member = this.teamMembers.find(
        m =>
          m.id === handoff.researcherId &&
          m.isActive &&
          (m.role === 'pi' || m.role === 'researcher')
      );
      if (!member) {
        throw new Error('Supervising researcher account is inactive.');
      }
      consumedHandoff = handoff;
      recruitmentSource = 'direct_supervised';
      recruitedBy = member.id;
      researcherCode = member.researcherCode;
      recruitmentLinkId = null;
    }

    // Enforce CHECK constraint attribution_integrity
    if (recruitmentSource === 'direct') {
      assert.equal(recruitedBy, undefined);
      assert.equal(researcherCode, undefined);
      assert.equal(recruitmentLinkId, null);
    } else if (recruitmentSource === 'direct_supervised') {
      assert.ok(recruitedBy);
      assert.ok(researcherCode);
      assert.equal(recruitmentLinkId, null);
    } else if (recruitmentSource === 'team') {
      assert.ok(recruitedBy);
      assert.ok(researcherCode);
    }

    this.codeCounter += 1;
    const nowIso = new Date(nowMs).toISOString();
    const created: Participant & { authUserId: string } = {
      id: crypto.randomUUID(),
      authUserId: this.currentUser.authUserId,
      code: `DOC-${String(this.codeCounter).padStart(6, '0')}`,
      designation: rawPayload.p_designation as Participant['designation'],
      specialty: rawPayload.p_specialty as Participant['specialty'],
      yearsSinceMbbsBracket:
        rawPayload.p_years_since_mbbs_bracket as Participant['yearsSinceMbbsBracket'],
      institutionType: rawPayload.p_institution_type as Participant['institutionType'],
      formalGenAiTraining: Boolean(rawPayload.p_formal_genai_training),
      consentGiven: true,
      isDemo: false,
      currentStage: 4,
      completionStatus: 'registered',
      completed: false,
      consentedAt: nowIso,
      registeredAt: nowIso,
      lastActivityAt: nowIso,
      createdAt: nowIso,
      recruitmentSource,
      recruitedBy,
      researcherCode,
      recruitmentLinkId
    };

    this.participants.push(created);

    if (consumedHandoff) {
      consumedHandoff.consumedAtMs = nowMs;
      consumedHandoff.consumedByParticipantId = created.id;
    }

    return created;
  }

  updateParticipantProgress(
    participantId: string,
    updates: {
      currentStage?: number;
      completionStatus?: ParticipantCompletionStatus;
      completed?: boolean;
      questionnaireCompletedAt?: string | null;
      cdssCompletedAt?: string | null;
      vignettesCompletedAt?: string | null;
      completedAt?: string | null;
    }
  ): void {
    const p = this.participants.find(item => item.id === participantId);
    assert.ok(p);
    if (updates.currentStage !== undefined) p.currentStage = updates.currentStage;
    if (updates.completionStatus !== undefined) p.completionStatus = updates.completionStatus;
    if (updates.completed !== undefined) p.completed = updates.completed;
    if (updates.questionnaireCompletedAt !== undefined) {
      p.questionnaireCompletedAt = updates.questionnaireCompletedAt;
    }
    if (updates.cdssCompletedAt !== undefined) p.cdssCompletedAt = updates.cdssCompletedAt;
    if (updates.vignettesCompletedAt !== undefined) {
      p.vignettesCompletedAt = updates.vignettesCompletedAt;
    }
    if (updates.completedAt !== undefined) p.completedAt = updates.completedAt;
  }

  getResearcherOperationalParticipants(): ResearcherOperationalParticipant[] {
    if (!this.currentUser || this.currentUser.isAnonymous) {
      throw new Error('Authenticated research team credentials required.');
    }
    const member = this.teamMembers.find(
      m => m.authUserId === this.currentUser!.authUserId && m.isActive
    );
    if (!member) {
      throw new Error('Active research team membership required.');
    }

    return this.participants
      .filter(p => {
        if (member.role === 'pi') return true;
        const link = p.recruitmentLinkId
          ? this.recruitmentLinks.find(l => l.id === p.recruitmentLinkId)
          : undefined;
        return (
          p.recruitedBy === member.id ||
          link?.researcherId === member.id ||
          (Boolean(p.researcherCode) &&
            p.researcherCode!.trim().toUpperCase() === member.researcherCode.trim().toUpperCase())
        );
      })
      .map(p => {
        const link = p.recruitmentLinkId
          ? this.recruitmentLinks.find(l => l.id === p.recruitmentLinkId)
          : undefined;
        return {
          participantId: p.id,
          code: p.code,
          recruitmentSource: p.recruitmentSource || 'direct',
          recruitedBy: p.recruitedBy ?? null,
          researcherCode: p.researcherCode ?? null,
          recruitmentLinkId: p.recruitmentLinkId ?? null,
          recruitmentLinkLabel: link?.label ?? null,
          currentStage: p.currentStage,
          completionStatus: p.completionStatus || 'registered',
          completed: p.completed,
          questionnaireCompletedAt: p.questionnaireCompletedAt ?? null,
          cdssCompletedAt: p.cdssCompletedAt ?? null,
          vignettesCompletedAt: p.vignettesCompletedAt ?? null,
          lastActivityAt: p.lastActivityAt || p.createdAt,
          createdAt: p.createdAt,
          completedAt: p.completedAt ?? null
        };
      });
  }
}

function seedHarness(): {
  db: AttributionDbHarness;
  nasir: ResearchTeamMember;
  otherResearcher: ResearchTeamMember;
  pi: ResearchTeamMember;
  assessor: ResearchTeamMember;
  inactiveResearcher: ResearchTeamMember;
  nasirLink: RecruitmentLink;
} {
  const db = new AttributionDbHarness();
  const nasir: ResearchTeamMember = {
    id: 'tm-nasir-uuid',
    authUserId: 'auth-nasir-uuid',
    fullName: 'Dr. Nasir',
    email: 'nasir@reasoning.com',
    role: 'researcher',
    researcherCode: 'RES-NASIR',
    recruitmentTarget: 25,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const otherResearcher: ResearchTeamMember = {
    id: 'tm-other-uuid',
    authUserId: 'auth-other-uuid',
    fullName: 'Dr. Priya',
    email: 'priya@reasoning.com',
    role: 'researcher',
    researcherCode: 'RES-PRIYA',
    recruitmentTarget: 25,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const pi: ResearchTeamMember = {
    id: 'tm-pi-uuid',
    authUserId: 'auth-pi-uuid',
    fullName: 'Prof. Principal Investigator',
    email: 'pi@reasoning.com',
    role: 'pi',
    researcherCode: 'PI-001',
    recruitmentTarget: 50,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const assessor: ResearchTeamMember = {
    id: 'tm-assessor-uuid',
    authUserId: 'auth-assessor-uuid',
    fullName: 'Dr. Assessor',
    email: 'assessor@reasoning.com',
    role: 'assessor',
    researcherCode: 'ASR-001',
    recruitmentTarget: 0,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const inactiveResearcher: ResearchTeamMember = {
    id: 'tm-inactive-uuid',
    authUserId: 'auth-inactive-uuid',
    fullName: 'Dr. Inactive',
    email: 'inactive@reasoning.com',
    role: 'researcher',
    researcherCode: 'RES-OFF',
    recruitmentTarget: 25,
    isActive: false,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const nasirLink: RecruitmentLink = {
    id: 'link-nasir-1',
    researcherId: nasir.id,
    token: 'nasir-ward-a-token',
    label: 'Ward A Link',
    isActive: true,
    maxUses: null,
    usesCount: 0,
    expiresAt: null,
    createdAt: '2026-01-02T00:00:00.000Z'
  };

  db.teamMembers.push(nasir, otherResearcher, pi, assessor, inactiveResearcher);
  db.recruitmentLinks.push(nasirLink);
  return { db, nasir, otherResearcher, pi, assessor, inactiveResearcher, nasirLink };
}

test('buildEnrollParticipantRpcPayload omits client researcher IDs and enforces token precedence', () => {
  const linkPayload = buildEnrollParticipantRpcPayload({
    designation: 'Junior Resident',
    specialty: 'General Medicine',
    yearsSinceMbbsBracket: '1–5 years',
    institutionType: 'Teaching hospital',
    formalGenAiTraining: true,
    consentGiven: true,
    referralToken: '  link-abc  ',
    supervisedHandoffToken: 'handoff-xyz'
  });

  assert.equal(linkPayload.p_referral_token, 'link-abc');
  assert.equal(linkPayload.p_supervised_handoff_token, null);
  assert.equal('recruited_by' in linkPayload, false);
  assert.equal('researcher_id' in linkPayload, false);
  assert.equal('recruitment_source' in linkPayload, false);

  const supervisedPayload = buildEnrollParticipantRpcPayload({
    designation: 'Consultant',
    specialty: 'Emergency Medicine',
    yearsSinceMbbsBracket: '6–10 years',
    institutionType: 'Government hospital',
    formalGenAiTraining: false,
    consentGiven: true,
    referralToken: null,
    supervisedHandoffToken: '  handoff-xyz  '
  });

  assert.equal(supervisedPayload.p_referral_token, null);
  assert.equal(supervisedPayload.p_supervised_handoff_token, 'handoff-xyz');

  const directPayload = buildEnrollParticipantRpcPayload({
    designation: 'Senior Resident',
    specialty: 'Pediatrics',
    yearsSinceMbbsBracket: '1–5 years',
    institutionType: 'Private hospital',
    formalGenAiTraining: false,
    consentGiven: true
  });

  assert.equal(directPayload.p_referral_token, null);
  assert.equal(directPayload.p_supervised_handoff_token, null);
});

test('formatRecruitmentAttributionLabel clearly distinguishes direct supervised vs link vs direct', () => {
  assert.equal(
    formatRecruitmentAttributionLabel('team', 'Ward A Cohort'),
    'Ward A Cohort'
  );
  assert.equal(
    formatRecruitmentAttributionLabel('direct_supervised', null),
    'Direct Supervised Enrollment'
  );
  assert.equal(formatRecruitmentAttributionLabel('team', null), 'Team Referral Link');
  assert.equal(formatRecruitmentAttributionLabel('direct', null), 'Direct Enrollment');
});

test('both recruitment-link and direct supervised enrollment (10 consecutive participants) attribute accurately and survive sign-out & resumption', () => {
  const { db, nasir, otherResearcher, nasirLink } = seedHarness();

  // 1. Seed 1 unattributed direct participant and 1 participant for another researcher (must not leak into Nasir's count)
  db.signOutAndStartAnonymousSession();
  db.enrollParticipant(
    buildEnrollParticipantRpcPayload({
      designation: 'Consultant',
      specialty: 'General Medicine',
      yearsSinceMbbsBracket: 'More than 10 years',
      institutionType: 'Government hospital',
      formalGenAiTraining: false,
      consentGiven: true
    }) as unknown as Record<string, unknown>
  );

  db.signInAsTeamMember(otherResearcher.authUserId);
  const otherHandoff = db.createSupervisedHandoff();
  db.signOutAndStartAnonymousSession();
  db.enrollParticipant(
    buildEnrollParticipantRpcPayload({
      designation: 'Junior Resident',
      specialty: 'General Surgery',
      yearsSinceMbbsBracket: 'Less than 1 year',
      institutionType: 'Teaching hospital',
      formalGenAiTraining: true,
      consentGiven: true,
      supervisedHandoffToken: otherHandoff.handoffToken
    }) as unknown as Record<string, unknown>
  );

  // 2. Enroll 2 participants for Nasir via Recruitment Link
  for (let i = 0; i < 2; i += 1) {
    db.signOutAndStartAnonymousSession();
    const p = db.enrollParticipant(
      buildEnrollParticipantRpcPayload({
        designation: 'Senior Resident',
        specialty: 'General Medicine',
        yearsSinceMbbsBracket: '1–5 years',
        institutionType: 'Teaching hospital',
        formalGenAiTraining: true,
        consentGiven: true,
        referralToken: nasirLink.token
      }) as unknown as Record<string, unknown>
    );
    assert.equal(p.recruitmentSource, 'team');
    assert.equal(p.recruitedBy, nasir.id);
    assert.equal(p.researcherCode, nasir.researcherCode);
    assert.equal(p.recruitmentLinkId, nasirLink.id);
  }
  assert.equal(nasirLink.usesCount, 2);

  // 3. Enroll 10 participants for Nasir via Direct Supervised Enrollment (no link)
  //    Researcher creates handoff while authenticated, signs out into anonymous session,
  //    and participant enrolls, resumes, and transitions across statuses.
  const directSupervisedIds: Array<{ id: string; anonUid: string }> = [];
  for (let i = 0; i < 10; i += 1) {
    db.signInAsTeamMember(nasir.authUserId);
    const handoff = db.createSupervisedHandoff();
    assert.equal(handoff.researcherCode, nasir.researcherCode);

    // Researcher signs out; anonymous participant session begins
    const anonUid = db.signOutAndStartAnonymousSession();

    const p = db.enrollParticipant(
      buildEnrollParticipantRpcPayload({
        designation: 'Junior Resident',
        specialty: 'General Medicine',
        yearsSinceMbbsBracket: '1–5 years',
        institutionType: 'Teaching hospital',
        formalGenAiTraining: i % 2 === 0,
        consentGiven: true,
        supervisedHandoffToken: handoff.handoffToken
      }) as unknown as Record<string, unknown>
    );

    assert.equal(p.recruitmentSource, 'direct_supervised');
    assert.equal(p.recruitedBy, nasir.id);
    assert.equal(p.researcherCode, nasir.researcherCode);
    assert.equal(p.recruitmentLinkId, null);
    directSupervisedIds.push({ id: p.id, anonUid });
  }

  // Simulate resumption & completion across the 10 direct-supervised participants:
  // 4 completed, 3 in_progress, 2 not_started, 1 withdrawn (after starting questionnaire)
  for (let i = 0; i < 4; i += 1) {
    db.resumeAnonymousSession(directSupervisedIds[i].anonUid);
    // Idempotent re-call upon reload/resume preserves attribution
    const resumed = db.enrollParticipant(
      buildEnrollParticipantRpcPayload({
        designation: 'Junior Resident',
        specialty: 'General Medicine',
        yearsSinceMbbsBracket: '1–5 years',
        institutionType: 'Teaching hospital',
        formalGenAiTraining: true,
        consentGiven: true
      }) as unknown as Record<string, unknown>
    );
    assert.equal(resumed.id, directSupervisedIds[i].id);
    assert.equal(resumed.recruitedBy, nasir.id);
    db.updateParticipantProgress(resumed.id, {
      currentStage: 7,
      completionStatus: 'completed',
      completed: true,
      questionnaireCompletedAt: '2026-02-01T10:00:00.000Z',
      cdssCompletedAt: '2026-02-01T10:15:00.000Z',
      vignettesCompletedAt: '2026-02-01T10:30:00.000Z',
      completedAt: '2026-02-01T10:30:00.000Z'
    });
  }
  for (let i = 4; i < 7; i += 1) {
    db.updateParticipantProgress(directSupervisedIds[i].id, {
      currentStage: 5,
      completionStatus: 'in_progress',
      questionnaireCompletedAt: '2026-02-01T11:00:00.000Z'
    });
  }
  // indices 7, 8 remain registered / not_started
  db.updateParticipantProgress(directSupervisedIds[9].id, {
    currentStage: 5,
    completionStatus: 'abandoned',
    questionnaireCompletedAt: '2026-02-01T12:00:00.000Z'
  });

  // 4. Verify Nasir's Researcher Dashboard RPC + workflow stats include all 12 (10 direct_supervised + 2 team)
  db.signInAsTeamMember(nasir.authUserId);
  const nasirRows = db.getResearcherOperationalParticipants();
  assert.equal(nasirRows.length, 12);

  const directSupervisedRows = nasirRows.filter(
    r => r.recruitmentSource === 'direct_supervised'
  );
  assert.equal(directSupervisedRows.length, 10);
  assert.ok(
    directSupervisedRows.every(
      r =>
        r.recruitedBy === nasir.id &&
        r.researcherCode === nasir.researcherCode &&
        r.recruitmentLinkId === null
    )
  );

  const directSupervisedStats = computeParticipantWorkflowStats(directSupervisedRows);
  assert.deepEqual(directSupervisedStats, {
    totalRecruited: 10,
    started: 8, // 4 completed + 3 in_progress + 1 withdrawn after starting
    inProgress: 3,
    completed: 4,
    notStarted: 2,
    withdrawn: 1
  });

  assert.equal(getParticipantWorkflowCategory(directSupervisedRows[0]), 'completed');
  assert.equal(getParticipantWorkflowCategory(directSupervisedRows[4]), 'in_progress');
  assert.equal(getParticipantWorkflowCategory(directSupervisedRows[7]), 'not_started');
  assert.equal(getParticipantWorkflowCategory(directSupervisedRows[9]), 'withdrawn');

  // Verify CSV export rows reflect direct_supervised metadata accurately
  const nasirParticipants = db.participants.filter(p => p.recruitedBy === nasir.id);
  const csvRows = buildParticipantsCsvRows(nasirParticipants);
  const csvDirectSupervised = csvRows.filter(
    r => r.recruitment_source === 'direct_supervised'
  );
  assert.equal(csvDirectSupervised.length, 10);
  assert.ok(
    csvDirectSupervised.every(
      r =>
        r.recruited_by_id === nasir.id &&
        r.researcher_code === nasir.researcherCode &&
        r.recruitment_link_id === ''
    )
  );
});

test('security boundaries reject unauthenticated, anonymous, non-recruiter, expired, and replayed handoffs', () => {
  const { db, nasir, assessor, inactiveResearcher } = seedHarness();

  // Unauthenticated caller
  assert.throws(
    () => db.createSupervisedHandoff(),
    /Authenticated research team credentials required/
  );

  // Anonymous participant caller
  db.signOutAndStartAnonymousSession();
  assert.throws(
    () => db.createSupervisedHandoff(),
    /Authenticated research team credentials required/
  );

  // Assessor caller
  db.signInAsTeamMember(assessor.authUserId);
  assert.throws(
    () => db.createSupervisedHandoff(),
    /Active Principal Investigator or Researcher membership required/
  );

  // Inactive researcher caller
  db.signInAsTeamMember(inactiveResearcher.authUserId);
  assert.throws(
    () => db.createSupervisedHandoff(),
    /Active Principal Investigator or Researcher membership required/
  );

  // Replay protection on single-use handoff token
  const t0 = Date.UTC(2026, 1, 1, 10, 0, 0);
  db.signInAsTeamMember(nasir.authUserId);
  const handoff = db.createSupervisedHandoff(t0);

  db.signOutAndStartAnonymousSession();
  db.enrollParticipant(
    buildEnrollParticipantRpcPayload({
      designation: 'Junior Resident',
      specialty: 'General Medicine',
      yearsSinceMbbsBracket: '1–5 years',
      institutionType: 'Teaching hospital',
      formalGenAiTraining: false,
      consentGiven: true,
      supervisedHandoffToken: handoff.handoffToken
    }) as unknown as Record<string, unknown>,
    t0 + 1000
  );

  // Different anonymous participant attempting to replay the same handoff token must fail
  db.signOutAndStartAnonymousSession();
  assert.throws(
    () =>
      db.enrollParticipant(
        buildEnrollParticipantRpcPayload({
          designation: 'Junior Resident',
          specialty: 'General Medicine',
          yearsSinceMbbsBracket: '1–5 years',
          institutionType: 'Teaching hospital',
          formalGenAiTraining: false,
          consentGiven: true,
          supervisedHandoffToken: handoff.handoffToken
        }) as unknown as Record<string, unknown>,
        t0 + 2000
      ),
    /already been used/
  );

  // Expired handoff token must fail
  db.signInAsTeamMember(nasir.authUserId);
  const expiringHandoff = db.createSupervisedHandoff(t0);
  db.signOutAndStartAnonymousSession();
  assert.throws(
    () =>
      db.enrollParticipant(
        buildEnrollParticipantRpcPayload({
          designation: 'Junior Resident',
          specialty: 'General Medicine',
          yearsSinceMbbsBracket: '1–5 years',
          institutionType: 'Teaching hospital',
          formalGenAiTraining: false,
          consentGiven: true,
          supervisedHandoffToken: expiringHandoff.handoffToken
        }) as unknown as Record<string, unknown>,
        t0 + 12 * 60 * 60 * 1000 + 1
      ),
    /expired/
  );
});

test('SQL migration files define direct_supervised constraints, server-only handoff table, RPCs, and make no retrospective edits to existing participants', () => {
  const root = process.cwd();
  const incrementalSql = fs.readFileSync(
    path.join(root, 'direct_supervised_attribution_migration.sql'),
    'utf8'
  );
  const masterSql = fs.readFileSync(
    path.join(root, 'clinical_ai_reasoning_lab_migration.sql'),
    'utf8'
  );

  for (const [name, sql] of [
    ['direct_supervised_attribution_migration.sql', incrementalSql],
    ['clinical_ai_reasoning_lab_migration.sql', masterSql]
  ] as const) {
    assert.match(sql, /'direct_supervised'/, `${name} must include 'direct_supervised'`);
    assert.match(
      sql,
      /CREATE TABLE IF NOT EXISTS public\.supervised_handoffs/i,
      `${name} must define public.supervised_handoffs`
    );
    assert.match(
      sql,
      /ALTER TABLE public\.supervised_handoffs ENABLE ROW LEVEL SECURITY/i,
      `${name} must enable RLS on supervised_handoffs`
    );
    assert.ok(
      /REVOKE ALL ON TABLE public\.supervised_handoffs FROM PUBLIC, anon, authenticated/i.test(sql) ||
        (/REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated/i.test(sql) &&
          !/GRANT\s+\w+\s+ON\s+(?:TABLE\s+)?public\.supervised_handoffs/i.test(sql)),
      `${name} must lock down supervised_handoffs table access`
    );
    assert.match(
      sql,
      /CREATE OR REPLACE FUNCTION public\.create_supervised_handoff\(\)/i,
      `${name} must define create_supervised_handoff()`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.create_supervised_handoff\(\) TO authenticated/i,
      `${name} must grant create_supervised_handoff to authenticated`
    );
    assert.match(
      sql,
      /replace\(gen_random_uuid\(\)::text \|\| gen_random_uuid\(\)::text, '-', ''\)/i,
      `${name} must generate handoff tokens via pg_catalog gen_random_uuid() for search_path safety`
    );
    assert.match(
      sql,
      /p_supervised_handoff_token TEXT DEFAULT NULL/i,
      `${name} must add p_supervised_handoff_token to enroll_participant`
    );
    assert.match(
      sql,
      /consumed_at = NOW\(\)/i,
      `${name} must mark supervised handoff consumed atomically`
    );
    // Strict constraint: never retrospectively assign or delete historical participant records
    assert.equal(
      /SET\s+(?:recruited_by|researcher_code|recruitment_source)\s*=/i.test(sql),
      false,
      `${name} must not backfill or mutate attribution columns on existing participants`
    );
    assert.equal(
      /DELETE\s+FROM\s+public\.participants/i.test(sql),
      false,
      `${name} must not DELETE existing participants`
    );
  }

  assert.equal(
    /UPDATE\s+public\.participants/i.test(incrementalSql),
    false,
    'direct_supervised_attribution_migration.sql must not UPDATE existing participants'
  );
});
