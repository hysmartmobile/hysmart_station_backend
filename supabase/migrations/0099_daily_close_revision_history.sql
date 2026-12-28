-- Daily close: preserve rejected submissions as immutable revisions.
-- Existing current-row contract remains compatible with reports and notifications.

ALTER TABLE public.station_daily_closing_reviews
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS public.station_daily_closing_review_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  station_id uuid NOT NULL REFERENCES public.stations(id) ON DELETE CASCADE,
  business_date date NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  submitted_by uuid NOT NULL REFERENCES auth.users(id),
  manager_note text,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('submitted','approved','rejected')),
  submitted_at timestamptz NOT NULL,
  reviewed_by uuid REFERENCES auth.users(id),
  reviewed_at timestamptz,
  review_note text,
  archived_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (station_id, business_date, revision),
  CHECK (manager_note IS NULL OR length(manager_note) <= 1500),
  CHECK (review_note IS NULL OR length(review_note) <= 1500)
);

CREATE INDEX IF NOT EXISTS station_daily_close_revisions_company_date_idx
  ON public.station_daily_closing_review_revisions(company_id, business_date DESC, station_id);

ALTER TABLE public.station_daily_closing_review_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.station_daily_closing_review_revisions FROM public, anon, authenticated;
GRANT SELECT, INSERT ON public.station_daily_closing_review_revisions TO service_role;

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
BEGIN
  IF p_station_id IS NULL OR p_company_id IS NULL OR p_business_date IS NULL
     OR p_submitted_by IS NULL OR p_summary IS NULL
     OR (p_manager_note IS NOT NULL AND length(p_manager_note) > 1500) THEN
    RAISE EXCEPTION 'INVALID_DAILY_CLOSE_SUBMISSION';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.stations
     WHERE id = p_station_id
       AND company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'DAILY_CLOSE_COMPANY_MISMATCH';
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

    RETURN to_jsonb(v_result);
  END IF;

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

  RETURN to_jsonb(v_result);
END;
$$;

REVOKE ALL ON FUNCTION public.submit_station_daily_close_revision(uuid,uuid,date,uuid,text,jsonb)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_station_daily_close_revision(uuid,uuid,date,uuid,text,jsonb)
  TO service_role;
