-- v2.45.13: support the authenticated workspace's high-frequency membership lookups.
-- Existing rows and operational workflows are not modified.
CREATE INDEX IF NOT EXISTS company_members_user_status_role_idx
  ON public.company_members(user_id, status, role, company_id);

CREATE INDEX IF NOT EXISTS station_members_station_status_user_idx
  ON public.station_members(station_id, status, user_id);

-- Count unique active team members in PostgreSQL rather than transferring every
-- station_members.user_id to the API process. This function is callable only by
-- the backend service role and verifies the requesting user's access to every ID.
CREATE OR REPLACE FUNCTION public.count_active_station_team_members(
  p_actor_user_id uuid,
  p_station_ids uuid[]
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_actor_user_id IS NULL OR p_station_ids IS NULL
     OR cardinality(p_station_ids) = 0
     OR cardinality(p_station_ids) > 5000 THEN
    RAISE EXCEPTION 'Invalid workspace team-count request';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (SELECT DISTINCT unnest(p_station_ids) AS station_id) requested
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.stations s
      WHERE s.id = requested.station_id
        AND (
          EXISTS (
            SELECT 1 FROM public.company_members cm
            WHERE cm.company_id = s.company_id
              AND cm.user_id = p_actor_user_id
              AND cm.status = 'active'
              AND cm.role IN ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
          )
          OR EXISTS (
            SELECT 1 FROM public.station_members own_sm
            WHERE own_sm.station_id = s.id
              AND own_sm.user_id = p_actor_user_id
              AND own_sm.status = 'active'
          )
        )
    )
  ) THEN
    RAISE EXCEPTION 'Workspace team-count access denied';
  END IF;

  SELECT count(DISTINCT sm.user_id)::integer
    INTO v_count
  FROM public.station_members sm
  WHERE sm.station_id = ANY(p_station_ids)
    AND sm.status = 'active';

  RETURN COALESCE(v_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.count_active_station_team_members(uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.count_active_station_team_members(uuid, uuid[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_active_station_team_members(uuid, uuid[]) TO service_role;
