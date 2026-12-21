-- Record every Manager displaced when a new Manager invitation is accepted.
-- The removal audit and invitation acceptance remain one atomic transaction.

CREATE OR REPLACE FUNCTION public.accept_station_invitation(
  p_actor_user_id uuid,
  p_token_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_inv public.station_invitations%ROWTYPE;
  v_station public.stations%ROWTYPE;
  v_removed_manager public.station_members%ROWTYPE;
  v_user_email text;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT lower(email)
  INTO v_user_email
  FROM auth.users
  WHERE id = p_actor_user_id
    AND email_confirmed_at IS NOT NULL;

  IF v_user_email IS NULL THEN
    RAISE EXCEPTION 'Confirm your email address before accepting this invitation';
  END IF;

  SELECT *
  INTO v_inv
  FROM public.station_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND OR v_inv.status <> 'pending' OR v_inv.expires_at <= now() THEN
    RAISE EXCEPTION 'Invitation is invalid, expired or already used';
  END IF;

  IF v_inv.email IS NULL OR lower(v_inv.email) <> v_user_email THEN
    RAISE EXCEPTION 'Sign in with the email address that received this invitation';
  END IF;

  -- Serialize Manager replacement against other station membership changes.
  SELECT *
  INTO v_station
  FROM public.stations
  WHERE id = v_inv.station_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Station not found';
  END IF;

  IF v_inv.role = 'STATION_MANAGER' THEN
    FOR v_removed_manager IN
      UPDATE public.station_members
      SET status = 'removed',
          updated_at = now()
      WHERE station_id = v_inv.station_id
        AND role = 'STATION_MANAGER'
        AND status = 'active'
        AND user_id <> p_actor_user_id
      RETURNING *
    LOOP
      INSERT INTO public.audit_events(
        company_id,
        station_id,
        actor_user_id,
        action,
        entity_type,
        entity_id,
        metadata
      )
      VALUES (
        v_station.company_id,
        v_inv.station_id,
        p_actor_user_id,
        'STATION_MEMBER_REMOVED',
        'station_member',
        v_removed_manager.user_id::text,
        jsonb_build_object(
          'role', v_removed_manager.role,
          'status', v_removed_manager.status,
          'reason', 'manager_reassignment',
          'invitation_id', v_inv.id,
          'replacement_user_id', p_actor_user_id
        )
      );
    END LOOP;
  END IF;

  INSERT INTO public.station_members(station_id, user_id, role, status)
  VALUES (v_inv.station_id, p_actor_user_id, v_inv.role, 'active')
  ON CONFLICT (station_id, user_id)
  DO UPDATE SET
    role = EXCLUDED.role,
    status = 'active',
    updated_at = now();

  UPDATE public.station_invitations
  SET status = 'accepted',
      accepted_by = p_actor_user_id,
      accepted_at = now()
  WHERE id = v_inv.id;

  INSERT INTO public.audit_events(
    company_id, station_id, actor_user_id,
    action, entity_type, entity_id
  )
  VALUES (
    v_station.company_id, v_inv.station_id, p_actor_user_id,
    'INVITATION_ACCEPTED', 'station_invitation', v_inv.id::text
  );

  RETURN jsonb_build_object(
    'stationId', v_inv.station_id,
    'role', v_inv.role,
    'status', 'active'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.accept_station_invitation(uuid, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.accept_station_invitation(uuid, text)
  TO service_role;
