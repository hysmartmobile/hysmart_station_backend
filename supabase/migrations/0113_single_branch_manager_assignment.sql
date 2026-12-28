-- HySmart Station v2.47.6: a Branch Manager operates one assigned branch only.
-- Existing multi-branch manager assignments are preserved and exposed for manual review.
-- No historical membership is deleted or silently reassigned.

CREATE OR REPLACE FUNCTION public.enforce_single_branch_manager_assignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.user_id IS NULL
     OR NEW.role IS DISTINCT FROM 'STATION_MANAGER'
     OR NEW.status IS DISTINCT FROM 'active' THEN
    RETURN NEW;
  END IF;

  -- Serialize concurrent invitations/assignments for the same manager identity.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hysmart-manager-single-branch:' || NEW.user_id::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM public.station_members existing
    WHERE existing.user_id = NEW.user_id
      AND existing.role = 'STATION_MANAGER'
      AND existing.status = 'active'
      AND existing.station_id <> NEW.station_id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'MANAGER_BRANCH_ASSIGNMENT_CONFLICT',
      DETAIL = 'A Branch Manager account can have only one active branch assignment.',
      HINT = 'Deactivate the previous assignment through the audited membership workflow before assigning another branch.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS station_manager_single_branch_guard
ON public.station_members;

CREATE TRIGGER station_manager_single_branch_guard
BEFORE INSERT OR UPDATE OF user_id, role, status, station_id
ON public.station_members
FOR EACH ROW
EXECUTE FUNCTION public.enforce_single_branch_manager_assignment();

CREATE OR REPLACE VIEW public.station_manager_branch_conflicts AS
SELECT
  user_id,
  array_agg(DISTINCT station_id ORDER BY station_id) AS active_station_ids,
  count(DISTINCT station_id) AS active_branch_count
FROM public.station_members
WHERE role = 'STATION_MANAGER'
  AND status = 'active'
GROUP BY user_id
HAVING count(DISTINCT station_id) > 1;

COMMENT ON VIEW public.station_manager_branch_conflicts IS
  'Legacy Branch Manager identities assigned to more than one active branch. Review and resolve through audited membership changes; do not delete rows automatically.';

GRANT SELECT ON public.station_manager_branch_conflicts TO service_role;
