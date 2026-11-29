-- ==============================================================================
-- Clinical AI Reasoning Lab — Incremental Migration: Direct Supervised Attribution
-- Safe, idempotent migration (does NOT modify or delete existing participant rows)
-- ==============================================================================
-- Run this script in Supabase Dashboard -> SQL Editor.
-- It enables direct supervised enrollment attribution without a recruitment link:
--   1. Adds 'direct_supervised' to participants.recruitment_source & attribution_integrity
--   2. Creates public.supervised_handoffs table (server-only via SECURITY DEFINER RPCs)
--   3. Creates public.create_supervised_handoff() to capture authenticated researcher identity BEFORE sign-out
--   4. Updates public.enroll_participant(...) to accept p_supervised_handoff_token
--   5. Updates get_researcher_operational_participants() & get_researcher_vignette_monitoring()
--      so direct supervised, recruitment-link, and code-matched participants all appear accurately.
-- ==============================================================================

BEGIN;

-- 1. Update participants CHECK constraints to allow 'direct_supervised' (recruited_by + researcher_code set, recruitment_link_id NULL)
DO $$
DECLARE
    v_con RECORD;
BEGIN
    FOR v_con IN
        SELECT c.conname
        FROM pg_constraint c
        WHERE c.conrelid = 'public.participants'::regclass
          AND c.contype = 'c'
          AND (
              c.conname = 'attribution_integrity'
              OR pg_get_constraintdef(c.oid) ~* '\brecruitment_source\b'
          )
    LOOP
        EXECUTE format('ALTER TABLE public.participants DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
END;
$$;

ALTER TABLE public.participants
    ADD CONSTRAINT participants_recruitment_source_check
        CHECK (recruitment_source IN ('direct', 'team', 'direct_supervised')),
    ADD CONSTRAINT attribution_integrity
        CHECK (
            (recruitment_source = 'direct' AND recruited_by IS NULL AND researcher_code IS NULL AND recruitment_link_id IS NULL)
            OR
            (recruitment_source = 'direct_supervised' AND recruited_by IS NOT NULL AND researcher_code IS NOT NULL AND recruitment_link_id IS NULL)
            OR
            (recruitment_source = 'team' AND recruited_by IS NOT NULL AND researcher_code IS NOT NULL)
        );

-- 2. Create server-only supervised_handoffs table (single-use CSPRNG handoff tokens)
CREATE TABLE IF NOT EXISTS public.supervised_handoffs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    handoff_token VARCHAR(96) NOT NULL UNIQUE,
    researcher_id UUID NOT NULL REFERENCES public.research_team_members(id) ON DELETE CASCADE,
    researcher_code VARCHAR(32) NOT NULL,
    created_by_auth_user_id UUID NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    consumed_by_participant_id UUID REFERENCES public.participants(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_supervised_handoffs_token ON public.supervised_handoffs(handoff_token);
CREATE INDEX IF NOT EXISTS idx_supervised_handoffs_researcher ON public.supervised_handoffs(researcher_id);

ALTER TABLE public.supervised_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.supervised_handoffs FROM PUBLIC, anon, authenticated;

-- 3. Create create_supervised_handoff() RPC (captures authenticated researcher BEFORE sign-out)
DROP FUNCTION IF EXISTS public.create_supervised_handoff();

CREATE OR REPLACE FUNCTION public.create_supervised_handoff()
RETURNS TABLE (
    handoff_token TEXT,
    researcher_code TEXT,
    expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_member public.research_team_members;
    v_token TEXT;
    v_expires_at TIMESTAMPTZ := NOW() + INTERVAL '12 hours';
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

    LOOP
        v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
        EXIT WHEN NOT EXISTS (
            SELECT 1 FROM public.supervised_handoffs sh WHERE sh.handoff_token = v_token
        );
    END LOOP;

    INSERT INTO public.supervised_handoffs (
        handoff_token,
        researcher_id,
        researcher_code,
        created_by_auth_user_id,
        expires_at
    )
    VALUES (
        v_token,
        v_member.id,
        v_member.researcher_code,
        v_uid,
        v_expires_at
    );

    RETURN QUERY SELECT v_token, v_member.researcher_code::TEXT, v_expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.create_supervised_handoff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_supervised_handoff() TO authenticated;

-- 4. Update enroll_participant() to support both p_referral_token ('team') and p_supervised_handoff_token ('direct_supervised')
DO $$
DECLARE
    v_fn RECORD;
BEGIN
    FOR v_fn IN
        SELECT oid::regprocedure AS sig
        FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND proname = 'enroll_participant'
    LOOP
        EXECUTE format('DROP FUNCTION IF EXISTS %s', v_fn.sig);
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.enroll_participant(
    p_designation TEXT,
    p_designation_other TEXT DEFAULT NULL,
    p_specialty TEXT DEFAULT 'General Medicine',
    p_specialty_other TEXT DEFAULT NULL,
    p_years_since_mbbs_bracket TEXT DEFAULT '1–5 years',
    p_institution_type TEXT DEFAULT 'Teaching hospital',
    p_institution_other TEXT DEFAULT NULL,
    p_formal_genai_training BOOLEAN DEFAULT false,
    p_consent_given BOOLEAN DEFAULT false,
    p_referral_token TEXT DEFAULT NULL,
    p_supervised_handoff_token TEXT DEFAULT NULL
)
RETURNS TABLE (
    participant_id UUID,
    participant_code TEXT,
    recruitment_source TEXT,
    researcher_code TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_existing public.participants;
    v_link public.recruitment_links;
    v_handoff public.supervised_handoffs;
    v_member public.research_team_members;
    v_clean_token TEXT := NULLIF(BTRIM(p_referral_token), '');
    v_clean_handoff TEXT := NULLIF(BTRIM(p_supervised_handoff_token), '');
    v_rec_source TEXT := 'direct';
    v_rec_by UUID := NULL;
    v_res_code VARCHAR(32) := NULL;
    v_link_id UUID := NULL;
    v_new_id UUID;
    v_new_code VARCHAR(32);
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Authentication required before participant enrollment.';
    END IF;

    IF EXISTS (SELECT 1 FROM public.research_team_members WHERE auth_user_id = v_uid) THEN
        RAISE EXCEPTION 'Research team accounts cannot enroll as study participants.';
    END IF;

    IF p_consent_given IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Informed consent is required before enrollment.';
    END IF;

    -- Idempotent return if this anonymous user already enrolled
    SELECT * INTO v_existing
    FROM public.participants
    WHERE auth_user_id = v_uid
    LIMIT 1;

    IF FOUND THEN
        RETURN QUERY
        SELECT v_existing.id, v_existing.code::TEXT, v_existing.recruitment_source, v_existing.researcher_code::TEXT;
        RETURN;
    END IF;

    -- Resolve optional referral token OR server-issued direct supervised handoff token
    IF v_clean_token IS NOT NULL THEN
        SELECT * INTO v_link
        FROM public.recruitment_links
        WHERE token = v_clean_token
        FOR UPDATE;

        IF NOT FOUND OR v_link.is_active IS DISTINCT FROM true THEN
            RAISE EXCEPTION 'Invalid or inactive recruitment link token.';
        END IF;

        IF v_link.expires_at IS NOT NULL AND v_link.expires_at <= NOW() THEN
            RAISE EXCEPTION 'Recruitment link has expired.';
        END IF;

        IF v_link.max_uses IS NOT NULL AND v_link.uses_count >= v_link.max_uses THEN
            RAISE EXCEPTION 'Recruitment link maximum usage reached.';
        END IF;

        SELECT * INTO v_member
        FROM public.research_team_members
        WHERE id = v_link.researcher_id
          AND is_active = true;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Recruiting researcher account is inactive.';
        END IF;

        UPDATE public.recruitment_links
        SET uses_count = uses_count + 1
        WHERE id = v_link.id;

        v_rec_source := 'team';
        v_rec_by := v_member.id;
        v_res_code := v_member.researcher_code;
        v_link_id := v_link.id;
    ELSIF v_clean_handoff IS NOT NULL THEN
        SELECT * INTO v_handoff
        FROM public.supervised_handoffs
        WHERE handoff_token = v_clean_handoff
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Invalid supervised handoff token.';
        END IF;

        IF v_handoff.consumed_at IS NOT NULL THEN
            RAISE EXCEPTION 'Supervised handoff token has already been used.';
        END IF;

        IF v_handoff.expires_at <= NOW() THEN
            RAISE EXCEPTION 'Supervised handoff token has expired.';
        END IF;

        SELECT * INTO v_member
        FROM public.research_team_members
        WHERE id = v_handoff.researcher_id
          AND is_active = true
          AND role IN ('pi', 'researcher');

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Supervising researcher account is inactive.';
        END IF;

        v_rec_source := 'direct_supervised';
        v_rec_by := v_member.id;
        v_res_code := v_member.researcher_code;
        v_link_id := NULL;
    END IF;

    v_new_code := 'DOC-' || LPAD(nextval('public.participant_code_seq')::TEXT, 6, '0');

    INSERT INTO public.participants (
        auth_user_id,
        code,
        designation,
        designation_other,
        specialty,
        specialty_other,
        years_since_mbbs_bracket,
        institution_type,
        institution_other,
        formal_genai_training,
        consent_given,
        is_demo,
        recruitment_source,
        recruited_by,
        researcher_code,
        recruitment_link_id,
        current_stage,
        completion_status,
        completed,
        consented_at,
        registered_at,
        last_activity_at,
        created_at
    )
    VALUES (
        v_uid,
        v_new_code,
        p_designation,
        NULLIF(BTRIM(p_designation_other), ''),
        p_specialty,
        NULLIF(BTRIM(p_specialty_other), ''),
        p_years_since_mbbs_bracket,
        p_institution_type,
        NULLIF(BTRIM(p_institution_other), ''),
        COALESCE(p_formal_genai_training, false),
        true,
        false,
        v_rec_source,
        v_rec_by,
        v_res_code,
        v_link_id,
        4,
        'registered',
        false,
        NOW(),
        NOW(),
        NOW(),
        NOW()
    )
    RETURNING id INTO v_new_id;

    IF v_handoff.id IS NOT NULL THEN
        UPDATE public.supervised_handoffs
        SET consumed_at = NOW(),
            consumed_by_participant_id = v_new_id
        WHERE id = v_handoff.id;
    END IF;

    RETURN QUERY SELECT v_new_id, v_new_code::TEXT, v_rec_source, v_res_code::TEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.enroll_participant(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enroll_participant(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT, TEXT) TO authenticated;

-- 5. Ensure researcher dashboard RPCs include direct_supervised (via recruited_by) as well as link/code matches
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

COMMIT;
