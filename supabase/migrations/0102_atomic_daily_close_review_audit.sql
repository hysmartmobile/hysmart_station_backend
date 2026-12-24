-- Daily close submission and review must be authorized and audited atomically.
-- Preserve 0099 revision history and the existing RPC signature.

CREATE OR REPLACE FUNCTION public.submit_station_daily_close_revision(
  p_station_id uuid,
  p_company_id uuid,
  p_business_date date,
  p_submitted_by uuid,
  p_manager_note text,
  p_summary jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE
  v_current public.station_daily_closing_reviews%ROWTYPE;
  v_result public.station_daily_closing_reviews%ROWTYPE;
  v_branch_name text;
BEGIN
  IF p_station_id IS NULL OR p_company_id IS NULL
     OR p_business_date IS NULL OR p_submitted_by IS NULL
     OR p_summary IS NULL
     OR jsonb_typeof(p_summary) <> 'object'
     OR (p_manager_note IS NOT NULL AND length(p_manager_note) > 1500) THEN
    RAISE EXCEPTION 'INVALID_DAILY_CLOSE_SUBMISSION';
  END IF;

  SELECT s.name
    INTO v_branch_name
    FROM public.stations s
   WHERE s.id = p_station_id
     AND s.company_id = p_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DAILY_CLOSE_COMPANY_MISMATCH';
  END IF;

  -- A caller-supplied user ID is not proof of branch authorization.
  IF NOT EXISTS (
    SELECT 1
      FROM public.station_members sm
     WHERE sm.station_id = p_station_id
       AND sm.user_id = p_submitted_by
       AND sm.role = 'STATION_MANAGER'
       AND sm.status = 'active'
  ) THEN
    RAISE EXCEPTION 'EXACT_BRANCH_MANAGER_REQUIRED';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_station_id::text || ':' || p_business_date::text, 0)
  );

  SELECT *
    INTO v_current
    FROM public.station_daily_closing_reviews
   WHERE station_id = p_station_id
     AND business_date = p_business_date
   FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.station_daily_closing_reviews (
      company_id, station_id, business_date, submitted_by,
      manager_note, summary, status, submitted_at, revision
    )
    VALUES (
      p_company_id, p_station_id, p_business_date, p_submitted_by,
      p_manager_note, p_summary, 'submitted', now(), 1
    )
    RETURNING * INTO v_result;
  ELSE
    IF v_current.company_id <> p_company_id THEN
      RAISE EXCEPTION 'DAILY_CLOSE_COMPANY_MISMATCH';
    END IF;

    IF v_current.status <> 'rejected' THEN
      IF v_current.status = 'approved' THEN
        RAISE EXCEPTION 'DAILY_CLOSE_APPROVED_LOCKED';
      END IF;
      RAISE EXCEPTION 'DAILY_CLOSE_NOT_REJECTED';
    END IF;

    INSERT INTO public.station_daily_closing_review_revisions (
      submission_id, company_id, station_id, business_date, revision,
      submitted_by, manager_note, summary, status, submitted_at,
      reviewed_by, reviewed_at, review_note
    )
    VALUES (
      v_current.id, v_current.company_id, v_current.station_id,
      v_current.business_date, v_current.revision,
      v_current.submitted_by, v_current.manager_note, v_current.summary,
      v_current.status, v_current.submitted_at,
      v_current.reviewed_by, v_current.reviewed_at, v_current.review_note
    );

    UPDATE public.station_daily_closing_reviews
       SET submitted_by = p_submitted_by,
           manager_note = p_manager_note,
           summary = p_summary,
           status = 'submitted',
           submitted_at = now(),
           reviewed_by = NULL,
           reviewed_at = NULL,
           review_note = NULL,
           revision = v_current.revision + 1
     WHERE id = v_current.id
     RETURNING * INTO v_result;
  END IF;

  -- Same transaction as insert/update and revision archival.
  INSERT INTO public.audit_events (
    company_id, station_id, actor_user_id, action,
    entity_type, entity_id, metadata
  ) VALUES (
    p_company_id, p_station_id, p_submitted_by,
    'BRANCH_DAILY_CLOSE_SUBMITTED',
    'station_daily_closing_review', v_result.id::text,
    jsonb_build_object(
      'actor_role', 'STATION_MANAGER',
      'branch_name', v_branch_name,
      'businessDate', p_business_date,
      'revision', v_result.revision,
      'summary', p_summary,
      'submission_category', 'daily_close'
    )
  );

  RETURN to_jsonb(v_result);
END;
$$;

CREATE OR REPLACE FUNCTION public.review_station_daily_close(
  p_submission_id uuid,
  p_reviewer uuid,
  p_approve boolean,
  p_note text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE
  v public.station_daily_closing_reviews%ROWTYPE;
  v_reviewer_role text;
  v_has_company_membership boolean := false;
  v_branch_name text;
BEGIN
  IF p_submission_id IS NULL OR p_reviewer IS NULL
     OR p_approve IS NULL
     OR (p_note IS NOT NULL AND length(p_note) > 1500) THEN
    RAISE EXCEPTION 'INVALID_DAILY_CLOSE_REVIEW';
  END IF;

  SELECT *
    INTO v
    FROM public.station_daily_closing_reviews
   WHERE id = p_submission_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DAILY_CLOSE_NOT_FOUND';
  END IF;

  -- Do not reveal whether another company's submission ID exists.
  SELECT EXISTS (
    SELECT 1
      FROM public.company_members cm
     WHERE cm.company_id = v.company_id
       AND cm.user_id = p_reviewer
       AND cm.status = 'active'
  ) INTO v_has_company_membership;

  IF NOT v_has_company_membership THEN
    RAISE EXCEPTION 'DAILY_CLOSE_NOT_FOUND';
  END IF;

  -- Admin deliberately excluded: only Owner or Director may review.
  SELECT cm.role
    INTO v_reviewer_role
    FROM public.company_members cm
   WHERE cm.company_id = v.company_id
     AND cm.user_id = p_reviewer
     AND cm.status = 'active'
     AND cm.role IN ('COMPANY_OWNER', 'COMPANY_DIRECTOR')
   LIMIT 1;

  IF v_reviewer_role IS NULL THEN
    RAISE EXCEPTION 'OWNER_DIRECTOR_REVIEW_REQUIRED';
  END IF;

  IF v.status <> 'submitted' THEN
    RAISE EXCEPTION 'DAILY_CLOSE_ALREADY_REVIEWED';
  END IF;

  SELECT s.name
    INTO v_branch_name
    FROM public.stations s
   WHERE s.id = v.station_id
     AND s.company_id = v.company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DAILY_CLOSE_COMPANY_MISMATCH';
  END IF;

  UPDATE public.station_daily_closing_reviews
     SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
         reviewed_by = p_reviewer,
         reviewed_at = now(),
         review_note = nullif(trim(coalesce(p_note, '')), '')
   WHERE id = p_submission_id
   RETURNING * INTO v;

  -- Same transaction as the review decision.
  INSERT INTO public.audit_events (
    company_id, station_id, actor_user_id, action,
    entity_type, entity_id, metadata
  ) VALUES (
    v.company_id, v.station_id, p_reviewer,
    CASE WHEN p_approve
      THEN 'BRANCH_DAILY_CLOSE_APPROVED'
      ELSE 'BRANCH_DAILY_CLOSE_REJECTED'
    END,
    'station_daily_closing_review', v.id::text,
    jsonb_build_object(
      'actor_role', v_reviewer_role,
      'branch_name', v_branch_name,
      'businessDate', v.business_date,
      'revision', v.revision,
      'note', nullif(trim(coalesce(p_note, '')), ''),
      'submission_category', 'daily_close'
    )
  );

  RETURN to_jsonb(v);
END;
$$;

REVOKE ALL ON FUNCTION public.submit_station_daily_close_revision(uuid,uuid,date,uuid,text,jsonb)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_station_daily_close_revision(uuid,uuid,date,uuid,text,jsonb)
  TO service_role;

REVOKE ALL ON FUNCTION public.review_station_daily_close(uuid,uuid,boolean,text)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_station_daily_close(uuid,uuid,boolean,text)
  TO service_role;
