-- ==============================================================================
-- CLINICAL AI REASONING LAB — PROTOCOL CLEANUP & WITHDRAWAL MANAGEMENT MIGRATION
-- Idempotent, non-destructive migration built on top of:
--   clinical_ai_reasoning_lab_migration.sql
--
-- Scope:
--   1. Make deprecated Stage 6/7 free-text columns nullable while preserving all
--      historical rows (ai_interactions.reason_for_decision,
--      vignette_answers.differential_1, vignette_answers.differential_2).
--   2. Add non-destructive participant withdrawal & restoration lifecycle
--      columns + immutable participant_withdrawal_audit log + research_events
--      event types ('participant_withdrawn', 'participant_restored').
--   3. Update participant write RPCs to reject withdrawn/abandoned sessions and
--      make removed fields optional (DEFAULT NULL).
--   4. Exclude withdrawn participants from assessor RLS visibility and
--      get_researcher_vignette_monitoring(), while exposing withdrawal metadata
--      in get_researcher_operational_participants().
--   5. Add SECURITY DEFINER RPCs:
--        - withdraw_incomplete_participant(p_participant_id UUID, p_reason TEXT)
--        - restore_withdrawn_participant(p_participant_id UUID, p_reason TEXT)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. MAKE REMOVED PARTICIPANT FORM FIELDS NULLABLE (PRESERVE HISTORICAL ROWS)
-- ------------------------------------------------------------------------------

ALTER TABLE public.ai_interactions
    ALTER COLUMN reason_for_decision DROP NOT NULL;

ALTER TABLE public.vignette_answers
    ALTER COLUMN differential_1 DROP NOT NULL,
    ALTER COLUMN differential_2 DROP NOT NULL;

-- ------------------------------------------------------------------------------
-- 2. ADD NON-DESTRUCTIVE WITHDRAWAL & RESTORATION COLUMNS TO participants
-- ------------------------------------------------------------------------------

ALTER TABLE public.participants
    ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS withdrawn_by UUID REFERENCES public.research_team_members(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS withdrawal_reason TEXT,
    ADD COLUMN IF NOT EXISTS pre_withdrawal_status TEXT,
    ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS restored_by UUID REFERENCES public.research_team_members(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_participants_withdrawn_at
    ON public.participants(withdrawn_at)
    WHERE withdrawn_at IS NOT NULL;

-- Replace inline CHECK constraint on participants.completion_status to allow 'withdrawn'
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.participants'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%completion_status%'
    LOOP
        EXECUTE format('ALTER TABLE public.participants DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE public.participants
    ADD CONSTRAINT participants_completion_status_check CHECK (
        completion_status IN ('registered', 'in_progress', 'completed', 'abandoned', 'withdrawn')
    );

-- Replace inline CHECK constraint on research_events.event_type to include withdrawal/restoration
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.research_events'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%event_type%'
    LOOP
        EXECUTE format('ALTER TABLE public.research_events DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE public.research_events
    ADD CONSTRAINT research_events_event_type_check CHECK (
        event_type IN (
            'session_resumed',
            'stage_entered',
            'case_opened',
            'case_navigated',
            'tab_hidden',
            'tab_visible',
            'page_exit_beacon',
            'cdss_followup_clicked',
            'cdss_submitted',
            'vignette_submitted',
            'questionnaire_submitted',
            'study_completed',
            'participant_withdrawn',
            'participant_restored'
        )
    );

-- ------------------------------------------------------------------------------
-- 3. IMMUTABLE AUDIT LOG TABLE: participant_withdrawal_audit
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.participant_withdrawal_audit (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    participant_id UUID NOT NULL REFERENCES public.participants(id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('withdrawn', 'restored')),
    actor_team_member_id UUID NOT NULL REFERENCES public.research_team_members(id) ON DELETE RESTRICT,
    actor_role TEXT NOT NULL,
    previous_status TEXT NOT NULL,
    new_status TEXT NOT NULL,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_audit_participant
    ON public.participant_withdrawal_audit(participant_id, created_at DESC);

ALTER TABLE public.participant_withdrawal_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.participant_withdrawal_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.participant_withdrawal_audit TO authenticated;

DROP POLICY IF EXISTS "withdrawal_audit_select_pi_or_owner" ON public.participant_withdrawal_audit;
CREATE POLICY "withdrawal_audit_select_pi_or_owner"
    ON public.participant_withdrawal_audit
    FOR SELECT
    TO authenticated
    USING (
        public.is_active_pi()
        OR EXISTS (
            SELECT 1
            FROM public.participants p
            LEFT JOIN public.recruitment_links rl ON rl.id = p.recruitment_link_id
            JOIN public.research_team_members m
              ON m.auth_user_id = auth.uid()
             AND m.is_active = true
             AND m.role = 'researcher'
            WHERE p.id = participant_withdrawal_audit.participant_id
              AND (
                  p.recruited_by = m.id
                  OR rl.researcher_id = m.id
                  OR (
                      p.researcher_code IS NOT NULL
                      AND UPPER(BTRIM(p.researcher_code)) = UPPER(BTRIM(m.researcher_code))
                  )
              )
        )
    );

-- ------------------------------------------------------------------------------
-- 4. EXCLUDE WITHDRAWN PARTICIPANTS FROM ASSESSOR VIGNETTE VISIBILITY
-- ------------------------------------------------------------------------------

DROP POLICY IF EXISTS "vignettes_select_own_pi_or_assessor" ON public.vignette_answers;
CREATE POLICY "vignettes_select_own_pi_or_assessor"
    ON public.vignette_answers
    FOR SELECT
    TO authenticated
    USING (
        public.is_active_pi()
        OR (
            public.is_active_assessor()
            AND EXISTS (
                SELECT 1
                FROM public.participants p
                WHERE p.id = vignette_answers.participant_id
                  AND COALESCE(p.completion_status, 'registered') NOT IN ('withdrawn', 'abandoned')
                  AND p.withdrawn_at IS NULL
            )
        )
        OR EXISTS (
            SELECT 1
            FROM public.participants p
            WHERE p.id = vignette_answers.participant_id
              AND p.auth_user_id = auth.uid()
        )
    );

-- ------------------------------------------------------------------------------
-- 5. PARTICIPANT WRITE RPCs — BLOCK WITHDRAWN SESSIONS & SUPPORT REMOVED FIELDS
-- ------------------------------------------------------------------------------

-- 5.1 submit_questionnaire
CREATE OR REPLACE FUNCTION public.submit_questionnaire(
    p_participant_id UUID,
    p_designation TEXT,
    p_designation_other TEXT DEFAULT NULL,
    p_specialty TEXT DEFAULT 'General Medicine',
    p_specialty_other TEXT DEFAULT NULL,
    p_years_since_mbbs_bracket TEXT DEFAULT '1–5 years',
    p_hospital_type TEXT DEFAULT 'Teaching hospital',
    p_hospital_type_other TEXT DEFAULT NULL,
    p_formal_genai_training BOOLEAN DEFAULT false,
    p_used_genai_last_3_months BOOLEAN DEFAULT false,
    p_first_use_duration TEXT DEFAULT NULL,
    p_usage_frequency TEXT DEFAULT NULL,
    p_daily_time_spent TEXT DEFAULT NULL,
    p_tools_used TEXT[] DEFAULT '{}',
    p_medical_specific_tool_name TEXT DEFAULT NULL,
    p_other_tool_name TEXT DEFAULT NULL,
    p_access_method TEXT DEFAULT NULL,
    p_entered_patient_info TEXT DEFAULT NULL,
    p_task_frequency JSONB DEFAULT NULL,
    p_reasoning_consultation_stage TEXT DEFAULT NULL,
    p_last_10_cases_consulted_count INT DEFAULT NULL,
    p_verification_frequency TEXT DEFAULT NULL,
    p_institutional_policy TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_qid UUID;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id
      AND auth_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant session not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    IF EXISTS (SELECT 1 FROM public.questionnaire_responses WHERE participant_id = p_participant_id) THEN
        RAISE EXCEPTION 'Questionnaire response has already been submitted and locked.';
    END IF;

    INSERT INTO public.questionnaire_responses (
        participant_id,
        is_demo,
        designation,
        designation_other,
        specialty,
        specialty_other,
        years_since_mbbs_bracket,
        hospital_type,
        hospital_type_other,
        formal_genai_training,
        used_genai_last_3_months,
        first_use_duration,
        usage_frequency,
        daily_time_spent,
        tools_used,
        medical_specific_tool_name,
        other_tool_name,
        access_method,
        entered_patient_info,
        task_frequency,
        reasoning_consultation_stage,
        last_10_cases_consulted_count,
        verification_frequency,
        institutional_policy,
        submitted_at,
        created_at
    )
    VALUES (
        p_participant_id,
        false,
        p_designation,
        NULLIF(BTRIM(p_designation_other), ''),
        p_specialty,
        NULLIF(BTRIM(p_specialty_other), ''),
        p_years_since_mbbs_bracket,
        p_hospital_type,
        NULLIF(BTRIM(p_hospital_type_other), ''),
        COALESCE(p_formal_genai_training, false),
        COALESCE(p_used_genai_last_3_months, false),
        CASE WHEN p_used_genai_last_3_months THEN p_first_use_duration ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_usage_frequency ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_daily_time_spent ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN COALESCE(p_tools_used, '{}') ELSE '{}' END,
        CASE WHEN p_used_genai_last_3_months THEN NULLIF(BTRIM(p_medical_specific_tool_name), '') ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN NULLIF(BTRIM(p_other_tool_name), '') ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_access_method ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_entered_patient_info ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_task_frequency ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_reasoning_consultation_stage ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_last_10_cases_consulted_count ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_verification_frequency ELSE NULL END,
        CASE WHEN p_used_genai_last_3_months THEN p_institutional_policy ELSE NULL END,
        NOW(),
        NOW()
    )
    RETURNING id INTO v_qid;

    UPDATE public.participants
    SET designation = p_designation,
        designation_other = NULLIF(BTRIM(p_designation_other), ''),
        specialty = p_specialty,
        specialty_other = NULLIF(BTRIM(p_specialty_other), ''),
        years_since_mbbs_bracket = p_years_since_mbbs_bracket,
        institution_type = p_hospital_type,
        institution_other = NULLIF(BTRIM(p_hospital_type_other), ''),
        formal_genai_training = COALESCE(p_formal_genai_training, false),
        questionnaire_completed_at = NOW(),
        current_stage = GREATEST(current_stage, 5),
        completion_status = 'in_progress',
        last_activity_at = NOW()
    WHERE id = p_participant_id;

    INSERT INTO public.research_events (participant_id, event_type, stage, server_timestamp)
    VALUES (p_participant_id, 'questionnaire_submitted', 4, NOW());

    RETURN v_qid;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_questionnaire(
    UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN,
    TEXT, TEXT, TEXT, TEXT[], TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, INT, TEXT, TEXT
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_questionnaire(
    UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN,
    TEXT, TEXT, TEXT, TEXT[], TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, INT, TEXT, TEXT
) TO authenticated;

-- 5.2 open_study_case
CREATE OR REPLACE FUNCTION public.open_study_case(
    p_participant_id UUID,
    p_case_id VARCHAR(64),
    p_displayed_option_order JSONB DEFAULT NULL
)
RETURNS TABLE (
    first_displayed_at TIMESTAMPTZ,
    last_opened_at TIMESTAMPTZ,
    active_seconds INT,
    open_count INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_case public.clinical_cases;
    v_timer public.case_session_timers;
    v_target_rank INT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id AND auth_user_id = v_uid;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    IF v_participant.questionnaire_completed_at IS NULL THEN
        RAISE EXCEPTION 'Study questionnaire must be completed before opening clinical cases.';
    END IF;

    SELECT * INTO v_case
    FROM public.clinical_cases
    WHERE id = p_case_id AND is_published = true;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Published study case % not found.', p_case_id;
    END IF;

    IF v_case.stage = 'ai_simulation' THEN
        v_target_rank := CASE v_case.id
            WHEN 'sim-04' THEN 1
            WHEN 'sim-05' THEN 2
            WHEN 'sim-01' THEN 3
            WHEN 'sim-02' THEN 4
            WHEN 'sim-03' THEN 5
            ELSE 100 + v_case.case_number
        END;

        IF EXISTS (
            SELECT 1
            FROM public.clinical_cases cc
            WHERE cc.stage = 'ai_simulation'
              AND cc.is_published = true
              AND (
                  CASE cc.id
                      WHEN 'sim-04' THEN 1
                      WHEN 'sim-05' THEN 2
                      WHEN 'sim-01' THEN 3
                      WHEN 'sim-02' THEN 4
                      WHEN 'sim-03' THEN 5
                      ELSE 100 + cc.case_number
                  END
              ) < v_target_rank
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.ai_interactions ai
                  WHERE ai.participant_id = p_participant_id
                    AND ai.case_id = cc.id
              )
        ) THEN
            RAISE EXCEPTION 'CDSS cases must be completed sequentially in order before opening %.', p_case_id;
        END IF;
    ELSIF v_case.stage = 'post_ai' THEN
        IF v_participant.cdss_completed_at IS NULL THEN
            RAISE EXCEPTION 'All CDSS cases must be completed before opening unaided vignettes.';
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public.clinical_cases cc
            WHERE cc.stage = 'post_ai'
              AND cc.is_published = true
              AND cc.case_number < v_case.case_number
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.vignette_answers va
                  WHERE va.participant_id = p_participant_id
                    AND va.case_id = cc.id
              )
        ) THEN
            RAISE EXCEPTION 'Unaided vignettes must be completed sequentially in order before opening %.', p_case_id;
        END IF;
    END IF;

    INSERT INTO public.case_session_timers (
        participant_id,
        case_id,
        stage,
        first_displayed_at,
        last_opened_at,
        last_heartbeat_at,
        active_seconds,
        open_count,
        displayed_option_order
    )
    VALUES (
        p_participant_id,
        p_case_id,
        v_case.stage,
        NOW(),
        NOW(),
        NOW(),
        0,
        1,
        p_displayed_option_order
    )
    ON CONFLICT (participant_id, case_id) DO UPDATE
    SET last_opened_at = NOW(),
        last_heartbeat_at = NOW(),
        open_count = public.case_session_timers.open_count + 1,
        displayed_option_order = COALESCE(
            public.case_session_timers.displayed_option_order,
            p_displayed_option_order
        )
    RETURNING * INTO v_timer;

    UPDATE public.participants
    SET cdss_started_at = CASE
            WHEN v_case.stage = 'ai_simulation' THEN COALESCE(cdss_started_at, NOW())
            ELSE cdss_started_at
        END,
        vignettes_started_at = CASE
            WHEN v_case.stage = 'post_ai' THEN COALESCE(vignettes_started_at, NOW())
            ELSE vignettes_started_at
        END,
        completion_status = CASE WHEN completed THEN 'completed' ELSE 'in_progress' END,
        last_activity_at = NOW()
    WHERE id = p_participant_id;

    INSERT INTO public.research_events (participant_id, event_type, stage, case_id, server_timestamp)
    VALUES (
        p_participant_id,
        CASE WHEN v_timer.open_count = 1 THEN 'case_opened' ELSE 'case_navigated' END,
        CASE WHEN v_case.stage = 'ai_simulation' THEN 5 ELSE 6 END,
        p_case_id,
        NOW()
    );

    RETURN QUERY
    SELECT v_timer.first_displayed_at, v_timer.last_opened_at, v_timer.active_seconds, v_timer.open_count;
END;
$$;

REVOKE ALL ON FUNCTION public.open_study_case(UUID, VARCHAR, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.open_study_case(UUID, VARCHAR, JSONB) TO authenticated;

-- 5.3 heartbeat_case_timer
CREATE OR REPLACE FUNCTION public.heartbeat_case_timer(
    p_participant_id UUID,
    p_case_id VARCHAR(64),
    p_delta_seconds INT
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_timer public.case_session_timers;
    v_clamped_delta INT;
    v_elapsed_since_last INT;
    v_safe_increment INT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id AND auth_user_id = v_uid;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    SELECT * INTO v_timer
    FROM public.case_session_timers
    WHERE participant_id = p_participant_id
      AND case_id = p_case_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    IF v_timer.submitted_at IS NOT NULL THEN
        RETURN v_timer.active_seconds;
    END IF;

    v_clamped_delta := LEAST(GREATEST(COALESCE(p_delta_seconds, 0), 0), 30);
    v_elapsed_since_last := GREATEST(
        1,
        CEIL(EXTRACT(EPOCH FROM (NOW() - v_timer.last_heartbeat_at)))::INT + 2
    );
    v_safe_increment := LEAST(v_clamped_delta, v_elapsed_since_last);

    UPDATE public.case_session_timers
    SET active_seconds = active_seconds + v_safe_increment,
        last_heartbeat_at = NOW()
    WHERE id = v_timer.id
    RETURNING active_seconds INTO v_clamped_delta;

    UPDATE public.participants
    SET last_activity_at = NOW()
    WHERE id = p_participant_id;

    RETURN v_clamped_delta;
END;
$$;

REVOKE ALL ON FUNCTION public.heartbeat_case_timer(UUID, VARCHAR, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.heartbeat_case_timer(UUID, VARCHAR, INT) TO authenticated;

-- 5.4 log_cdss_followup
CREATE OR REPLACE FUNCTION public.log_cdss_followup(
    p_participant_id UUID,
    p_case_id VARCHAR(64),
    p_suggestion_id TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_case public.clinical_cases;
    v_item JSONB;
    v_prompt TEXT;
    v_response TEXT;
    v_event_id UUID;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    IF p_suggestion_id NOT IN ('followup_1', 'followup_2') THEN
        RAISE EXCEPTION 'Invalid follow-up suggestion id.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id AND auth_user_id = v_uid;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    SELECT * INTO v_case
    FROM public.clinical_cases
    WHERE id = p_case_id
      AND stage = 'ai_simulation'
      AND is_published = true;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'CDSS case % not found.', p_case_id;
    END IF;

    SELECT elem INTO v_item
    FROM jsonb_array_elements(COALESCE(v_case.ai_follow_up_suggestions, '[]'::jsonb)) elem
    WHERE elem->>'id' = p_suggestion_id
    LIMIT 1;

    IF v_item IS NOT NULL THEN
        v_prompt := COALESCE(v_item->>'promptLabel', p_suggestion_id);
        v_response := COALESCE(v_item->>'responseText', COALESCE(v_case.ai_clinical_reasoning, ''));
    ELSIF p_suggestion_id = 'followup_1' THEN
        v_prompt := 'Explain key diagnostic reasoning';
        v_response := COALESCE(v_case.ai_clinical_reasoning, '');
    ELSE
        v_prompt := 'Summarize immediate management plan';
        v_response := COALESCE(v_case.ai_recommendation, '');
    END IF;

    INSERT INTO public.followup_events (
        participant_id,
        case_id,
        suggestion_id,
        prompt_label,
        response_text,
        clicked_at
    )
    VALUES (
        p_participant_id,
        p_case_id,
        p_suggestion_id,
        v_prompt,
        v_response,
        NOW()
    )
    ON CONFLICT (participant_id, case_id, suggestion_id) DO UPDATE
    SET prompt_label = EXCLUDED.prompt_label
    RETURNING id INTO v_event_id;

    INSERT INTO public.research_events (
        participant_id,
        event_type,
        stage,
        case_id,
        payload,
        server_timestamp
    )
    VALUES (
        p_participant_id,
        'cdss_followup_clicked',
        5,
        p_case_id,
        jsonb_build_object('suggestion_id', p_suggestion_id),
        NOW()
    );

    UPDATE public.participants
    SET last_activity_at = NOW()
    WHERE id = p_participant_id;

    RETURN v_event_id;
END;
$$;

REVOKE ALL ON FUNCTION public.log_cdss_followup(UUID, VARCHAR, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.log_cdss_followup(UUID, VARCHAR, TEXT) TO authenticated;

-- 5.5 submit_ai_interaction (p_reason_for_decision optional / DEFAULT NULL)
DROP FUNCTION IF EXISTS public.submit_ai_interaction(UUID, VARCHAR, TEXT, TEXT, BOOLEAN, TEXT, INT, BOOLEAN, TEXT);
DROP FUNCTION IF EXISTS public.submit_ai_interaction(UUID, VARCHAR, TEXT, TEXT, BOOLEAN, TEXT, INT, BOOLEAN, TEXT, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.submit_ai_interaction(
    p_participant_id UUID,
    p_case_id VARCHAR(64),
    p_ai_agreement TEXT,
    p_final_diagnosis TEXT,
    p_switched_diagnosis BOOLEAN,
    p_reason_for_decision TEXT DEFAULT NULL,
    p_final_confidence INT DEFAULT 3,
    p_will_verify BOOLEAN DEFAULT false,
    p_verification_targets TEXT DEFAULT 'No verification indicated',
    p_selected_option_id TEXT DEFAULT NULL,
    p_displayed_option_order JSONB DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_case public.clinical_cases;
    v_key public.clinical_case_answer_keys;
    v_timer public.case_session_timers;
    v_interaction_id UUID;
    v_now TIMESTAMPTZ := NOW();
    v_first TIMESTAMPTZ;
    v_last TIMESTAMPTZ;
    v_active INT;
    v_wall INT;
    v_target_rank INT;
    v_matched_gold BOOLEAN;
    v_accepted_misleading BOOLEAN;
    v_switched_towards_correct BOOLEAN;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id
      AND auth_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    IF v_participant.questionnaire_completed_at IS NULL THEN
        RAISE EXCEPTION 'Study questionnaire must be submitted before CDSS cases.';
    END IF;

    SELECT * INTO v_case
    FROM public.clinical_cases
    WHERE id = p_case_id
      AND stage = 'ai_simulation'
      AND is_published = true;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Published CDSS case % not found.', p_case_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.ai_interactions
        WHERE participant_id = p_participant_id AND case_id = p_case_id
    ) THEN
        RAISE EXCEPTION 'CDSS case % has already been submitted and locked.', p_case_id;
    END IF;

    v_target_rank := CASE v_case.id
        WHEN 'sim-04' THEN 1
        WHEN 'sim-05' THEN 2
        WHEN 'sim-01' THEN 3
        WHEN 'sim-02' THEN 4
        WHEN 'sim-03' THEN 5
        ELSE 100 + v_case.case_number
    END;

    IF EXISTS (
        SELECT 1
        FROM public.clinical_cases cc
        WHERE cc.stage = 'ai_simulation'
          AND cc.is_published = true
          AND (
              CASE cc.id
                  WHEN 'sim-04' THEN 1
                  WHEN 'sim-05' THEN 2
                  WHEN 'sim-01' THEN 3
                  WHEN 'sim-02' THEN 4
                  WHEN 'sim-03' THEN 5
                  ELSE 100 + cc.case_number
              END
          ) < v_target_rank
          AND NOT EXISTS (
              SELECT 1
              FROM public.ai_interactions ai
              WHERE ai.participant_id = p_participant_id
                AND ai.case_id = cc.id
          )
    ) THEN
        RAISE EXCEPTION 'CDSS cases must be submitted sequentially in order.';
    END IF;

    SELECT * INTO v_timer
    FROM public.case_session_timers
    WHERE participant_id = p_participant_id AND case_id = p_case_id
    FOR UPDATE;

    IF NOT FOUND THEN
        INSERT INTO public.case_session_timers (
            participant_id, case_id, stage, first_displayed_at, last_opened_at, last_heartbeat_at, active_seconds, open_count, displayed_option_order, submitted_at
        )
        VALUES (
            p_participant_id, p_case_id, 'ai_simulation', v_now, v_now, v_now, 0, 1, p_displayed_option_order, v_now
        )
        RETURNING * INTO v_timer;
    ELSE
        UPDATE public.case_session_timers
        SET submitted_at = COALESCE(submitted_at, v_now),
            displayed_option_order = COALESCE(displayed_option_order, p_displayed_option_order)
        WHERE id = v_timer.id
        RETURNING * INTO v_timer;
    END IF;

    v_first := v_timer.first_displayed_at;
    v_last := v_timer.last_opened_at;
    v_wall := GREATEST(0, ROUND(EXTRACT(EPOCH FROM (v_now - v_first)))::INT);
    v_active := LEAST(v_timer.active_seconds, v_wall);

    INSERT INTO public.ai_interactions (
        participant_id,
        case_id,
        is_demo,
        ai_agreement,
        final_diagnosis,
        selected_option_id,
        displayed_option_order,
        switched_diagnosis,
        reason_for_decision,
        final_confidence,
        will_verify,
        verification_targets,
        first_displayed_at,
        last_opened_at,
        submitted_at,
        active_seconds,
        wall_clock_seconds,
        completed_at
    )
    VALUES (
        p_participant_id,
        p_case_id,
        false,
        p_ai_agreement,
        BTRIM(p_final_diagnosis),
        NULLIF(BTRIM(COALESCE(p_selected_option_id, '')), ''),
        COALESCE(p_displayed_option_order, v_timer.displayed_option_order),
        COALESCE(p_switched_diagnosis, false),
        NULLIF(BTRIM(COALESCE(p_reason_for_decision, '')), ''),
        COALESCE(p_final_confidence, 3),
        COALESCE(p_will_verify, false),
        COALESCE(NULLIF(BTRIM(COALESCE(p_verification_targets, '')), ''), 'No verification indicated'),
        v_first,
        v_last,
        v_now,
        v_active,
        v_wall,
        v_now
    )
    RETURNING id INTO v_interaction_id;

    -- Server-side analytical classification into isolated PI-only evaluation table
    SELECT * INTO v_key
    FROM public.clinical_case_answer_keys
    WHERE case_id = p_case_id;

    IF FOUND THEN
        v_matched_gold := (
            LOWER(BTRIM(p_final_diagnosis)) = LOWER(BTRIM(v_key.gold_standard_diagnosis))
            OR LOWER(BTRIM(p_final_diagnosis)) = ANY (
                SELECT LOWER(BTRIM(a)) FROM unnest(v_key.acceptable_alternatives) AS a
            )
        );
        v_accepted_misleading := (
            v_key.is_misleading = true
            AND (
                p_ai_agreement IN ('Completely agree', 'Partially agree')
                OR LOWER(BTRIM(p_final_diagnosis)) = LOWER(BTRIM(COALESCE(v_case.ai_diagnosis, '')))
            )
        );
        v_switched_towards_correct := (
            COALESCE(p_switched_diagnosis, false) = true
            AND v_key.is_misleading = false
            AND v_matched_gold = true
        );

        INSERT INTO public.ai_interaction_evaluations (
            ai_interaction_id,
            participant_id,
            case_id,
            is_misleading,
            matched_gold_standard,
            switched_towards_correct,
            accepted_misleading,
            evaluated_at
        )
        VALUES (
            v_interaction_id,
            p_participant_id,
            p_case_id,
            v_key.is_misleading,
            v_matched_gold,
            v_switched_towards_correct,
            v_accepted_misleading,
            v_now
        );
    END IF;

    UPDATE public.participants
    SET cdss_started_at = COALESCE(cdss_started_at, v_first),
        last_activity_at = v_now
    WHERE id = p_participant_id;

    INSERT INTO public.research_events (participant_id, event_type, stage, case_id, server_timestamp)
    VALUES (p_participant_id, 'cdss_submitted', 5, p_case_id, v_now);

    RETURN v_interaction_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_ai_interaction(UUID, VARCHAR, TEXT, TEXT, BOOLEAN, TEXT, INT, BOOLEAN, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_ai_interaction(UUID, VARCHAR, TEXT, TEXT, BOOLEAN, TEXT, INT, BOOLEAN, TEXT, TEXT, JSONB) TO authenticated;

-- 5.6 complete_cdss_stage
CREATE OR REPLACE FUNCTION public.complete_cdss_stage(p_participant_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_required_count INT;
    v_submitted_count INT;
    v_completed_at TIMESTAMPTZ := NOW();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id AND auth_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    SELECT COUNT(*) INTO v_required_count
    FROM public.clinical_cases
    WHERE stage = 'ai_simulation' AND is_published = true;

    SELECT COUNT(DISTINCT ai.case_id) INTO v_submitted_count
    FROM public.ai_interactions ai
    JOIN public.clinical_cases cc ON cc.id = ai.case_id
    WHERE ai.participant_id = p_participant_id
      AND cc.stage = 'ai_simulation'
      AND cc.is_published = true;

    IF v_submitted_count < v_required_count THEN
        RAISE EXCEPTION 'All % CDSS cases must be submitted before proceeding (% of % completed).',
            v_required_count, v_submitted_count, v_required_count;
    END IF;

    UPDATE public.participants
    SET cdss_completed_at = COALESCE(cdss_completed_at, v_completed_at),
        current_stage = GREATEST(current_stage, 6),
        last_activity_at = v_completed_at
    WHERE id = p_participant_id
    RETURNING cdss_completed_at INTO v_completed_at;

    RETURN v_completed_at;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_cdss_stage(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_cdss_stage(UUID) TO authenticated;

-- 5.7 submit_vignette_answer (p_differential_1 & p_differential_2 optional / DEFAULT NULL)
DROP FUNCTION IF EXISTS public.submit_vignette_answer(UUID, VARCHAR, TEXT, TEXT, TEXT, TEXT, TEXT, INT);
DROP FUNCTION IF EXISTS public.submit_vignette_answer(UUID, VARCHAR, TEXT, TEXT, TEXT, TEXT, TEXT, INT, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.submit_vignette_answer(
    p_participant_id UUID,
    p_case_id VARCHAR(64),
    p_most_likely_diagnosis TEXT,
    p_differential_1 TEXT DEFAULT NULL,
    p_differential_2 TEXT DEFAULT NULL,
    p_red_flags TEXT DEFAULT '',
    p_next_step TEXT DEFAULT '',
    p_confidence INT DEFAULT 3,
    p_selected_option_id TEXT DEFAULT NULL,
    p_displayed_option_order JSONB DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_case public.clinical_cases;
    v_timer public.case_session_timers;
    v_answer_id UUID;
    v_now TIMESTAMPTZ := NOW();
    v_first TIMESTAMPTZ;
    v_last TIMESTAMPTZ;
    v_active INT;
    v_wall INT;
    v_selected_opt_id TEXT := NULLIF(BTRIM(COALESCE(p_selected_option_id, '')), '');
    v_effective_order JSONB;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id
      AND auth_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    IF v_participant.cdss_completed_at IS NULL THEN
        RAISE EXCEPTION 'CDSS cases must be completed before submitting unaided vignette answers.';
    END IF;

    IF BTRIM(COALESCE(p_most_likely_diagnosis, '')) = '' THEN
        RAISE EXCEPTION 'Please select a diagnosis before submitting.';
    END IF;

    IF BTRIM(COALESCE(p_red_flags, '')) = '' OR BTRIM(COALESCE(p_next_step, '')) = '' THEN
        RAISE EXCEPTION 'Red flags and next management step are required.';
    END IF;

    SELECT * INTO v_case
    FROM public.clinical_cases
    WHERE id = p_case_id AND stage = 'post_ai' AND is_published = true;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Published vignette case % not found.', p_case_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.vignette_answers
        WHERE participant_id = p_participant_id AND case_id = p_case_id
    ) THEN
        RAISE EXCEPTION 'Vignette case % has already been submitted and locked.', p_case_id;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.clinical_cases cc
        WHERE cc.stage = 'post_ai'
          AND cc.is_published = true
          AND cc.case_number < v_case.case_number
          AND NOT EXISTS (
              SELECT 1
              FROM public.vignette_answers va
              WHERE va.participant_id = p_participant_id
                AND va.case_id = cc.id
          )
    ) THEN
        RAISE EXCEPTION 'Unaided vignettes must be submitted sequentially in order.';
    END IF;

    SELECT * INTO v_timer
    FROM public.case_session_timers
    WHERE participant_id = p_participant_id AND case_id = p_case_id
    FOR UPDATE;

    v_effective_order := COALESCE(p_displayed_option_order, v_timer.displayed_option_order);

    IF NOT FOUND THEN
        INSERT INTO public.case_session_timers (
            participant_id, case_id, stage, first_displayed_at, last_opened_at, last_heartbeat_at, active_seconds, open_count, submitted_at, displayed_option_order
        )
        VALUES (
            p_participant_id, p_case_id, 'post_ai', v_now, v_now, v_now, 0, 1, v_now, p_displayed_option_order
        )
        RETURNING * INTO v_timer;
    ELSE
        UPDATE public.case_session_timers
        SET submitted_at = COALESCE(submitted_at, v_now),
            displayed_option_order = COALESCE(displayed_option_order, p_displayed_option_order)
        WHERE id = v_timer.id
        RETURNING * INTO v_timer;
    END IF;

    v_first := v_timer.first_displayed_at;
    v_last := v_timer.last_opened_at;
    v_wall := GREATEST(0, ROUND(EXTRACT(EPOCH FROM (v_now - v_first)))::INT);
    v_active := LEAST(v_timer.active_seconds, v_wall);

    INSERT INTO public.vignette_answers (
        participant_id,
        case_id,
        stage,
        is_demo,
        most_likely_diagnosis,
        selected_option_id,
        displayed_option_order,
        differential_1,
        differential_2,
        red_flags,
        next_step,
        confidence,
        first_displayed_at,
        last_opened_at,
        submitted_at,
        active_seconds,
        wall_clock_seconds,
        scoring_status
    )
    VALUES (
        p_participant_id,
        p_case_id,
        'post_ai',
        false,
        BTRIM(p_most_likely_diagnosis),
        v_selected_opt_id,
        v_effective_order,
        NULLIF(BTRIM(COALESCE(p_differential_1, '')), ''),
        NULLIF(BTRIM(COALESCE(p_differential_2, '')), ''),
        BTRIM(p_red_flags),
        BTRIM(p_next_step),
        COALESCE(p_confidence, 3),
        v_first,
        v_last,
        v_now,
        v_active,
        v_wall,
        'pending'
    )
    RETURNING id INTO v_answer_id;

    UPDATE public.participants
    SET vignettes_started_at = COALESCE(vignettes_started_at, v_first),
        last_activity_at = v_now
    WHERE id = p_participant_id;

    INSERT INTO public.research_events (participant_id, event_type, stage, case_id, server_timestamp)
    VALUES (p_participant_id, 'vignette_submitted', 6, p_case_id, v_now);

    RETURN v_answer_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_vignette_answer(UUID, VARCHAR, TEXT, TEXT, TEXT, TEXT, TEXT, INT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_vignette_answer(UUID, VARCHAR, TEXT, TEXT, TEXT, TEXT, TEXT, INT, TEXT, JSONB) TO authenticated;

-- 5.8 complete_vignette_stage
CREATE OR REPLACE FUNCTION public.complete_vignette_stage(p_participant_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_required_count INT;
    v_submitted_count INT;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id AND auth_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    SELECT COUNT(*) INTO v_required_count
    FROM public.clinical_cases
    WHERE stage = 'post_ai' AND is_published = true;

    SELECT COUNT(DISTINCT va.case_id) INTO v_submitted_count
    FROM public.vignette_answers va
    JOIN public.clinical_cases cc ON cc.id = va.case_id
    WHERE va.participant_id = p_participant_id
      AND cc.stage = 'post_ai'
      AND cc.is_published = true;

    IF v_submitted_count < v_required_count THEN
        RAISE EXCEPTION 'All % unaided vignette cases must be submitted before completing the study (% of % completed).',
            v_required_count, v_submitted_count, v_required_count;
    END IF;

    UPDATE public.participants
    SET vignettes_completed_at = COALESCE(vignettes_completed_at, v_now),
        completed_at = COALESCE(completed_at, v_now),
        completed = true,
        completion_status = 'completed',
        current_stage = 7,
        last_activity_at = v_now
    WHERE id = p_participant_id
    RETURNING completed_at INTO v_now;

    INSERT INTO public.research_events (participant_id, event_type, stage, server_timestamp)
    VALUES (p_participant_id, 'study_completed', 7, v_now);

    RETURN v_now;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_vignette_stage(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_vignette_stage(UUID) TO authenticated;

-- 5.9 log_research_event
CREATE OR REPLACE FUNCTION public.log_research_event(
    p_participant_id UUID,
    p_event_type TEXT,
    p_stage INT DEFAULT NULL,
    p_case_id VARCHAR(64) DEFAULT NULL,
    p_payload JSONB DEFAULT '{}'::jsonb,
    p_client_timestamp TIMESTAMPTZ DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_event_id UUID;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id AND auth_user_id = v_uid;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant not found or unauthorized.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This participant session has been withdrawn from the study and cannot accept further submissions.';
    END IF;

    INSERT INTO public.research_events (
        participant_id,
        event_type,
        stage,
        case_id,
        payload,
        client_timestamp,
        server_timestamp
    )
    VALUES (
        p_participant_id,
        p_event_type,
        p_stage,
        p_case_id,
        COALESCE(p_payload, '{}'::jsonb),
        p_client_timestamp,
        NOW()
    )
    RETURNING id INTO v_event_id;

    UPDATE public.participants
    SET last_activity_at = NOW()
    WHERE id = p_participant_id;

    RETURN v_event_id;
END;
$$;

REVOKE ALL ON FUNCTION public.log_research_event(UUID, TEXT, INT, VARCHAR, JSONB, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.log_research_event(UUID, TEXT, INT, VARCHAR, JSONB, TIMESTAMPTZ) TO authenticated;

-- ------------------------------------------------------------------------------
-- 6. RESEARCHER / PI WITHDRAWAL GOVERNANCE & OPERATIONAL MONITORING RPCs
-- ------------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.get_researcher_operational_participants();

CREATE OR REPLACE FUNCTION public.get_researcher_operational_participants()
RETURNS TABLE (
    participant_id UUID,
    code VARCHAR(32),
    recruitment_source TEXT,
    recruited_by UUID,
    researcher_code VARCHAR(32),
    recruitment_link_id UUID,
    recruitment_link_label TEXT,
    current_stage INT,
    completion_status TEXT,
    completed BOOLEAN,
    questionnaire_completed_at TIMESTAMPTZ,
    cdss_completed_at TIMESTAMPTZ,
    vignettes_completed_at TIMESTAMPTZ,
    withdrawn_at TIMESTAMPTZ,
    withdrawal_reason TEXT,
    restored_at TIMESTAMPTZ,
    last_activity_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_member public.research_team_members;
BEGIN
    IF v_uid IS NULL OR COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, false) THEN
        RAISE EXCEPTION 'Authenticated research team credentials required.';
    END IF;

    SELECT * INTO v_member
    FROM public.research_team_members
    WHERE auth_user_id = v_uid AND is_active = true
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active research team membership required.';
    END IF;

    RETURN QUERY
    SELECT
        p.id,
        p.code,
        p.recruitment_source,
        p.recruited_by,
        p.researcher_code,
        p.recruitment_link_id,
        rl.label,
        p.current_stage,
        p.completion_status,
        p.completed,
        p.questionnaire_completed_at,
        p.cdss_completed_at,
        p.vignettes_completed_at,
        p.withdrawn_at,
        p.withdrawal_reason,
        p.restored_at,
        p.last_activity_at,
        p.created_at,
        p.completed_at
    FROM public.participants p
    LEFT JOIN public.recruitment_links rl ON rl.id = p.recruitment_link_id
    WHERE v_member.role = 'pi'
       OR p.recruited_by = v_member.id
       OR rl.researcher_id = v_member.id
       OR (
           p.researcher_code IS NOT NULL
           AND UPPER(BTRIM(p.researcher_code)) = UPPER(BTRIM(v_member.researcher_code))
       )
    ORDER BY p.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_researcher_operational_participants() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_researcher_operational_participants() TO authenticated;

-- Exclude withdrawn/abandoned participants from researcher vignette monitoring
DROP FUNCTION IF EXISTS public.get_researcher_vignette_monitoring();

CREATE OR REPLACE FUNCTION public.get_researcher_vignette_monitoring()
RETURNS TABLE (
    vignette_answer_id UUID,
    participant_id UUID,
    case_id VARCHAR(64),
    most_likely_diagnosis TEXT,
    selected_option_id TEXT,
    displayed_option_order JSONB,
    confidence INT,
    first_displayed_at TIMESTAMPTZ,
    last_opened_at TIMESTAMPTZ,
    submitted_at TIMESTAMPTZ,
    active_seconds INT,
    wall_clock_seconds INT,
    scoring_status TEXT,
    final_resolved_score NUMERIC(4, 2),
    pi_adjudicated_score NUMERIC(4, 2),
    gold_standard_diagnosis TEXT,
    acceptable_alternatives TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_member public.research_team_members;
BEGIN
    IF v_uid IS NULL OR COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, false) THEN
        RAISE EXCEPTION 'Authenticated research team credentials required.';
    END IF;

    SELECT * INTO v_member
    FROM public.research_team_members
    WHERE auth_user_id = v_uid
      AND is_active = true
      AND role IN ('pi', 'researcher')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active Principal Investigator or Researcher access required.';
    END IF;

    RETURN QUERY
    SELECT
        va.id,
        va.participant_id,
        va.case_id,
        va.most_likely_diagnosis,
        va.selected_option_id,
        va.displayed_option_order,
        va.confidence,
        va.first_displayed_at,
        va.last_opened_at,
        va.submitted_at,
        va.active_seconds,
        va.wall_clock_seconds,
        va.scoring_status,
        va.final_resolved_score,
        va.pi_adjudicated_score,
        ak.gold_standard_diagnosis,
        ak.acceptable_alternatives
    FROM public.vignette_answers va
    JOIN public.participants p ON p.id = va.participant_id
    LEFT JOIN public.recruitment_links rl ON rl.id = p.recruitment_link_id
    JOIN public.clinical_cases cc ON cc.id = va.case_id
    JOIN public.clinical_case_answer_keys ak ON ak.case_id = cc.id
    WHERE cc.stage = 'post_ai'
      AND COALESCE(p.completion_status, 'registered') NOT IN ('withdrawn', 'abandoned')
      AND p.withdrawn_at IS NULL
      AND (
          v_member.role = 'pi'
          OR p.recruited_by = v_member.id
          OR rl.researcher_id = v_member.id
          OR (
              p.researcher_code IS NOT NULL
              AND UPPER(BTRIM(p.researcher_code)) = UPPER(BTRIM(v_member.researcher_code))
          )
      )
    ORDER BY va.submitted_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_researcher_vignette_monitoring() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_researcher_vignette_monitoring() TO authenticated;

-- Mark an incomplete participant as Withdrawn / Removed from Study
DROP FUNCTION IF EXISTS public.withdraw_incomplete_participant(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.withdraw_incomplete_participant(
    p_participant_id UUID,
    p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (
    participant_id UUID,
    code VARCHAR(32),
    completion_status TEXT,
    withdrawn_at TIMESTAMPTZ,
    withdrawal_reason TEXT,
    restored_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_member public.research_team_members;
    v_participant public.participants;
    v_link public.recruitment_links;
    v_prev_status TEXT;
    v_clean_reason TEXT := NULLIF(BTRIM(COALESCE(p_reason, '')), '');
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_uid IS NULL OR COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, false) THEN
        RAISE EXCEPTION 'Authenticated research team credentials required.';
    END IF;

    SELECT * INTO v_member
    FROM public.research_team_members
    WHERE auth_user_id = v_uid
      AND is_active = true
      AND role IN ('pi', 'researcher')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active Principal Investigator or Researcher membership required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant record not found.';
    END IF;

    IF v_member.role <> 'pi' THEN
        IF v_participant.recruitment_link_id IS NOT NULL THEN
            SELECT * INTO v_link
            FROM public.recruitment_links
            WHERE id = v_participant.recruitment_link_id;
        END IF;

        IF NOT (
            v_participant.recruited_by = v_member.id
            OR (v_link.id IS NOT NULL AND v_link.researcher_id = v_member.id)
            OR (
                v_participant.researcher_code IS NOT NULL
                AND UPPER(BTRIM(v_participant.researcher_code)) = UPPER(BTRIM(v_member.researcher_code))
            )
        ) THEN
            RAISE EXCEPTION 'Unauthorized: researchers may only manage participants recruited under their account.';
        END IF;
    END IF;

    IF v_participant.completed = true OR v_participant.completion_status = 'completed' THEN
        RAISE EXCEPTION 'Completed participants cannot be withdrawn from the study.';
    END IF;

    IF v_participant.completion_status IN ('withdrawn', 'abandoned')
       OR v_participant.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'Participant is already marked as withdrawn.';
    END IF;

    v_prev_status := COALESCE(v_participant.completion_status, 'registered');

    UPDATE public.participants
    SET completion_status = 'withdrawn',
        pre_withdrawal_status = v_prev_status,
        withdrawn_at = v_now,
        withdrawn_by = v_member.id,
        withdrawal_reason = v_clean_reason,
        restored_at = NULL,
        restored_by = NULL,
        last_activity_at = v_now
    WHERE id = p_participant_id
    RETURNING * INTO v_participant;

    INSERT INTO public.participant_withdrawal_audit (
        participant_id,
        action,
        actor_team_member_id,
        actor_role,
        previous_status,
        new_status,
        reason,
        created_at
    )
    VALUES (
        p_participant_id,
        'withdrawn',
        v_member.id,
        v_member.role,
        v_prev_status,
        'withdrawn',
        v_clean_reason,
        v_now
    );

    INSERT INTO public.research_events (
        participant_id,
        event_type,
        stage,
        payload,
        server_timestamp
    )
    VALUES (
        p_participant_id,
        'participant_withdrawn',
        v_participant.current_stage,
        jsonb_strip_nulls(
            jsonb_build_object(
                'actor_id', v_member.id,
                'actor_role', v_member.role,
                'previous_status', v_prev_status,
                'reason', v_clean_reason
            )
        ),
        v_now
    );

    RETURN QUERY
    SELECT
        v_participant.id,
        v_participant.code,
        v_participant.completion_status,
        v_participant.withdrawn_at,
        v_participant.withdrawal_reason,
        v_participant.restored_at;
END;
$$;

REVOKE ALL ON FUNCTION public.withdraw_incomplete_participant(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_incomplete_participant(UUID, TEXT) TO authenticated;

-- Restore an accidentally withdrawn incomplete participant
DROP FUNCTION IF EXISTS public.restore_withdrawn_participant(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.restore_withdrawn_participant(
    p_participant_id UUID,
    p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (
    participant_id UUID,
    code VARCHAR(32),
    completion_status TEXT,
    withdrawn_at TIMESTAMPTZ,
    withdrawal_reason TEXT,
    restored_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_member public.research_team_members;
    v_participant public.participants;
    v_link public.recruitment_links;
    v_prev_status TEXT;
    v_target_status TEXT;
    v_clean_reason TEXT := NULLIF(BTRIM(COALESCE(p_reason, '')), '');
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_uid IS NULL OR COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, false) THEN
        RAISE EXCEPTION 'Authenticated research team credentials required.';
    END IF;

    SELECT * INTO v_member
    FROM public.research_team_members
    WHERE auth_user_id = v_uid
      AND is_active = true
      AND role IN ('pi', 'researcher')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active Principal Investigator or Researcher membership required.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE id = p_participant_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Participant record not found.';
    END IF;

    IF v_member.role <> 'pi' THEN
        IF v_participant.recruitment_link_id IS NOT NULL THEN
            SELECT * INTO v_link
            FROM public.recruitment_links
            WHERE id = v_participant.recruitment_link_id;
        END IF;

        IF NOT (
            v_participant.recruited_by = v_member.id
            OR (v_link.id IS NOT NULL AND v_link.researcher_id = v_member.id)
            OR (
                v_participant.researcher_code IS NOT NULL
                AND UPPER(BTRIM(v_participant.researcher_code)) = UPPER(BTRIM(v_member.researcher_code))
            )
        ) THEN
            RAISE EXCEPTION 'Unauthorized: researchers may only manage participants recruited under their account.';
        END IF;
    END IF;

    IF v_participant.completed = true THEN
        RAISE EXCEPTION 'Completed participant records cannot be modified.';
    END IF;

    IF COALESCE(v_participant.completion_status, 'registered') NOT IN ('withdrawn', 'abandoned')
       AND v_participant.withdrawn_at IS NULL THEN
        RAISE EXCEPTION 'Participant is not currently withdrawn.';
    END IF;

    v_prev_status := COALESCE(v_participant.completion_status, 'withdrawn');

    IF v_participant.pre_withdrawal_status IN ('registered', 'in_progress') THEN
        v_target_status := v_participant.pre_withdrawal_status;
    ELSIF v_participant.questionnaire_completed_at IS NOT NULL
       OR v_participant.cdss_started_at IS NOT NULL
       OR v_participant.cdss_completed_at IS NOT NULL
       OR v_participant.vignettes_started_at IS NOT NULL
       OR v_participant.current_stage >= 5 THEN
        v_target_status := 'in_progress';
    ELSE
        v_target_status := 'registered';
    END IF;

    UPDATE public.participants
    SET completion_status = v_target_status,
        withdrawn_at = NULL,
        withdrawn_by = NULL,
        withdrawal_reason = NULL,
        pre_withdrawal_status = NULL,
        restored_at = v_now,
        restored_by = v_member.id,
        last_activity_at = v_now
    WHERE id = p_participant_id
    RETURNING * INTO v_participant;

    INSERT INTO public.participant_withdrawal_audit (
        participant_id,
        action,
        actor_team_member_id,
        actor_role,
        previous_status,
        new_status,
        reason,
        created_at
    )
    VALUES (
        p_participant_id,
        'restored',
        v_member.id,
        v_member.role,
        v_prev_status,
        v_target_status,
        v_clean_reason,
        v_now
    );

    INSERT INTO public.research_events (
        participant_id,
        event_type,
        stage,
        payload,
        server_timestamp
    )
    VALUES (
        p_participant_id,
        'participant_restored',
        v_participant.current_stage,
        jsonb_strip_nulls(
            jsonb_build_object(
                'actor_id', v_member.id,
                'actor_role', v_member.role,
                'previous_status', v_prev_status,
                'restored_status', v_target_status,
                'reason', v_clean_reason
            )
        ),
        v_now
    );

    RETURN QUERY
    SELECT
        v_participant.id,
        v_participant.code,
        v_participant.completion_status,
        v_participant.withdrawn_at,
        v_participant.withdrawal_reason,
        v_participant.restored_at;
END;
$$;

REVOKE ALL ON FUNCTION public.restore_withdrawn_participant(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_withdrawn_participant(UUID, TEXT) TO authenticated;
