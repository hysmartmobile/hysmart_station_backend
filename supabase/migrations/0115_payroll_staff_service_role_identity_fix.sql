-- v2.47.8: pass the API-verified actor to the service-role RPC.
-- The API authenticates the incoming JWT with Supabase Auth before setting req.user.
-- req.supabase is a service-role client, so auth.uid() is NULL inside this RPC.
-- This function is deliberately executable only by service_role; browser roles
-- cannot supply an arbitrary actor ID.

DROP FUNCTION IF EXISTS public.get_payroll_staff_for_stations(uuid[]);

CREATE OR REPLACE FUNCTION public.get_payroll_staff_for_stations(
  p_station_ids uuid[],
  p_actor_user_id uuid
)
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
BEGIN
  IF p_actor_user_id IS NULL OR p_station_ids IS NULL OR cardinality(p_station_ids) = 0 THEN
    RAISE EXCEPTION 'PAYROLL_STAFF_ACCESS_DENIED';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.station_members sm
    WHERE sm.user_id = p_actor_user_id
      AND sm.role = 'STATION_MANAGER'
      AND sm.status = 'active'
    GROUP BY sm.user_id
    HAVING count(DISTINCT sm.station_id) > 1
  ) THEN
    RAISE EXCEPTION 'MANAGER_BRANCH_ASSIGNMENT_CONFLICT';
  END IF;

  -- Every requested branch must belong to a company where the actor is a
  -- company leader, or be the actor's own active manager branch.
  IF EXISTS (
    SELECT 1
    FROM unnest(p_station_ids) requested(station_id)
    LEFT JOIN public.stations st ON st.id = requested.station_id
    WHERE st.id IS NULL
      OR NOT (
        EXISTS (
          SELECT 1 FROM public.company_members cm
          WHERE cm.company_id = st.company_id
            AND cm.user_id = p_actor_user_id
            AND cm.status = 'active'
            AND cm.role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
        )
        OR EXISTS (
          SELECT 1 FROM public.station_members own_membership
          WHERE own_membership.station_id = st.id
            AND own_membership.user_id = p_actor_user_id
            AND own_membership.status = 'active'
            AND own_membership.role = 'STATION_MANAGER'
        )
      )
  ) THEN
    RAISE EXCEPTION 'PAYROLL_STAFF_ACCESS_DENIED';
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
          AND cm.user_id = p_actor_user_id
          AND cm.status = 'active'
          AND cm.role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
      )
      OR EXISTS (
        SELECT 1 FROM public.station_members manager_membership
        WHERE manager_membership.station_id = sm.station_id
          AND manager_membership.user_id = p_actor_user_id
          AND manager_membership.status = 'active'
          AND manager_membership.role = 'STATION_MANAGER'
      )
    )
  ORDER BY sm.station_id, sm.role, u.email;
END;
$$;

REVOKE ALL ON FUNCTION public.get_payroll_staff_for_stations(uuid[], uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_payroll_staff_for_stations(uuid[], uuid[]) FROM anon;
REVOKE ALL ON FUNCTION public.get_payroll_staff_for_stations(uuid[], uuid[]) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_payroll_staff_for_stations(uuid[], uuid[]) TO service_role;

COMMENT ON FUNCTION public.get_payroll_staff_for_stations(uuid[], uuid[])
IS 'API-only payroll staff identity lookup. The server passes its verified actor ID; service_role-only execution prevents browser impersonation.';
