-- HySmart Station v2.47.7: staff identity disclosure and itemized payroll IOU deduction.
-- Staff identity is returned only to an authorized company leader or the manager
-- assigned to the requested branch. The browser never queries auth.users directly.

ALTER TABLE public.branch_payroll
  ADD COLUMN IF NOT EXISTS iou_deduction numeric(14,2) NOT NULL DEFAULT 0
    CHECK (iou_deduction >= 0),
  ADD COLUMN IF NOT EXISTS iou_reference text;

ALTER TABLE public.branch_payroll
  DROP CONSTRAINT IF EXISTS branch_payroll_net_nonnegative;
ALTER TABLE public.branch_payroll
  ADD CONSTRAINT branch_payroll_net_nonnegative
  CHECK (basic_salary + allowances >= deductions + iou_deduction);

ALTER TABLE public.branch_payroll
  DROP COLUMN net_salary;
ALTER TABLE public.branch_payroll
  ADD COLUMN net_salary numeric(14,2)
  GENERATED ALWAYS AS (basic_salary + allowances - deductions - iou_deduction) STORED;

ALTER TABLE public.branch_payroll
  DROP CONSTRAINT IF EXISTS branch_payroll_iou_reference_check;
ALTER TABLE public.branch_payroll
  ADD CONSTRAINT branch_payroll_iou_reference_check
  CHECK ((iou_deduction = 0 AND (iou_reference IS NULL OR length(trim(iou_reference)) = 0))
      OR (iou_deduction > 0 AND length(trim(coalesce(iou_reference, ''))) BETWEEN 3 AND 120));

CREATE OR REPLACE FUNCTION public.get_payroll_staff_for_stations(p_station_ids uuid[])
RETURNS TABLE (
  station_id uuid,
  user_id uuid,
  role text,
  status text,
  full_name text,
  email text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR p_station_ids IS NULL OR cardinality(p_station_ids) = 0 THEN
    RAISE EXCEPTION 'PAYROLL_STAFF_ACCESS_DENIED';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.station_members sm
    WHERE sm.user_id = v_actor
      AND sm.role = 'STATION_MANAGER'
      AND sm.status = 'active'
    GROUP BY sm.user_id
    HAVING count(DISTINCT sm.station_id) > 1
  ) THEN
    RAISE EXCEPTION 'MANAGER_BRANCH_ASSIGNMENT_CONFLICT';
  END IF;

  RETURN QUERY
  SELECT sm.station_id, sm.user_id, sm.role, sm.status,
    coalesce(
      nullif(trim(u.raw_user_meta_data->>'full_name'), ''),
      nullif(trim(u.raw_user_meta_data->>'name'), ''),
      nullif(trim(u.raw_user_meta_data->>'display_name'), ''),
      'Name not provided'
    ) AS full_name,
    u.email::text AS email
  FROM public.station_members sm
  JOIN public.stations st ON st.id = sm.station_id
  JOIN auth.users u ON u.id = sm.user_id
  WHERE sm.station_id = ANY(p_station_ids)
    AND sm.status = 'active'
    AND sm.role IN ('STATION_MANAGER', 'ATTENDANT')
    AND (
      EXISTS (
        SELECT 1 FROM public.company_members cm
        WHERE cm.company_id = st.company_id
          AND cm.user_id = v_actor
          AND cm.status = 'active'
          AND cm.role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
      )
      OR EXISTS (
        SELECT 1 FROM public.station_members manager_membership
        WHERE manager_membership.station_id = sm.station_id
          AND manager_membership.user_id = v_actor
          AND manager_membership.status = 'active'
          AND manager_membership.role = 'STATION_MANAGER'
      )
    )
  ORDER BY sm.station_id, sm.role, u.email;
END;
$$;

REVOKE ALL ON FUNCTION public.get_payroll_staff_for_stations(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_payroll_staff_for_stations(uuid[]) TO authenticated;

COMMENT ON FUNCTION public.get_payroll_staff_for_stations(uuid[])
IS 'Returns payroll staff names and emails only to the company leadership or the assigned branch manager for the requested branch IDs.';
COMMENT ON COLUMN public.branch_payroll.iou_deduction
IS 'IOU deduction for this named employee and payroll period; separate from ordinary deductions.';
COMMENT ON COLUMN public.branch_payroll.iou_reference
IS 'Required supporting IOU reference whenever iou_deduction is greater than zero.';


CREATE OR REPLACE FUNCTION public.guard_branch_payroll_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.company_id,NEW.station_id,NEW.employee_user_id,NEW.employee_role,NEW.period_start,NEW.period_end,NEW.basic_salary,NEW.allowances,NEW.deductions,NEW.iou_deduction,NEW.iou_reference,NEW.reference,NEW.notes,NEW.submitted_by,NEW.submitted_at)
       IS DISTINCT FROM
       ROW(OLD.company_id,OLD.station_id,OLD.employee_user_id,OLD.employee_role,OLD.period_start,OLD.period_end,OLD.basic_salary,OLD.allowances,OLD.deductions,OLD.iou_deduction,OLD.iou_reference,OLD.reference,OLD.notes,OLD.submitted_by,OLD.submitted_at) THEN
      RAISE EXCEPTION 'PAYROLL_SUBMISSION_IMMUTABLE';
    END IF;
    IF OLD.status <> 'pending' THEN
      IF NEW.status IS DISTINCT FROM OLD.status OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at OR NEW.review_note IS DISTINCT FROM OLD.review_note THEN
        RAISE EXCEPTION 'PAYROLL_ALREADY_REVIEWED';
      END IF;
    END IF;
    IF OLD.payment_status='paid' AND ROW(NEW.payment_status,NEW.paid_by,NEW.paid_at,NEW.payment_method,NEW.payment_reference) IS DISTINCT FROM ROW(OLD.payment_status,OLD.paid_by,OLD.paid_at,OLD.payment_method,OLD.payment_reference) THEN
      RAISE EXCEPTION 'PAYROLL_ALREADY_PAID';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND (NEW.status NOT IN ('approved','rejected') OR OLD.status <> 'pending' OR NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL OR NEW.reviewed_by=OLD.submitted_by OR (NEW.status='rejected' AND length(trim(coalesce(NEW.review_note,'')))<3)) THEN
      RAISE EXCEPTION 'INVALID_PAYROLL_REVIEW';
    END IF;
    IF NEW.payment_status='paid' AND OLD.payment_status='unpaid' AND (NEW.status<>'approved' OR NEW.paid_by IS NULL OR NEW.paid_at IS NULL OR NEW.payment_method IS NULL OR length(trim(coalesce(NEW.payment_reference,'')))<3) THEN
      RAISE EXCEPTION 'PAYROLL_PAYMENT_EVIDENCE_REQUIRED';
    END IF;
  END IF;
  RETURN NEW;
END $$;
