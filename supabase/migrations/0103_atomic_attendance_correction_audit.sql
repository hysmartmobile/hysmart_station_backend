CREATE OR REPLACE FUNCTION public.resubmit_attendance_correction(
  p_attendance_id uuid,
  p_station_id uuid,
  p_actor uuid,
  p_clock_in_at timestamptz,
  p_clock_out_at timestamptz,
  p_note text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE
  v_record public.attendance_records%ROWTYPE;
  v_station public.stations%ROWTYPE;
  v_member public.station_members%ROWTYPE;
BEGIN
  IF p_attendance_id IS NULL
     OR p_station_id IS NULL
     OR p_actor IS NULL
     OR p_clock_in_at IS NULL
     OR p_clock_out_at IS NULL
     OR p_clock_out_at <= p_clock_in_at
     OR length(trim(coalesce(p_note,''))) NOT BETWEEN 3 AND 1000
  THEN
    RAISE EXCEPTION 'INVALID_ATTENDANCE_CORRECTION';
  END IF;

  SELECT *
    INTO v_record
    FROM public.attendance_records
   WHERE id=p_attendance_id
     AND station_id=p_station_id
   FOR UPDATE;

  IF NOT FOUND OR v_record.user_id <> p_actor THEN
    RAISE EXCEPTION 'ATTENDANCE_NOT_FOUND';
  END IF;

  IF v_record.approval_status <> 'rejected' THEN
    RAISE EXCEPTION 'ATTENDANCE_NOT_REJECTED';
  END IF;

  SELECT *
    INTO v_station
    FROM public.stations
   WHERE id=v_record.station_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTENDANCE_STATION_NOT_FOUND';
  END IF;

  SELECT *
    INTO v_member
    FROM public.station_members
   WHERE station_id=v_record.station_id
     AND user_id=p_actor
     AND status='active'
     AND role IN ('ATTENDANT','STATION_MANAGER')
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACTIVE_STAFF_ASSIGNMENT_REQUIRED';
  END IF;

  UPDATE public.attendance_records
     SET clock_in_at=p_clock_in_at,
         clock_out_at=p_clock_out_at,
         approval_status='pending',
         status='closed',
         reviewed_by=NULL,
         reviewed_at=NULL,
         review_note=NULL,
         correction_note=trim(p_note),
         updated_at=now()
   WHERE id=v_record.id
   RETURNING * INTO v_record;

  INSERT INTO public.audit_events (
    company_id,
    station_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    metadata
  ) VALUES (
    v_station.company_id,
    v_station.id,
    p_actor,
    'ATTENDANCE_CORRECTED_AND_RESUBMITTED',
    'attendance_record',
    v_record.id::text,
    jsonb_build_object(
      'actor_role', v_member.role,
      'branch_name', v_station.name,
      'submission_category', 'attendance',
      'note', trim(p_note),
      'approval_status', 'pending'
    )
  );

  RETURN to_jsonb(v_record);
END;
$$;

REVOKE ALL ON FUNCTION public.resubmit_attendance_correction(uuid,uuid,uuid,timestamptz,timestamptz,text)
  FROM public,anon,authenticated;

GRANT EXECUTE ON FUNCTION public.resubmit_attendance_correction(uuid,uuid,uuid,timestamptz,timestamptz,text)
  TO service_role;
