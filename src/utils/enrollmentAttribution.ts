import type {
  ParticipantDesignation,
  ClinicalSpecialty,
  YearsSinceMbbsBracket,
  InstitutionType,
  RecruitmentSource
} from '../types';

export interface EnrollParticipantPayloadInput {
  designation: ParticipantDesignation;
  designationOther?: string;
  specialty: ClinicalSpecialty;
  specialtyOther?: string;
  yearsSinceMbbsBracket: YearsSinceMbbsBracket;
  institutionType: InstitutionType;
  institutionOther?: string;
  formalGenAiTraining: boolean;
  consentGiven: boolean;
  referralToken?: string | null;
  supervisedHandoffToken?: string | null;
}

export interface EnrollParticipantRpcPayload {
  p_designation: ParticipantDesignation;
  p_designation_other: string | null;
  p_specialty: ClinicalSpecialty;
  p_specialty_other: string | null;
  p_years_since_mbbs_bracket: YearsSinceMbbsBracket;
  p_institution_type: InstitutionType;
  p_institution_other: string | null;
  p_formal_genai_training: boolean;
  p_consent_given: boolean;
  p_referral_token: string | null;
  p_supervised_handoff_token: string | null;
}

/**
 * Builds the exact server RPC payload for enroll_participant.
 * Intentionally omits any client-supplied researcher ID or recruitment_source;
 * attribution is resolved exclusively server-side from either p_referral_token
 * or the single-use CSPRNG p_supervised_handoff_token.
 */
export function buildEnrollParticipantRpcPayload(
  input: EnrollParticipantPayloadInput
): EnrollParticipantRpcPayload {
  const cleanReferralToken = input.referralToken?.trim() || null;
  const cleanHandoffToken = cleanReferralToken
    ? null
    : input.supervisedHandoffToken?.trim() || null;

  return {
    p_designation: input.designation,
    p_designation_other: input.designationOther ?? null,
    p_specialty: input.specialty,
    p_specialty_other: input.specialtyOther ?? null,
    p_years_since_mbbs_bracket: input.yearsSinceMbbsBracket,
    p_institution_type: input.institutionType,
    p_institution_other: input.institutionOther ?? null,
    p_formal_genai_training: input.formalGenAiTraining,
    p_consent_given: input.consentGiven,
    p_referral_token: cleanReferralToken,
    p_supervised_handoff_token: cleanHandoffToken
  };
}

export function formatRecruitmentAttributionLabel(
  recruitmentSource?: RecruitmentSource | null,
  linkLabel?: string | null
): string {
  if (linkLabel && linkLabel.trim()) return linkLabel.trim();
  if (recruitmentSource === 'direct_supervised') return 'Direct Supervised Enrollment';
  if (recruitmentSource === 'team') return 'Team Referral Link';
  return 'Direct Enrollment';
}
