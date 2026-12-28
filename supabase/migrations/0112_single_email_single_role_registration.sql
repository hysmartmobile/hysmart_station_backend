-- HySmart Station v2.47.2: one authenticated email/account may hold only one role.
-- Existing records are preserved. This migration blocks new conflicting role assignments;
-- historical conflicts are exposed through a review view and must be reconciled manually.

CREATE OR REPLACE FUNCTION public.enforce_single_role_per_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_conflicting_role text;
BEGIN
  IF NEW.user_id IS NULL OR NEW.role IS NULL OR NEW.status <> 'active' THEN
    RETURN NEW;
  END IF;

  -- Serialize role assignments for the same authenticated identity across both tables.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hysmart-single-role:' || NEW.user_id::text, 0)
  );

  IF TG_TABLE_NAME = 'company_members' THEN
    SELECT role INTO v_conflicting_role
    FROM public.company_members
    WHERE user_id = NEW.user_id
      AND status = 'active'
      AND role <> NEW.role
      AND (company_id, user_id) <> (NEW.company_id, NEW.user_id)
    LIMIT 1;

    IF v_conflicting_role IS NULL THEN
      SELECT role INTO v_conflicting_role
      FROM public.station_members
      WHERE user_id = NEW.user_id
        AND status = 'active'
        AND role <> NEW.role
      LIMIT 1;
    END IF;
  ELSE
    SELECT role INTO v_conflicting_role
    FROM public.station_members
    WHERE user_id = NEW.user_id
      AND status = 'active'
      AND role <> NEW.role
      AND (station_id, user_id) <> (NEW.station_id, NEW.user_id)
    LIMIT 1;

    IF v_conflicting_role IS NULL THEN
      SELECT role INTO v_conflicting_role
      FROM public.company_members
      WHERE user_id = NEW.user_id
        AND status = 'active'
        AND role <> NEW.role
      LIMIT 1;
    END IF;
  END IF;

  IF v_conflicting_role IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'ACCOUNT_ROLE_CONFLICT',
      DETAIL = format('This account already has the active role %s. One HySmart account can have only one role.', v_conflicting_role),
      HINT = 'Use the existing account and its assigned role. Do not register the same email for another role.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS company_members_single_role_guard ON public.company_members;
CREATE TRIGGER company_members_single_role_guard
BEFORE INSERT OR UPDATE OF user_id, role, status
ON public.company_members
FOR EACH ROW EXECUTE FUNCTION public.enforce_single_role_per_user();

DROP TRIGGER IF EXISTS station_members_single_role_guard ON public.station_members;
CREATE TRIGGER station_members_single_role_guard
BEFORE INSERT OR UPDATE OF user_id, role, status
ON public.station_members
FOR EACH ROW EXECUTE FUNCTION public.enforce_single_role_per_user();

-- A read-only review surface for legacy accounts that already have conflicting active roles.
CREATE OR REPLACE VIEW public.account_role_conflicts AS
SELECT user_id,
       array_agg(DISTINCT role ORDER BY role) AS active_roles,
       count(*) AS active_membership_rows
FROM (
  SELECT user_id, role FROM public.company_members WHERE status = 'active'
  UNION ALL
  SELECT user_id, role FROM public.station_members WHERE status = 'active'
) memberships
GROUP BY user_id
HAVING count(DISTINCT role) > 1;

COMMENT ON VIEW public.account_role_conflicts IS
  'Legacy active memberships where one auth.users identity currently has more than one role. Review manually; do not delete records automatically.';

GRANT SELECT ON public.account_role_conflicts TO service_role;

-- Company-name uniqueness is already enforced by companies_normalized_name_unique
-- (migration 0070). Keep its normalized matching rule and do not create a second index.
