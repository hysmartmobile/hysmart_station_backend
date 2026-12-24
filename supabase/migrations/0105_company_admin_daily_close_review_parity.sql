-- Keep legacy COMPANY_ADMIN aligned with Owner/Director daily-close review permissions.
-- Preserve the existing row lock, company boundary, status validation and atomic audit.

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

  -- Owner, legacy Admin and Director share company leadership review permissions.
  SELECT cm.role
    INTO v_reviewer_role
    FROM public.company_members cm
   WHERE cm.company_id = v.company_id
     AND cm.user_id = p_reviewer
     AND cm.status = 'active'
     AND cm.role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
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


REVOKE ALL ON FUNCTION public.review_station_daily_close(uuid,uuid,boolean,text)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_station_daily_close(uuid,uuid,boolean,text)
  TO service_role;
