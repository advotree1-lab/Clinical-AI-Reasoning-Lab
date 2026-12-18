import React, { useState, useEffect, useRef, useMemo } from 'react';
import { BookOpen, Check, LogOut } from 'lucide-react';
import {
  Participant,
  QuestionnaireResponse,
  AiInteractionRecord,
  VignetteAnswerRecord,
  ParticipantClinicalCase,
  ResearchProtocolSettings,
  CdssFollowupEvent,
  RecruitmentTokenValidation,
  ResearchEventType
} from '../../types';
import { researchStore } from '../../services/researchStore';
import { buildDisplayedCdssOptions } from '../../utils/cdssOptions';
import { buildDisplayedVignetteOptions } from '../../utils/vignetteOptions';
import { isWithdrawnParticipant } from '../../utils/recruitmentStats';
import {
  isParticipantCompletedForWithdrawal,
  shouldInvokeSelfWithdrawRpc
} from '../../utils/selfWithdrawal';
import { Stage1Welcome } from './Stage1Welcome';
import { Stage2Eligibility, EligibilityDraft } from './Stage2Eligibility';
import { Stage2Consent, ConsentDraft } from './Stage2Consent';
import {
  Stage4Questionnaire,
  RegistrationProfileDraft,
  PartialRegistrationProfileDraft,
  QuestionnaireFormDraft
} from './Stage4Questionnaire';
import { Stage6AiSimulation, Stage6DraftState } from './Stage6AiSimulation';
import { Stage7PostAiAssessment, Stage7DraftState } from './Stage7PostAiAssessment';
import { Stage8Debriefing, Stage8CompletionChecklistItem } from './Stage8Debriefing';
import { PrototypeDemoBar } from './PrototypeDemoBar';

interface ParticipantFlowProps {
  isDemoMode: boolean;
  onToggleDemoMode?: (isDemo: boolean) => void;
  settings: ResearchProtocolSettings;
  cases: ParticipantClinicalCase[];
  casesLoading?: boolean;
  casesError?: string | null;
  openDebriefingInitially?: boolean;
  initialReferralToken?: string | null;
  initialSupervisedHandoffToken?: string | null;
  initialReferralValidation?: RecruitmentTokenValidation | null;
  onCompleteReturnToLogin?: () => void;
  onSelfWithdrawComplete?: () => void;
}

const REFERRAL_SESSION_STORAGE_KEY = 'carl_referral_token_v1';
const SUPERVISED_HANDOFF_STORAGE_KEY = 'carl_supervised_handoff_v1';
const SUPERVISED_SESSION_STORAGE_KEY = 'carl_supervised_session_v1';

/**
 * Maps database participants.current_stage (4..7) into the 8-step Participant UI flow:
 * DB 4 (enrolled / survey pending) -> UI 5 (Questionnaire)
 * DB 5 (survey done) -> UI 6 (5 CDSS cases)
 * DB 6 (cdss done) -> UI 7 (6 Unaided Clinical Vignettes)
 * DB 7 / completed -> UI 8 (Debriefing)
 */
function dbStageToUiStep(dbStage: number | undefined, completed: boolean): number {
  if (completed || (dbStage !== undefined && dbStage >= 7)) return 8;
  if (dbStage === 6) return 7;
  if (dbStage === 5) return 6;
  return 5;
}

export const ParticipantFlow: React.FC<ParticipantFlowProps> = ({
  isDemoMode,
  onToggleDemoMode,
  settings,
  cases,
  casesLoading = false,
  casesError = null,
  openDebriefingInitially = false,
  initialReferralToken = undefined,
  initialSupervisedHandoffToken = undefined,
  initialReferralValidation = null,
  onCompleteReturnToLogin,
  onSelfWithdrawComplete
}) => {
  const [stage, setStage] = useState<number>(() => (openDebriefingInitially ? 8 : 1));
  const [lastStudyStage, setLastStudyStage] = useState<number>(1);
  const preferDebriefingOnRestoreRef = useRef<boolean>(openDebriefingInitially);
  const [eligibilityConfirmed, setEligibilityConfirmed] = useState<boolean>(false);
  const [consentConfirmed, setConsentConfirmed] = useState<boolean>(false);
  const [registrationConfirmed, setRegistrationConfirmed] = useState<boolean>(false);
  const [registrationDraft, setRegistrationDraft] = useState<RegistrationProfileDraft | null>(null);
  const [eligibilityDraft, setEligibilityDraft] = useState<EligibilityDraft>({
    isMedicalDoctor: false,
    isClinicallyActive: false,
    willAvoidExternalAi: false,
    firstTimeParticipant: false
  });
  const [consentDraft, setConsentDraft] = useState<ConsentDraft>({
    agreedTerms: false,
    agreedAnonymous: false,
    agreedSimulated: false
  });
  const [partialRegistrationDraft, setPartialRegistrationDraft] =
    useState<PartialRegistrationProfileDraft | null>(null);
  const [questionnaireDraft, setQuestionnaireDraft] = useState<QuestionnaireFormDraft | null>(null);
  const [stage6Draft, setStage6Draft] = useState<Stage6DraftState | null>(null);
  const [stage7Draft, setStage7Draft] = useState<Stage7DraftState | null>(null);

  const [currentParticipant, setCurrentParticipant] = useState<Participant | null>(null);
  const [restoredQuestionnaire, setRestoredQuestionnaire] = useState<QuestionnaireResponse | null>(null);
  const [restoredAiInteractions, setRestoredAiInteractions] = useState<AiInteractionRecord[]>([]);
  const [restoredFollowupEvents, setRestoredFollowupEvents] = useState<CdssFollowupEvent[]>([]);
  const [restoredVignetteAnswers, setRestoredVignetteAnswers] = useState<VignetteAnswerRecord[]>([]);

  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(false);
  const [isSubmittingStage, setIsSubmittingStage] = useState<boolean>(false);
  const [stageError, setStageError] = useState<string | null>(null);

  const [showSelfWithdrawConfirm, setShowSelfWithdrawConfirm] = useState<boolean>(false);
  const [isSelfWithdrawing, setIsSelfWithdrawing] = useState<boolean>(false);
  const [selfWithdrawError, setSelfWithdrawError] = useState<string | null>(null);
  const [selfWithdrawSignOutError, setSelfWithdrawSignOutError] = useState<string | null>(null);
  const [isRetryingSignOut, setIsRetryingSignOut] = useState<boolean>(false);
  const [hasSelfWithdrawn, setHasSelfWithdrawn] = useState<boolean>(false);
  const selfWithdrawLockRef = useRef<boolean>(false);

  const [referralToken, setReferralToken] = useState<string | null>(() => {
    if (initialReferralToken !== undefined) return initialReferralToken;
    try {
      return sessionStorage.getItem(REFERRAL_SESSION_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [supervisedHandoffToken, setSupervisedHandoffToken] = useState<string | null>(() => {
    if (initialSupervisedHandoffToken !== undefined) return initialSupervisedHandoffToken;
    try {
      return sessionStorage.getItem(SUPERVISED_HANDOFF_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [referralValidation, setReferralValidation] = useState<RecruitmentTokenValidation | null>(
    initialReferralValidation
  );

  useEffect(() => {
    if (initialReferralToken !== undefined) {
      setReferralToken(initialReferralToken);
    }
  }, [initialReferralToken]);

  useEffect(() => {
    if (initialSupervisedHandoffToken !== undefined) {
      setSupervisedHandoffToken(initialSupervisedHandoffToken);
    }
  }, [initialSupervisedHandoffToken]);

  useEffect(() => {
    if (initialReferralValidation !== undefined && initialReferralValidation !== null) {
      setReferralValidation(initialReferralValidation);
    }
  }, [initialReferralValidation]);

  useEffect(() => {
    if (openDebriefingInitially) {
      preferDebriefingOnRestoreRef.current = true;
      setStage(8);
    }
  }, [openDebriefingInitially]);

  useEffect(() => {
    if (stage >= 1 && stage <= 7) {
      setLastStudyStage(stage);
    }
  }, [stage]);

  const simCases = cases.filter(c => c.stage === 'ai_simulation');
  const postAiCases = cases.filter(c => c.stage === 'post_ai');

  useEffect(() => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) {
      setIsRestoringSession(false);
      return;
    }

    let active = true;
    setStageError(null);

    if (isDemoMode) {
      setIsRestoringSession(false);
      setEligibilityConfirmed(false);
      setConsentConfirmed(false);
      setRegistrationConfirmed(false);
      setRegistrationDraft(null);
      setEligibilityDraft({
        isMedicalDoctor: false,
        isClinicallyActive: false,
        willAvoidExternalAi: false,
        firstTimeParticipant: false
      });
      setConsentDraft({
        agreedTerms: false,
        agreedAnonymous: false,
        agreedSimulated: false
      });
      setPartialRegistrationDraft(null);
      setQuestionnaireDraft(null);
      setStage6Draft(null);
      setStage7Draft(null);
      setCurrentParticipant(null);
      setRestoredQuestionnaire(null);
      setRestoredAiInteractions([]);
      setRestoredFollowupEvents([]);
      setRestoredVignetteAnswers([]);
      setLastStudyStage(1);
      setStage(preferDebriefingOnRestoreRef.current ? 8 : 1);
      return;
    }

    if (!researchStore.isLiveSupabaseAvailable()) {
      setIsRestoringSession(false);
      return;
    }

    setIsRestoringSession(true);

    (async () => {
      try {
        const snapshot = await researchStore.restoreLiveSession();
        if (!active || selfWithdrawLockRef.current) return;

        if (snapshot) {
          const p = snapshot.participant;
          setEligibilityConfirmed(true);
          setConsentConfirmed(true);
          setRegistrationConfirmed(true);
          setEligibilityDraft({
            isMedicalDoctor: true,
            isClinicallyActive: true,
            willAvoidExternalAi: true,
            firstTimeParticipant: true
          });
          setConsentDraft({
            agreedTerms: true,
            agreedAnonymous: true,
            agreedSimulated: true
          });
          setRegistrationDraft({
            designation: p.designation,
            designationOther: p.designationOther || '',
            specialty: p.specialty,
            specialtyOther: p.specialtyOther || '',
            yearsSinceMbbsBracket: p.yearsSinceMbbsBracket,
            hospitalType: p.institutionType,
            hospitalTypeOther: p.institutionOther || '',
            formalGenAiTraining: p.formalGenAiTraining
          });
          setCurrentParticipant(p);
          setRestoredQuestionnaire(snapshot.questionnaire);
          setRestoredAiInteractions(snapshot.aiInteractions);
          setRestoredFollowupEvents(snapshot.followupEvents);
          setRestoredVignetteAnswers(snapshot.vignetteAnswers);
          const resumedStage = dbStageToUiStep(p.currentStage, p.completed);
          if (resumedStage >= 1 && resumedStage <= 7) {
            setLastStudyStage(resumedStage);
          }
          setStage(preferDebriefingOnRestoreRef.current ? 8 : resumedStage);
        } else {
          if (referralToken) {
            try {
              const validation = await researchStore.validateReferralToken(referralToken);
              if (active && !selfWithdrawLockRef.current) setReferralValidation(validation);
            } catch {
              if (active && !selfWithdrawLockRef.current) {
                setReferralValidation({
                  isValid: false,
                  researcherCode: null,
                  linkLabel: null,
                  status: 'not_found'
                });
              }
            }
          }
          if (!active || selfWithdrawLockRef.current) return;
          setEligibilityConfirmed(false);
          setConsentConfirmed(false);
          setRegistrationConfirmed(false);
          setRegistrationDraft(null);
          setCurrentParticipant(null);
          setRestoredQuestionnaire(null);
          setRestoredAiInteractions([]);
          setRestoredFollowupEvents([]);
          setRestoredVignetteAnswers([]);
          setStage(preferDebriefingOnRestoreRef.current ? 8 : 1);
        }
      } catch (err) {
        if (active) {
          setStageError(
            err instanceof Error ? err.message : 'Failed to initialize live research session.'
          );
        }
      } finally {
        if (active) setIsRestoringSession(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [isDemoMode, referralToken, hasSelfWithdrawn]);

  const logEventSafely = (
    eventType: ResearchEventType,
    caseId?: string,
    payload?: Record<string, unknown>
  ) => {
    if (
      isDemoMode ||
      selfWithdrawLockRef.current ||
      hasSelfWithdrawn ||
      !currentParticipant ||
      isWithdrawnParticipant(currentParticipant) ||
      !researchStore.isLiveSupabaseAvailable()
    ) {
      return;
    }
    // DB telemetry constraint requires stage BETWEEN 1 AND 7
    const dbStage = stage >= 8 ? 7 : stage >= 6 ? stage - 1 : Math.max(1, Math.min(4, stage));
    void researchStore
      .logLiveEvent({
        participantId: currentParticipant.id,
        eventType,
        stage: dbStage,
        caseId,
        payload,
        clientTimestamp: new Date().toISOString()
      })
      .catch(() => undefined);
  };

  // --- STEP COMPLETION & PREREQUISITE ACCESS LOGIC (8 STEPS) ---
  const isStep1Done = stage > 1 || eligibilityConfirmed || Boolean(currentParticipant);
  const isStep2Done = eligibilityConfirmed || Boolean(currentParticipant);
  const isStep3Done = consentConfirmed || Boolean(currentParticipant);
  const isStep4Done =
    registrationConfirmed || Boolean(restoredQuestionnaire) || Boolean(currentParticipant);
  const isStep5Done = Boolean(
    restoredQuestionnaire ||
      currentParticipant?.questionnaireCompletedAt ||
      (currentParticipant?.currentStage ?? 0) >= 5 ||
      currentParticipant?.completed
  );
  const isStep6Done = Boolean(
    currentParticipant &&
      ((simCases.length > 0 && restoredAiInteractions.length >= simCases.length) ||
        currentParticipant.cdssCompletedAt ||
        currentParticipant.currentStage >= 6 ||
        currentParticipant.completed)
  );
  const isStep7Done = Boolean(
    isStep5Done &&
      isStep6Done &&
      currentParticipant &&
      ((postAiCases.length > 0 && restoredVignetteAnswers.length >= postAiCases.length) ||
        currentParticipant.vignettesCompletedAt ||
        currentParticipant.completed)
  );
  const isStep8Done = Boolean(isStep7Done && currentParticipant?.completed);

  const stepCompletedMap: Record<number, boolean> = {
    1: isStep1Done,
    2: isStep2Done,
    3: isStep3Done,
    4: isStep4Done,
    5: isStep5Done,
    6: isStep6Done,
    7: isStep7Done,
    8: isStep8Done
  };

  // Free navigation: all 8 stages are accessible from the beginning while completion status
  // and submission validation remain strictly truthful.
  const canAccessStep = (targetStep: number): boolean => targetStep >= 1 && targetStep <= 8;

  const maxAccessibleStage = 8;

  const isStudyFormallyComplete = Boolean(currentParticipant && isStep7Done);

  const ensureDemoParticipant = (draftOverride?: RegistrationProfileDraft | null): Participant => {
    const activeDraft = draftOverride ?? registrationDraft;
    if (currentParticipant && currentParticipant.isDemo) {
      if (activeDraft) {
        const synced: Participant = {
          ...currentParticipant,
          designation: activeDraft.designation,
          designationOther: activeDraft.designationOther || undefined,
          specialty: activeDraft.specialty,
          specialtyOther: activeDraft.specialtyOther || undefined,
          yearsSinceMbbsBracket: activeDraft.yearsSinceMbbsBracket,
          institutionType: activeDraft.hospitalType,
          institutionOther: activeDraft.hospitalTypeOther || undefined,
          formalGenAiTraining: activeDraft.formalGenAiTraining
        };
        setCurrentParticipant(synced);
        researchStore.saveParticipant(synced);
        return synced;
      }
      return currentParticipant;
    }

    const nowIso = new Date().toISOString();
    const p: Participant = {
      id: `part-demo-${Date.now()}`,
      code: `DOC-${Math.floor(2000 + Math.random() * 8000)}`,
      designation: activeDraft?.designation || 'Junior Resident',
      designationOther: activeDraft?.designationOther || undefined,
      specialty: activeDraft?.specialty || 'General Medicine',
      specialtyOther: activeDraft?.specialtyOther || undefined,
      yearsSinceMbbsBracket: activeDraft?.yearsSinceMbbsBracket || '1–5 years',
      institutionType: activeDraft?.hospitalType || 'Teaching hospital',
      institutionOther: activeDraft?.hospitalTypeOther || undefined,
      formalGenAiTraining: activeDraft?.formalGenAiTraining ?? false,
      consentGiven: true,
      isDemo: true,
      recruitmentSource: 'direct',
      recruitedBy: null,
      researcherCode: null,
      createdAt: nowIso,
      completed: false,
      currentStage: 4
    };
    setCurrentParticipant(p);
    researchStore.saveParticipant(p);
    return p;
  };

  const buildSampleQuestionnaire = (p: Participant): QuestionnaireResponse => ({
    id: `q-quick-${p.id}`,
    participantId: p.id,
    isDemo: true,
    designation: p.designation,
    designationOther: p.designationOther,
    specialty: p.specialty,
    specialtyOther: p.specialtyOther,
    yearsSinceMbbsBracket: p.yearsSinceMbbsBracket,
    hospitalType: p.institutionType,
    hospitalTypeOther: p.institutionOther,
    formalGenAiTraining: p.formalGenAiTraining,
    usedGenAiLast3Months: true,
    firstUseDuration: '6–12 months',
    usageFrequency: 'Daily',
    dailyTimeSpent: '10–30 minutes',
    toolsUsed: ['ChatGPT', 'Google Gemini'],
    accessMethod: 'Free public version',
    enteredPatientInfo: 'Never',
    taskFrequency: {
      differentialDiagnoses: 'Often',
      interpretingInvestigations: 'Sometimes',
      choosingInvestigations: 'Sometimes',
      identifyingManagement: 'Often',
      drugDosesAndInteractions: 'Often',
      summarisingLiterature: 'Very often',
      clinicalDocumentation: 'Sometimes',
      patientCommunication: 'Rarely'
    },
    reasoningConsultationStage: 'After my initial assessment, to cross-check my thinking',
    last10CasesConsultedCount: 4,
    verificationFrequency: 'Often',
    institutionalPolicy: 'No',
    createdAt: new Date().toISOString()
  });

  const handleQuickFillCurrentStep = () => {
    if (!isDemoMode) return;
    if (stage === 1) {
      handleBegin();
    } else if (stage === 2) {
      handleConfirmEligible();
    } else if (stage === 3) {
      handleConsent();
    } else if (stage === 4) {
      const sampleDraft: RegistrationProfileDraft = {
        designation: 'Junior Resident',
        designationOther: '',
        specialty: 'General Medicine',
        specialtyOther: '',
        yearsSinceMbbsBracket: '1–5 years',
        hospitalType: 'Teaching hospital',
        hospitalTypeOther: '',
        formalGenAiTraining: false
      };
      handleConfirmRegistration(sampleDraft);
    } else if (stage === 5) {
      const p = ensureDemoParticipant();
      void handleQuestionnaireSubmit(buildSampleQuestionnaire(p), p);
    } else if (stage === 6) {
      if (restoredAiInteractions.length >= simCases.length && simCases.length > 0) {
        void handleAiSimulationComplete(restoredAiInteractions);
        return;
      }
      const p = ensureDemoParticipant();
      const nowIso = new Date().toISOString();
      const simRecords: AiInteractionRecord[] = simCases.map(c => {
        const existing = restoredAiInteractions.find(r => r.caseId === c.id);
        if (existing) return existing;
        const displayedOrder = buildDisplayedCdssOptions(p.id, c.id, c.mcqOptions);
        const chosenOpt = displayedOrder[0];
        return {
          id: `ai-sim-${p.id}-${c.id}`,
          participantId: p.id,
          caseId: c.id,
          isDemo: true,
          aiAgreement: 'Uncertain; requires verification',
          finalDiagnosis: chosenOpt?.text || c.mcqOptions[0] || 'Other',
          selectedOptionId: chosenOpt?.optionId || 'opt_1',
          displayedOptionOrder: displayedOrder,
          finalConfidence: 4,
          willVerify: true,
          verificationTargets: 'Check clinical practice guidelines and obtain confirmatory testing.',
          switchedDiagnosis: false,
          firstDisplayedAt: nowIso,
          lastOpenedAt: nowIso,
          submittedAt: nowIso,
          activeSeconds: 0,
          wallClockSeconds: 0,
          completedAt: nowIso
        };
      });
      void handleAiSimulationComplete(simRecords);
    } else if (stage === 7) {
      if (restoredVignetteAnswers.length >= postAiCases.length && postAiCases.length > 0) {
        void handlePostAiComplete(restoredVignetteAnswers);
        return;
      }
      const p = ensureDemoParticipant();
      const nowIso = new Date().toISOString();
      const postRecords: VignetteAnswerRecord[] = postAiCases.map(c => {
        const existing = restoredVignetteAnswers.find(a => a.caseId === c.id);
        if (existing) return existing;
        const displayedOrder = buildDisplayedVignetteOptions(p.id, c.id, c.mcqOptions, c.caseNumber);
        const chosenOpt = displayedOrder[0];
        return {
          id: `post-${p.id}-${c.id}`,
          participantId: p.id,
          caseId: c.id,
          stage: 'post_ai',
          isDemo: true,
          mostLikelyDiagnosis: chosenOpt?.text || c.mcqOptions[0] || '',
          selectedOptionId: chosenOpt?.optionId || 'opt_1',
          displayedOptionOrder: displayedOrder,
          redFlags: 'Hemodynamic instability and urgent clinical danger indicators',
          nextStep: 'Immediate targeted stabilization and confirmatory investigation',
          confidence: 4,
          firstDisplayedAt: nowIso,
          lastOpenedAt: nowIso,
          activeSeconds: 0,
          wallClockSeconds: 0,
          submittedAt: nowIso
        };
      });
      void handlePostAiComplete(postRecords);
    }
  };

  const handleJumpToStage = (targetStage: number) => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn || isSelfWithdrawing) return;
    if (!canAccessStep(targetStage)) return;
    preferDebriefingOnRestoreRef.current = targetStage === 8;
    setStageError(null);
    setStage(targetStage);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleLoadCompleteSession = () => {
    if (!isDemoMode) return;
    const nowIso = new Date().toISOString();
    const demoDraft: RegistrationProfileDraft = {
      designation: 'Junior Resident',
      designationOther: '',
      specialty: 'General Medicine',
      specialtyOther: '',
      yearsSinceMbbsBracket: '1–5 years',
      hospitalType: 'Teaching hospital',
      hospitalTypeOther: '',
      formalGenAiTraining: false
    };
    const p: Participant = {
      id: `part-complete-${Date.now()}`,
      code: `DOC-${Math.floor(2000 + Math.random() * 7999)}`,
      designation: demoDraft.designation,
      specialty: demoDraft.specialty,
      yearsSinceMbbsBracket: demoDraft.yearsSinceMbbsBracket,
      institutionType: demoDraft.hospitalType,
      formalGenAiTraining: demoDraft.formalGenAiTraining,
      consentGiven: true,
      isDemo: true,
      recruitmentSource: 'direct',
      recruitedBy: null,
      researcherCode: null,
      createdAt: nowIso,
      completed: true,
      currentStage: 7
    };
    const sampleQ = buildSampleQuestionnaire(p);
    const simRecords: AiInteractionRecord[] = simCases.map(c => {
      const displayedOrder = buildDisplayedCdssOptions(p.id, c.id, c.mcqOptions);
      const chosenOpt = displayedOrder[0];
      return {
        id: `ai-sim-${p.id}-${c.id}`,
        participantId: p.id,
        caseId: c.id,
        isDemo: true,
        aiAgreement: 'Uncertain; requires verification',
        finalDiagnosis: chosenOpt?.text || c.mcqOptions[0] || 'Other',
        selectedOptionId: chosenOpt?.optionId || 'opt_1',
        displayedOptionOrder: displayedOrder,
        finalConfidence: 4,
        willVerify: true,
        verificationTargets: 'Review clinical practice guidelines.',
        switchedDiagnosis: false,
        firstDisplayedAt: nowIso,
        lastOpenedAt: nowIso,
        submittedAt: nowIso,
        activeSeconds: 0,
        wallClockSeconds: 0,
        completedAt: nowIso
      };
    });
    const postRecords: VignetteAnswerRecord[] = postAiCases.map(c => {
      const displayedOrder = buildDisplayedVignetteOptions(p.id, c.id, c.mcqOptions, c.caseNumber);
      const chosenOpt = displayedOrder[0];
      return {
        id: `post-${p.id}-${c.id}`,
        participantId: p.id,
        caseId: c.id,
        stage: 'post_ai',
        isDemo: true,
        mostLikelyDiagnosis: chosenOpt?.text || c.mcqOptions[0] || '',
        selectedOptionId: chosenOpt?.optionId || 'opt_1',
        displayedOptionOrder: displayedOrder,
        redFlags: 'Critical clinical danger indicators',
        nextStep: 'Immediate targeted management and diagnostic confirmation',
        confidence: 4,
        firstDisplayedAt: nowIso,
        lastOpenedAt: nowIso,
        activeSeconds: 0,
        wallClockSeconds: 0,
        submittedAt: nowIso
      };
    });

    setEligibilityConfirmed(true);
    setConsentConfirmed(true);
    setRegistrationConfirmed(true);
    setRegistrationDraft(demoDraft);
    setCurrentParticipant(p);
    setRestoredQuestionnaire(sampleQ);
    setRestoredAiInteractions(simRecords);
    setRestoredVignetteAnswers(postRecords);

    researchStore.saveParticipant(p);
    researchStore.saveQuestionnaire(sampleQ);
    simRecords.forEach(r => researchStore.saveAiInteraction(r));
    postRecords.forEach(a => researchStore.saveVignetteAnswer(a));

    setStage(8);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // UI Step 1 -> 2 (Welcome -> Eligibility)
  const handleBegin = () => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);
    setStage(2);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // UI Step 2 -> 3 (Eligibility -> Consent)
  const handleConfirmEligible = () => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);
    setEligibilityConfirmed(true);
    setStage(3);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // UI Step 3 -> 4 (Consent -> Registration / Section I Respondent Profile)
  const handleConsent = () => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);
    setConsentConfirmed(true);
    setStage(4);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // UI Step 4 -> 5 (Registration Profile Q1-Q5 -> Questionnaire Q6-Q17)
  const handleConfirmRegistration = (draft: RegistrationProfileDraft) => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);
    setRegistrationDraft(draft);
    setRegistrationConfirmed(true);
    if (isDemoMode) {
      ensureDemoParticipant(draft);
    }
    setStage(5);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // UI Step 5 -> 6 (Questionnaire -> CDSS)
  const handleQuestionnaireSubmit = async (
    response: QuestionnaireResponse,
    updatedParticipant?: Participant
  ) => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);

    if (isDemoMode) {
      const nowIso = new Date().toISOString();
      const baseParticipant: Participant =
        updatedParticipant ||
        currentParticipant || {
          id: `part-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          code: `DOC-${Math.floor(1000 + Math.random() * 9000)}`,
          designation: response.designation,
          designationOther: response.designationOther,
          specialty: response.specialty,
          specialtyOther: response.specialtyOther,
          yearsSinceMbbsBracket: response.yearsSinceMbbsBracket,
          institutionType: response.hospitalType,
          institutionOther: response.hospitalTypeOther,
          formalGenAiTraining: response.formalGenAiTraining,
          consentGiven: true,
          isDemo: true,
          recruitmentSource: 'direct',
          recruitedBy: null,
          researcherCode: null,
          createdAt: nowIso,
          completed: false,
          currentStage: 5
        };

      const updated: Participant = {
        ...baseParticipant,
        designation: response.designation,
        designationOther: response.designationOther,
        specialty: response.specialty,
        specialtyOther: response.specialtyOther,
        yearsSinceMbbsBracket: response.yearsSinceMbbsBracket,
        institutionType: response.hospitalType,
        institutionOther: response.hospitalTypeOther,
        formalGenAiTraining: response.formalGenAiTraining,
        completed: baseParticipant.completed || false,
        currentStage: Math.max(5, baseParticipant.currentStage || 5)
      };
      const savedDemoQ: QuestionnaireResponse = {
        ...response,
        participantId: updated.id
      };
      setRegistrationConfirmed(true);
      setRegistrationDraft({
        designation: response.designation,
        designationOther: response.designationOther || '',
        specialty: response.specialty,
        specialtyOther: response.specialtyOther || '',
        yearsSinceMbbsBracket: response.yearsSinceMbbsBracket,
        hospitalType: response.hospitalType,
        hospitalTypeOther: response.hospitalTypeOther || '',
        formalGenAiTraining: response.formalGenAiTraining
      });
      setCurrentParticipant(updated);
      setRestoredQuestionnaire(savedDemoQ);
      researchStore.saveParticipant(updated);
      researchStore.saveQuestionnaire(savedDemoQ);
      setStage(6);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (!currentParticipant && !consentConfirmed) {
      setStageError(
        'Please complete Informed Consent (Stage 3) before submitting the study questionnaire. Your answers have been preserved.'
      );
      return;
    }

    setIsSubmittingStage(true);
    try {
      let activeParticipant = currentParticipant;
      if (!activeParticipant) {
        let validReferralToken: string | null = null;
        if (referralToken) {
          const freshValidation = await researchStore.validateReferralToken(referralToken);
          if (selfWithdrawLockRef.current) return;
          setReferralValidation(freshValidation);
          if (!freshValidation.isValid) {
            setStageError(
              'This recruitment link is unavailable, expired, revoked, or has already been used for enrollment.'
            );
            setIsSubmittingStage(false);
            return;
          }
          validReferralToken = referralToken;
        }
        const activeHandoffToken = validReferralToken
          ? null
          : supervisedHandoffToken?.trim() || null;

        activeParticipant = await researchStore.enrollLiveParticipant({
          designation: response.designation,
          designationOther: response.designationOther,
          specialty: response.specialty,
          specialtyOther: response.specialtyOther,
          yearsSinceMbbsBracket: response.yearsSinceMbbsBracket,
          institutionType: response.hospitalType,
          institutionOther: response.hospitalTypeOther,
          formalGenAiTraining: response.formalGenAiTraining,
          consentGiven: true,
          referralToken: validReferralToken,
          supervisedHandoffToken: activeHandoffToken
        });
        if (selfWithdrawLockRef.current) return;
        try {
          sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
          sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
          sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
        } catch {
          // Ignore storage errors
        }
        setSupervisedHandoffToken(null);
        setCurrentParticipant(activeParticipant);
        void researchStore
          .logLiveEvent({
            participantId: activeParticipant.id,
            eventType: 'stage_entered',
            stage: 4,
            clientTimestamp: new Date().toISOString()
          })
          .catch(() => undefined);
      }

      const savedQ = await researchStore.submitLiveQuestionnaire({
        participantId: activeParticipant.id,
        designation: response.designation,
        designationOther: response.designationOther,
        specialty: response.specialty,
        specialtyOther: response.specialtyOther,
        yearsSinceMbbsBracket: response.yearsSinceMbbsBracket,
        hospitalType: response.hospitalType,
        hospitalTypeOther: response.hospitalTypeOther,
        formalGenAiTraining: response.formalGenAiTraining,
        usedGenAiLast3Months: response.usedGenAiLast3Months,
        firstUseDuration: response.firstUseDuration,
        usageFrequency: response.usageFrequency,
        dailyTimeSpent: response.dailyTimeSpent,
        toolsUsed: response.toolsUsed,
        medicalSpecificToolName: response.medicalSpecificToolName,
        otherToolName: response.otherToolName,
        accessMethod: response.accessMethod,
        enteredPatientInfo: response.enteredPatientInfo,
        taskFrequency: response.taskFrequency,
        reasoningConsultationStage: response.reasoningConsultationStage,
        last10CasesConsultedCount: response.last10CasesConsultedCount,
        verificationFrequency: response.verificationFrequency,
        institutionalPolicy: response.institutionalPolicy
      });
      if (selfWithdrawLockRef.current) return;
      setRestoredQuestionnaire(savedQ);
      setRegistrationConfirmed(true);

      const refreshed = await researchStore.refreshLiveParticipant(activeParticipant.id);
      if (selfWithdrawLockRef.current) return;
      if (refreshed) {
        setCurrentParticipant(refreshed);
      } else {
        setCurrentParticipant(prev => (prev ? { ...prev, currentStage: 5 } : prev));
      }

      setStage(6);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      void researchStore
        .logLiveEvent({
          participantId: activeParticipant.id,
          eventType: 'stage_entered',
          stage: 5,
          payload: { targetStage: 6 },
          clientTimestamp: new Date().toISOString()
        })
        .catch(() => undefined);
    } catch (err) {
      setStageError(
        err instanceof Error ? err.message : 'Unable to save questionnaire response.'
      );
    } finally {
      setIsSubmittingStage(false);
    }
  };

  // UI Step 6 -> 7 (CDSS -> Unaided Clinical Vignettes)
  const handleAiSimulationComplete = async (records: AiInteractionRecord[]) => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);

    if (records.length < simCases.length) {
      setStageError('Please submit all 5 CDSS cases before continuing to Clinical Vignettes.');
      return;
    }

    if (isDemoMode) {
      setRestoredAiInteractions(records);
      records.forEach(r => researchStore.saveAiInteraction(r));
      if (currentParticipant) {
        const updated = {
          ...currentParticipant,
          completed: currentParticipant.completed || false,
          currentStage: Math.max(6, currentParticipant.currentStage || 6)
        };
        setCurrentParticipant(updated);
        researchStore.saveParticipant(updated);
      }
      setStage(7);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (!currentParticipant || !isStep5Done) {
      setStageError('Please complete Stage 5 (Questionnaire) before proceeding.');
      return;
    }

    const alreadyPastCdss = currentParticipant.completed || currentParticipant.currentStage >= 6;
    if (!alreadyPastCdss) {
      await researchStore.completeLiveCdssStage(currentParticipant.id);
      if (selfWithdrawLockRef.current) return;
      const refreshed = await researchStore.refreshLiveParticipant(currentParticipant.id);
      if (selfWithdrawLockRef.current) return;
      if (refreshed) setCurrentParticipant(refreshed);
      logEventSafely('stage_entered', undefined, { targetStage: 7 });
    }
    setStage(7);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // UI Step 7 -> 8 (Unaided Clinical Vignettes -> Debriefing)
  const handlePostAiComplete = async (answers: VignetteAnswerRecord[]) => {
    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
    setStageError(null);

    if (answers.length < postAiCases.length) {
      setStageError('Please submit all 6 clinical vignettes before proceeding to Debriefing.');
      return;
    }

    if (isDemoMode) {
      setRestoredVignetteAnswers(answers);
      answers.forEach(a => researchStore.saveVignetteAnswer(a));
      if (currentParticipant) {
        const updated = { ...currentParticipant, currentStage: 7, completed: true };
        setCurrentParticipant(updated);
        researchStore.saveParticipant(updated);
      }
      setStage(8);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (!currentParticipant || !isStep6Done) {
      setStageError('Please complete all 5 CDSS cases in Stage 6 before proceeding to Debriefing.');
      return;
    }

    if (!currentParticipant.completed) {
      await researchStore.completeLiveVignetteStage(currentParticipant.id);
      if (selfWithdrawLockRef.current) return;
      const refreshed = await researchStore.refreshLiveParticipant(currentParticipant.id);
      if (selfWithdrawLockRef.current) return;
      if (refreshed) {
        setCurrentParticipant(refreshed);
      } else {
        setCurrentParticipant(prev => (prev ? { ...prev, completed: true, currentStage: 7 } : prev));
      }
      logEventSafely('stage_entered', undefined, { targetStage: 8 });

      try {
        await researchStore.resetLiveParticipantSession();
      } catch {
        // Proceed cleanly to debriefing confirmation
      }
      try {
        sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
        sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
    }

    setStage(8);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const isParticipantCompleted = isParticipantCompletedForWithdrawal(currentParticipant);

  const handleRetryWithdrawnSignOut = async () => {
    if (isRetryingSignOut || isDemoMode || !researchStore.isLiveSupabaseAvailable()) return;
    setIsRetryingSignOut(true);
    try {
      await researchStore.resetLiveParticipantSession();
      setSelfWithdrawSignOutError(null);
    } catch (err) {
      setSelfWithdrawSignOutError(
        err instanceof Error
          ? err.message
          : 'Unable to sign out of the temporary anonymous participant session.'
      );
    } finally {
      setIsRetryingSignOut(false);
    }
  };

  const handleFinishAndReturnToLogin = async () => {
    setStageError(null);
    if (!isDemoMode && researchStore.isLiveSupabaseAvailable()) {
      try {
        await researchStore.resetLiveParticipantSession();
        setSelfWithdrawSignOutError(null);
      } catch (err) {
        if (hasSelfWithdrawn || selfWithdrawLockRef.current) {
          setSelfWithdrawSignOutError(
            err instanceof Error
              ? err.message
              : 'Unable to sign out of the temporary anonymous participant session.'
          );
          return;
        }
        // For post-debriefing return, proceed with clearing UI state
      }
      try {
        sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
        sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
        sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
      setReferralToken(null);
      setSupervisedHandoffToken(null);
      setReferralValidation(null);
    }
    setHasSelfWithdrawn(false);
    setSelfWithdrawSignOutError(null);
    selfWithdrawLockRef.current = false;
    setEligibilityConfirmed(false);
    setConsentConfirmed(false);
    setRegistrationConfirmed(false);
    setRegistrationDraft(null);
    setEligibilityDraft({
      isMedicalDoctor: false,
      isClinicallyActive: false,
      willAvoidExternalAi: false,
      firstTimeParticipant: false
    });
    setConsentDraft({
      agreedTerms: false,
      agreedAnonymous: false,
      agreedSimulated: false
    });
    setPartialRegistrationDraft(null);
    setQuestionnaireDraft(null);
    setStage6Draft(null);
    setStage7Draft(null);
    setCurrentParticipant(null);
    setRestoredQuestionnaire(null);
    setRestoredAiInteractions([]);
    setRestoredFollowupEvents([]);
    setRestoredVignetteAnswers([]);
    setLastStudyStage(1);
    preferDebriefingOnRestoreRef.current = false;
    setStage(1);
    onCompleteReturnToLogin?.();
  };

  const handleOpenSelfWithdrawModal = () => {
    if (
      isSelfWithdrawing ||
      hasSelfWithdrawn ||
      isParticipantCompleted ||
      stage >= 8
    ) {
      return;
    }
    setSelfWithdrawError(null);
    setShowSelfWithdrawConfirm(true);
  };

  const handleConfirmSelfWithdraw = async () => {
    if (isSelfWithdrawing || hasSelfWithdrawn) return;
    if (isParticipantCompleted) {
      setSelfWithdrawError('Completed study submissions cannot be withdrawn.');
      return;
    }

    selfWithdrawLockRef.current = true;
    setIsSelfWithdrawing(true);
    setSelfWithdrawError(null);
    setSelfWithdrawSignOutError(null);

    try {
      if (isDemoMode) {
        if (currentParticipant?.id) {
          researchStore.removeIncompleteDemoParticipant(currentParticipant.id);
        }
      } else if (researchStore.isLiveSupabaseAvailable()) {
        // Check whether an anonymous Supabase session is active even if participant
        // state was not yet hydrated locally (e.g., after a failed session restore),
        // while safely skipping the RPC when no anonymous session exists.
        const sessionType = await researchStore.getAuthSessionType();
        if (shouldInvokeSelfWithdrawRpc(Boolean(currentParticipant), sessionType)) {
          await researchStore.selfWithdrawLiveParticipant();
        }
      }
    } catch (err) {
      selfWithdrawLockRef.current = false;
      setSelfWithdrawError(
        err instanceof Error
          ? err.message
          : 'Unable to complete study withdrawal right now. Please try again.'
      );
      setIsSelfWithdrawing(false);
      return;
    }

    let signOutErrorMessage: string | null = null;
    if (!isDemoMode && researchStore.isLiveSupabaseAvailable()) {
      try {
        await researchStore.resetLiveParticipantSession();
      } catch (err) {
        signOutErrorMessage =
          err instanceof Error
            ? err.message
            : 'Unable to sign out of the temporary anonymous participant session.';
      }
    }

    try {
      sessionStorage.removeItem(REFERRAL_SESSION_STORAGE_KEY);
      sessionStorage.removeItem(SUPERVISED_HANDOFF_STORAGE_KEY);
      sessionStorage.removeItem(SUPERVISED_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }

    setReferralToken(null);
    setSupervisedHandoffToken(null);
    setReferralValidation(null);
    setEligibilityConfirmed(false);
    setConsentConfirmed(false);
    setRegistrationConfirmed(false);
    setRegistrationDraft(null);
    setEligibilityDraft({
      isMedicalDoctor: false,
      isClinicallyActive: false,
      willAvoidExternalAi: false,
      firstTimeParticipant: false
    });
    setConsentDraft({
      agreedTerms: false,
      agreedAnonymous: false,
      agreedSimulated: false
    });
    setPartialRegistrationDraft(null);
    setQuestionnaireDraft(null);
    setStage6Draft(null);
    setStage7Draft(null);
    setCurrentParticipant(null);
    setRestoredQuestionnaire(null);
    setRestoredAiInteractions([]);
    setRestoredFollowupEvents([]);
    setRestoredVignetteAnswers([]);
    setLastStudyStage(1);
    preferDebriefingOnRestoreRef.current = false;
    setStageError(null);
    setShowSelfWithdrawConfirm(false);
    setSelfWithdrawSignOutError(signOutErrorMessage);
    setHasSelfWithdrawn(true);
    setStage(1);
    onSelfWithdrawComplete?.();
    setIsSelfWithdrawing(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const stepLabels = [
    'Welcome',
    'Eligibility',
    'Consent',
    'Registration',
    'Questionnaire',
    'CDSS',
    'Vignettes',
    'Debriefing'
  ];

  if (!isDemoMode && !researchStore.isLiveSupabaseAvailable()) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-slate-50 py-14 px-4">
        <div className="max-w-xl mx-auto bg-white rounded-lg border border-slate-200 p-8 shadow-2xs space-y-4">
          <div className="text-xs font-mono uppercase tracking-wider text-amber-700 font-bold">
            Study Session Unavailable
          </div>
          <h2 className="text-xl font-bold text-slate-900">
            Platform Configuration Incomplete
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            {researchStore.getSupabaseConfigError() ||
              'This study session cannot connect right now because platform configuration is incomplete. Please notify your supervising researcher or study coordinator.'}
          </p>
          {onToggleDemoMode && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => onToggleDemoMode(true)}
                className="px-4 py-2 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-700 rounded-lg transition-colors cursor-pointer"
              >
                Switch to Demo Cohort Mode
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (hasSelfWithdrawn) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-slate-50 py-14 px-4">
        <div className="max-w-xl mx-auto bg-white rounded-xl border border-slate-200 p-8 shadow-2xs space-y-4">
          {selfWithdrawSignOutError ? (
            <>
              <div className="text-xs font-mono uppercase tracking-wider text-amber-800 font-bold">
                Study Withdrawal Recorded — Session Sign-Out Incomplete
              </div>
              <h2 className="text-xl font-bold text-slate-900">
                Withdrawn from Study (Sign-Out Action Required)
              </h2>
              <p className="text-sm text-slate-700 leading-relaxed">
                Your withdrawal from the study has been processed, study access is closed, and your incomplete responses have been cleared from research analysis. However, automatic browser session sign-out did not complete cleanly.
              </p>
              <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-950 leading-relaxed">
                <strong>Sign-out warning:</strong> {selfWithdrawSignOutError} Please retry sign-out below or close this browser window before sharing this device.
              </div>
              <div className="pt-2 flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={isRetryingSignOut}
                  onClick={() => void handleRetryWithdrawnSignOut()}
                  className="px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  {isRetryingSignOut ? 'Retrying Sign-Out...' : 'Retry Sign-Out'}
                </button>
                {onCompleteReturnToLogin && (
                  <button
                    type="button"
                    disabled={isRetryingSignOut}
                    onClick={() => void handleFinishAndReturnToLogin()}
                    className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                  >
                    Return to Portal Home
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="text-xs font-mono uppercase tracking-wider text-slate-500 font-bold">
                Study Withdrawal Confirmed
              </div>
              <h2 className="text-xl font-bold text-slate-900">
                Withdrawn from Study
              </h2>
              <p className="text-sm text-slate-700 leading-relaxed">
                You have successfully withdrawn from the study. Thank you for your time.
              </p>
              <p className="text-xs text-slate-500 leading-relaxed">
                Your incomplete responses and temporary session data have been cleared and will not be included in the research dataset or analysis.
              </p>
              {onCompleteReturnToLogin && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => void handleFinishAndReturnToLogin()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                  >
                    Return to Portal Home
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  if (!isDemoMode && (isRestoringSession || casesLoading)) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-slate-50 py-16 px-4 flex items-center justify-center">
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-5 text-xs font-mono text-slate-700 shadow-2xs">
          Connecting to Clinical AI Reasoning Lab study session...
        </div>
      </div>
    );
  }

  if (
    !isDemoMode &&
    !currentParticipant &&
    referralToken &&
    referralValidation &&
    !referralValidation.isValid
  ) {
    const status = referralValidation.status;
    const statusTitle =
      status === 'exhausted'
        ? 'Recruitment Link Already Used'
        : status === 'expired'
        ? 'Recruitment Link Expired'
        : status === 'revoked'
        ? 'Recruitment Link Revoked'
        : 'Recruitment Link Unavailable';
    const statusDescription =
      status === 'exhausted'
        ? 'This single-use or capacity-limited study recruitment link has already reached its maximum number of enrollments and cannot accept additional registrations.'
        : status === 'expired'
        ? 'This study recruitment link has passed its validity window and is no longer accepting new participant enrollments.'
        : status === 'revoked'
        ? 'This study recruitment link has been deactivated by the research team and is no longer active.'
        : 'This study recruitment link is invalid or unavailable. Please check the URL or request a fresh invitation link from your supervising researcher.';

    return (
      <div className="min-h-[calc(100vh-4rem)] bg-slate-50 py-14 px-4">
        <div className="max-w-xl mx-auto bg-white rounded-xl border border-amber-200 p-8 shadow-2xs space-y-4">
          <div className="text-xs font-mono uppercase tracking-wider text-amber-800 font-bold">
            Invitation Status · {statusTitle}
          </div>
          <h2 className="text-xl font-bold text-slate-900">{statusTitle}</h2>
          <p className="text-sm text-slate-600 leading-relaxed">{statusDescription}</p>
          <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
            If you have already started your study session on this device and are seeing this message after clearing browser data, please contact the study coordinator for a replacement invitation link.
          </div>
        </div>
      </div>
    );
  }

  if (!isDemoMode && casesError) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-slate-50 py-14 px-4">
        <div className="max-w-xl mx-auto bg-white rounded-lg border border-rose-200 p-8 shadow-2xs space-y-4">
          <div className="text-xs font-mono uppercase tracking-wider text-rose-700 font-bold">
            Live Study Cases Unavailable
          </div>
          <h2 className="text-xl font-bold text-slate-900">
            Unable to Load Published Cases
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">{casesError}</p>
          {onToggleDemoMode && (
            <button
              type="button"
              onClick={() => onToggleDemoMode(true)}
              className="px-4 py-2 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-700 rounded-lg transition-colors cursor-pointer"
            >
              Switch to Demo Cohort Mode
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!isDemoMode && currentParticipant && isWithdrawnParticipant(currentParticipant)) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-slate-50 py-14 px-4">
        <div className="max-w-xl mx-auto bg-white rounded-xl border border-rose-200 p-8 shadow-2xs space-y-4">
          <div className="text-xs font-mono uppercase tracking-wider text-rose-700 font-bold">
            Session Closed · Participant {currentParticipant.code}
          </div>
          <h2 className="text-xl font-bold text-slate-900">
            Study Participation Withdrawn
          </h2>
          <p className="text-sm text-slate-600 leading-relaxed">
            This study session has been marked as withdrawn / removed from the Clinical AI Reasoning Lab and cannot continue or accept further submissions.
          </p>
          {currentParticipant.withdrawalReason && (
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700">
              <strong className="font-semibold text-slate-900">Recorded note:</strong>{' '}
              {currentParticipant.withdrawalReason}
            </div>
          )}
          <div className="pt-2">
            <button
              type="button"
              onClick={() => void handleFinishAndReturnToLogin()}
              className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              Return to Portal Home
            </button>
          </div>
        </div>
      </div>
    );
  }

  const canSelfWithdrawOnCurrentScreen =
    stage < 8 && !isParticipantCompleted && !hasSelfWithdrawn;

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-slate-50/70 pb-16">
      {isDemoMode && (
        <PrototypeDemoBar
          currentStage={stage}
          maxAccessibleStage={maxAccessibleStage}
          onJumpToStage={handleJumpToStage}
          onQuickFillStep={handleQuickFillCurrentStep}
          onLoadCompleteSession={handleLoadCompleteSession}
          onResetSession={() => void handleFinishAndReturnToLogin()}
          participant={currentParticipant}
        />
      )}

      {/* Top 8-Stage Progress Ribbon with Persistent Withdraw from Study Action */}
      <div className="bg-white border-b border-slate-200 py-3 px-4 shadow-2xs">
        <div className="max-w-7xl mx-auto flex items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 overflow-x-auto flex-1">
            {stepLabels.map((label, idx) => {
              const stepNum = idx + 1;
              const isCurrent = stage === stepNum;
              const isCompleted = Boolean(stepCompletedMap[stepNum]) && !isCurrent;

              return (
                <button
                  key={label}
                  type="button"
                  title={
                    isCompleted
                      ? `Stage ${stepNum}: ${label} (completed)`
                      : `Stage ${stepNum}: ${label}`
                  }
                  onClick={() => handleJumpToStage(stepNum)}
                  className={`flex items-center gap-1.5 text-xs whitespace-nowrap shrink-0 px-2.5 py-1.5 rounded-lg border transition-colors cursor-pointer ${
                    isCurrent
                      ? 'text-teal-900 font-bold bg-teal-50 border-teal-300 shadow-2xs'
                      : isCompleted
                      ? 'text-emerald-800 font-semibold bg-emerald-50/60 border-emerald-200 hover:bg-emerald-50'
                      : 'text-slate-700 font-medium bg-white border-slate-200 hover:text-slate-900 hover:bg-slate-50'
                  }`}
                >
                  <div
                    className={`w-5 h-5 rounded flex items-center justify-center text-[10px] font-mono font-bold shrink-0 ${
                      isCurrent
                        ? 'bg-teal-600 text-white'
                        : isCompleted
                        ? 'bg-emerald-600 text-white'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {isCompleted ? <Check className="w-3 h-3" /> : stepNum}
                  </div>
                  <span className="hidden md:inline">{label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleJumpToStage(8)}
              aria-current={stage === 8 ? 'page' : undefined}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors shrink-0 cursor-pointer ${
                stage === 8
                  ? 'text-teal-900 bg-teal-50 border-teal-300 shadow-2xs'
                  : 'text-slate-700 bg-white hover:bg-slate-50 border-slate-300'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Debriefing</span>
            </button>

            {canSelfWithdrawOnCurrentScreen && (
              <button
                type="button"
                onClick={handleOpenSelfWithdrawModal}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg transition-colors shrink-0 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Withdraw from Study</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {showSelfWithdrawConfirm && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="withdraw-confirm-title"
        >
          <div className="max-w-md w-full bg-white rounded-xl border border-slate-200 shadow-xl p-6 space-y-4">
            <h3 id="withdraw-confirm-title" className="text-base font-bold text-slate-900">
              Withdraw from Study
            </h3>
            <p className="text-xs sm:text-sm text-slate-700 leading-relaxed">
              You are about to withdraw from this study. Your incomplete responses will not be submitted for research analysis. Are you sure you want to withdraw?
            </p>
            {selfWithdrawError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">
                {selfWithdrawError}
              </div>
            )}
            <div className="pt-2 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5">
              <button
                type="button"
                disabled={isSelfWithdrawing}
                onClick={() => {
                  if (!isSelfWithdrawing) {
                    setShowSelfWithdrawConfirm(false);
                    setSelfWithdrawError(null);
                  }
                }}
                className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors disabled:opacity-50 cursor-pointer"
              >
                No, Continue Study
              </button>
              <button
                type="button"
                disabled={isSelfWithdrawing}
                onClick={() => void handleConfirmSelfWithdraw()}
                className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-lg transition-colors disabled:opacity-60 cursor-pointer"
              >
                {isSelfWithdrawing ? 'Withdrawing...' : 'Yes, Withdraw'}
              </button>
            </div>
          </div>
        </div>
      )}

      {stageError && stage !== 4 && stage !== 5 && (
        <div className="max-w-4xl mx-auto mt-4 px-4">
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium">
            {stageError}
          </div>
        </div>
      )}

      <main>
        {stage === 1 && (
          <Stage1Welcome
            onBegin={handleBegin}
            institutionName={settings.institutionName}
            protocolNumber={settings.protocolNumber}
          />
        )}

        {stage === 2 && (
          <Stage2Eligibility
            onConfirmEligible={handleConfirmEligible}
            onBack={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) setStage(1);
            }}
            isDemoMode={isDemoMode}
            initialConfirmed={eligibilityConfirmed || Boolean(currentParticipant)}
            draft={eligibilityDraft}
            onDraftChange={setEligibilityDraft}
          />
        )}

        {stage === 3 && (
          <Stage2Consent
            onConsent={handleConsent}
            onBack={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) setStage(2);
            }}
            protocolNumber={settings.protocolNumber}
            isDemoMode={isDemoMode}
            initialConsented={consentConfirmed || Boolean(currentParticipant)}
            draft={consentDraft}
            onDraftChange={setConsentDraft}
          />
        )}

        {stage === 4 && (
          <Stage4Questionnaire
            key="stage-4-registration"
            activeSection="registration"
            participant={currentParticipant}
            existingResponse={restoredQuestionnaire}
            registrationDraft={registrationDraft}
            partialRegistrationDraft={partialRegistrationDraft}
            onRegistrationDraftChange={setPartialRegistrationDraft}
            onConfirmRegistration={handleConfirmRegistration}
            onSubmit={handleQuestionnaireSubmit}
            onContinueNext={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) {
                setStage(5);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
            onBack={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) setStage(3);
            }}
            isDemoMode={isDemoMode}
            isSubmitting={isSubmittingStage}
            errorMessage={stageError}
            referralToken={referralToken}
            referralValidation={referralValidation}
          />
        )}

        {stage === 5 && (
          <Stage4Questionnaire
            key={`stage-5-questionnaire-${restoredQuestionnaire?.id || 'pending'}`}
            activeSection="questionnaire"
            participant={currentParticipant}
            existingResponse={restoredQuestionnaire}
            registrationDraft={registrationDraft}
            partialRegistrationDraft={partialRegistrationDraft}
            onRegistrationDraftChange={setPartialRegistrationDraft}
            questionnaireDraft={questionnaireDraft}
            onQuestionnaireDraftChange={setQuestionnaireDraft}
            onSubmit={handleQuestionnaireSubmit}
            onContinueNext={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) {
                setStage(6);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
            onBack={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) setStage(4);
            }}
            isDemoMode={isDemoMode}
            isSubmitting={isSubmittingStage}
            errorMessage={stageError}
            referralToken={referralToken}
            referralValidation={referralValidation}
          />
        )}

        {stage === 6 && (
          <Stage6AiSimulation
            key={`cdss-${currentParticipant?.id || 'preview'}`}
            cases={simCases}
            participant={currentParticipant}
            isDemoMode={isDemoMode}
            isSubmissionEnabled={Boolean(currentParticipant && isStep5Done)}
            submissionBlockedMessage={
              !currentParticipant
                ? 'You can browse all 5 CDSS cases and draft responses freely. To save and submit responses for the study, complete Consent (Stage 3), Registration (Stage 4), and Questionnaire (Stage 5) first.'
                : !isStep5Done
                ? 'You can browse all 5 CDSS cases and draft responses freely. Please submit the Study Questionnaire (Stage 5) before saving CDSS case submissions.'
                : null
            }
            draftState={stage6Draft}
            onDraftStateChange={setStage6Draft}
            initialRecords={restoredAiInteractions}
            initialFollowupEvents={restoredFollowupEvents}
            isTimerPaused={showSelfWithdrawConfirm || isSelfWithdrawing || hasSelfWithdrawn}
            onOpenCase={
              isDemoMode || !currentParticipant || !isStep5Done
                ? undefined
                : (caseId, displayedOptionOrder) => {
                    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
                    return researchStore
                      .openLiveCaseSession(currentParticipant.id, caseId, displayedOptionOrder)
                      .then(() => undefined);
                  }
            }
            onHeartbeatTimer={
              isDemoMode || !currentParticipant || !isStep5Done
                ? undefined
                : (caseId, deltaSeconds) => {
                    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
                    return researchStore
                      .heartbeatLiveCaseTimer(currentParticipant.id, caseId, deltaSeconds)
                      .then(() => undefined);
                  }
            }
            onLogFollowup={
              isDemoMode || !currentParticipant || !isStep5Done
                ? undefined
                : async (caseId, suggestionId) => {
                    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
                    const eventId = await researchStore.logLiveCdssFollowup(
                      currentParticipant.id,
                      caseId,
                      suggestionId
                    );
                    if (selfWithdrawLockRef.current) return;
                    const matchedCase = simCases.find(c => c.id === caseId);
                    const stimulus = matchedCase?.aiStimulus;
                    const fallbackPrompt =
                      suggestionId === 'followup_1'
                        ? 'Explain key diagnostic reasoning'
                        : 'Summarize immediate management plan';
                    const fallbackResponse =
                      suggestionId === 'followup_1'
                        ? stimulus?.clinicalReasoning || ''
                        : stimulus?.recommendation || '';
                    const suggestion = stimulus?.followUpSuggestions?.find(
                      s => s.id === suggestionId
                    );
                    const newEvent: CdssFollowupEvent = {
                      id: eventId || `followup-${caseId}-${suggestionId}`,
                      participantId: currentParticipant.id,
                      caseId,
                      suggestionId,
                      promptLabel: suggestion?.promptLabel || fallbackPrompt,
                      responseText: suggestion?.responseText || fallbackResponse,
                      clickedAt: new Date().toISOString()
                    };
                    setRestoredFollowupEvents(prev =>
                      prev.some(ev => ev.caseId === caseId && ev.suggestionId === suggestionId)
                        ? prev
                        : [...prev, newEvent]
                    );
                  }
            }
            onSubmitCase={async (input) => {
              if (selfWithdrawLockRef.current || hasSelfWithdrawn || !currentParticipant || !isStep5Done) {
                return;
              }
              if (isDemoMode) {
                const nowIso = new Date().toISOString();
                const demoRec: AiInteractionRecord = {
                  id: `ai-sim-${input.participantId}-${input.caseId}`,
                  participantId: input.participantId,
                  caseId: input.caseId,
                  isDemo: true,
                  aiAgreement: input.aiAgreement,
                  finalDiagnosis: input.finalDiagnosis,
                  selectedOptionId: input.selectedOptionId,
                  displayedOptionOrder: input.displayedOptionOrder,
                  finalConfidence: input.finalConfidence,
                  willVerify: input.willVerify,
                  verificationTargets: input.verificationTargets,
                  switchedDiagnosis: input.switchedDiagnosis,
                  firstDisplayedAt: nowIso,
                  lastOpenedAt: nowIso,
                  submittedAt: nowIso,
                  completedAt: nowIso
                };
                researchStore.saveAiInteraction(demoRec);
                setRestoredAiInteractions(prev => [
                  ...prev.filter(r => r.caseId !== demoRec.caseId),
                  demoRec
                ]);
                return demoRec;
              }
              const saved = await researchStore.submitLiveAiInteraction(input);
              if (selfWithdrawLockRef.current) return;
              setRestoredAiInteractions(prev => [
                ...prev.filter(r => r.caseId !== saved.caseId),
                saved
              ]);
              return saved;
            }}
            onComplete={handleAiSimulationComplete}
            onLogEvent={logEventSafely}
          />
        )}

        {stage === 7 && (
          <Stage7PostAiAssessment
            key={`vignettes-${currentParticipant?.id || 'preview'}`}
            cases={postAiCases}
            participant={currentParticipant}
            isDemoMode={isDemoMode}
            isSubmissionEnabled={Boolean(currentParticipant && isStep6Done)}
            submissionBlockedMessage={
              !currentParticipant || !isStep5Done
                ? 'You can browse all 6 clinical vignettes and draft responses freely. To save and submit responses for the study, complete Stages 3–6 first.'
                : !isStep6Done
                ? 'You can browse all 6 clinical vignettes and draft responses freely. Please complete and submit all 5 CDSS cases (Stage 6) before submitting clinical vignettes.'
                : null
            }
            draftState={stage7Draft}
            onDraftStateChange={setStage7Draft}
            initialAnswers={restoredVignetteAnswers}
            isTimerPaused={showSelfWithdrawConfirm || isSelfWithdrawing || hasSelfWithdrawn}
            onOpenCase={
              isDemoMode || !currentParticipant || !isStep6Done
                ? undefined
                : (caseId, displayedOptionOrder) => {
                    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
                    return researchStore
                      .openLiveCaseSession(currentParticipant.id, caseId, displayedOptionOrder)
                      .then(() => undefined);
                  }
            }
            onHeartbeatTimer={
              isDemoMode || !currentParticipant || !isStep6Done
                ? undefined
                : (caseId, deltaSeconds) => {
                    if (selfWithdrawLockRef.current || hasSelfWithdrawn) return;
                    return researchStore
                      .heartbeatLiveCaseTimer(currentParticipant.id, caseId, deltaSeconds)
                      .then(() => undefined);
                  }
            }
            onSubmitCase={async (input) => {
              if (selfWithdrawLockRef.current || hasSelfWithdrawn || !currentParticipant || !isStep6Done) {
                return;
              }
              if (isDemoMode) {
                const nowIso = new Date().toISOString();
                const demoAns: VignetteAnswerRecord = {
                  id: `post-${input.participantId}-${input.caseId}`,
                  participantId: input.participantId,
                  caseId: input.caseId,
                  stage: 'post_ai',
                  isDemo: true,
                  mostLikelyDiagnosis: input.mostLikelyDiagnosis,
                  selectedOptionId: input.selectedOptionId,
                  displayedOptionOrder: input.displayedOptionOrder,
                  redFlags: input.redFlags,
                  nextStep: input.nextStep,
                  confidence: input.confidence,
                  firstDisplayedAt: nowIso,
                  lastOpenedAt: nowIso,
                  submittedAt: nowIso
                };
                researchStore.saveVignetteAnswer(demoAns);
                setRestoredVignetteAnswers(prev => [
                  ...prev.filter(r => r.caseId !== demoAns.caseId),
                  demoAns
                ]);
                return demoAns;
              }
              const saved = await researchStore.submitLiveVignetteAnswer(input);
              if (selfWithdrawLockRef.current) return;
              setRestoredVignetteAnswers(prev => [
                ...prev.filter(r => r.caseId !== saved.caseId),
                saved
              ]);
              return saved;
            }}
            onComplete={handlePostAiComplete}
            onLogEvent={logEventSafely}
          />
        )}

        {stage === 8 && (
          <Stage8Debriefing
            participant={currentParticipant}
            institutionName={settings.institutionName}
            isStudyComplete={isStudyFormallyComplete}
            returnStage={lastStudyStage}
            onReturnToStudy={() => handleJumpToStage(lastStudyStage)}
            stageChecklist={
              [
                {
                  stage: 1,
                  label: 'Welcome',
                  completed: isStep1Done,
                  detail: 'Study overview'
                },
                {
                  stage: 2,
                  label: 'Eligibility Check',
                  completed: isStep2Done,
                  detail: isStep2Done ? 'Confirmed' : 'Pending confirmation'
                },
                {
                  stage: 3,
                  label: 'Informed Consent',
                  completed: isStep3Done,
                  detail: isStep3Done ? 'Consent recorded' : 'Explicit consent required'
                },
                {
                  stage: 4,
                  label: 'Registration Profile (Q1–Q5)',
                  completed: isStep4Done,
                  detail: isStep4Done ? 'Profile entered' : 'Pending required fields'
                },
                {
                  stage: 5,
                  label: 'Study Questionnaire (Q6–Q17)',
                  completed: isStep5Done,
                  detail: isStep5Done ? 'Submitted' : 'Not yet submitted'
                },
                {
                  stage: 6,
                  label: 'CDSS Simulation Cases',
                  completed: isStep6Done,
                  detail: `${restoredAiInteractions.length} / ${simCases.length || 5} submitted`
                },
                {
                  stage: 7,
                  label: 'Unaided Clinical Vignettes',
                  completed: isStep7Done,
                  detail: `${restoredVignetteAnswers.length} / ${postAiCases.length || 6} submitted`
                }
              ] as Stage8CompletionChecklistItem[]
            }
            onJumpToStage={handleJumpToStage}
            cdssCompletedCount={Math.max(
              restoredAiInteractions.length,
              currentParticipant?.cdssCompletedAt || currentParticipant?.completed
                ? simCases.length
                : 0
            )}
            cdssTotalCount={simCases.length || 5}
            vignettesCompletedCount={Math.max(
              restoredVignetteAnswers.length,
              currentParticipant?.vignettesCompletedAt || currentParticipant?.completed
                ? postAiCases.length
                : 0
            )}
            vignettesTotalCount={postAiCases.length || 6}
            onRepeatStudyFlow={() => {
              if (!selfWithdrawLockRef.current && !hasSelfWithdrawn) {
                setStage(1);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
            onCompleteReturnToLogin={() => void handleFinishAndReturnToLogin()}
            protocolNumber={settings.protocolNumber}
          />
        )}
      </main>
    </div>
  );
};
