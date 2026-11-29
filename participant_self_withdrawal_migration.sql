-- ==============================================================================
-- Clinical AI Reasoning Lab — Participant Self-Withdrawal Migration
-- ==============================================================================
-- Purpose:
--   Adds the server-side RPC `public.participant_self_withdraw()` so an
--   incomplete anonymous participant who confirms self-withdrawal during the
--   study has their incomplete participant record and any saved partial
--   responses/events cleanly removed from the research dataset.
--
-- Foreign-Key & Safety Verification Summary:
--   1. All child response/event tables referencing `public.participants(id)`
--      already configure `ON DELETE CASCADE`:
--        - questionnaire_responses(participant_id)
--        - case_session_timers(participant_id)
--        - ai_interactions(participant_id)
--        - ai_interaction_evaluations(participant_id & ai_interaction_id)
--        - followup_events(participant_id)
--        - vignette_answers(participant_id)
--        - assessor_scores(vignette_answer_id) -> cascades from vignette_answers
--        - assessor_score_history(assessor_score_id & vignette_answer_id)
--        - research_events(participant_id)
--        - participant_withdrawal_audit(participant_id)
--      `supervised_handoffs(consumed_by_participant_id)` configures
--      `ON DELETE SET NULL` (preserving `consumed_at` so handoff tokens stay
--      single-use and researcher attribution history stays intact).
--   2. `public.participants.auth_user_id` is `UUID NOT NULL UNIQUE`, so
--      `auth.uid()` uniquely identifies at most one participant row.
--   3. Executing this migration ONLY creates/replaces `participant_self_withdraw()`
--      and grants execute to `authenticated`. It does NOT touch any existing
--      participant records, researcher accounts, or recruitment links.
-- ==============================================================================

DROP FUNCTION IF EXISTS public.participant_self_withdraw();

CREATE OR REPLACE FUNCTION public.participant_self_withdraw()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_participant public.participants;
    v_deleted_count INT := 0;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Active participant session required.';
    END IF;

    IF (auth.jwt() ->> 'is_anonymous')::BOOLEAN IS NOT TRUE THEN
        RAISE EXCEPTION 'Participant self-withdrawal is restricted to anonymous participant sessions.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.research_team_members
        WHERE auth_user_id = v_uid
    ) THEN
        RAISE EXCEPTION 'Research team accounts cannot invoke participant self-withdrawal.';
    END IF;

    SELECT * INTO v_participant
    FROM public.participants
    WHERE auth_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'no_enrollment_record',
            'removed_participant_id', NULL,
            'deleted_rows', 0
        );
    END IF;

    -- Strictly allow deletion ONLY for explicitly incomplete active sessions
    -- (rejects completed = true, completed IS NULL, NULL/unexpected statuses,
    -- or populated completion timestamps).
    IF v_participant.completed IS NOT FALSE
       OR v_participant.completion_status IS NULL
       OR v_participant.completion_status NOT IN ('registered', 'in_progress')
       OR v_participant.completed_at IS NOT NULL
       OR v_participant.vignettes_completed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Completed or finalized study records cannot be self-withdrawn.';
    END IF;

    DELETE FROM public.participants
    WHERE id = v_participant.id
      AND auth_user_id = v_uid
      AND completed IS FALSE
      AND completion_status IN ('registered', 'in_progress')
      AND completed_at IS NULL
      AND vignettes_completed_at IS NULL;

    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

    IF v_deleted_count <> 1 THEN
        RAISE EXCEPTION 'Self-withdrawal aborted: expected 1 incomplete participant row deleted, found %.', v_deleted_count;
    END IF;

    RETURN jsonb_build_object(
        'status', 'withdrawn_deleted',
        'removed_participant_id', v_participant.id,
        'deleted_rows', v_deleted_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.participant_self_withdraw() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.participant_self_withdraw() TO authenticated;
