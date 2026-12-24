-- HySmart Station: formal Owner/Director to Branch Manager queries.
-- Query state is mutable; the event timeline is append-only.

CREATE TABLE public.management_queries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  station_id uuid NOT NULL REFERENCES public.stations(id) ON DELETE RESTRICT,
  assigned_manager_user_id uuid NOT NULL REFERENCES auth.users(id),
  created_by uuid NOT NULL REFERENCES auth.users(id),
  subject text NOT NULL CHECK (length(trim(subject)) BETWEEN 3 AND 180),
  details text NOT NULL CHECK (length(trim(details)) BETWEEN 3 AND 10000),
  status text NOT NULL DEFAULT 'awaiting_manager_response'
    CHECK (status IN (
      'awaiting_manager_response',
      'response_submitted',
      'clarification_required',
      'resolved',
      'reopened'
    )),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK (
    (status = 'resolved' AND resolved_at IS NOT NULL)
    OR (status <> 'resolved' AND resolved_at IS NULL)
  )
);

CREATE TABLE public.management_query_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  query_id uuid NOT NULL REFERENCES public.management_queries(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  actor_role text NOT NULL
    CHECK (actor_role IN ('COMPANY_OWNER','COMPANY_DIRECTOR','STATION_MANAGER')),
  event_type text NOT NULL
    CHECK (event_type IN (
      'query_created',
      'manager_response',
      'clarification_requested',
      'resolved',
      'reopened'
    )),
  message text NOT NULL CHECK (length(trim(message)) BETWEEN 1 AND 10000),
  evidence_paths jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_paths) = 'array'),
  status_before text,
  status_after text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX management_queries_company_created_idx
  ON public.management_queries(company_id, created_at DESC);

CREATE INDEX management_queries_manager_status_idx
  ON public.management_queries(assigned_manager_user_id, status, created_at DESC);

CREATE INDEX management_queries_station_created_idx
  ON public.management_queries(station_id, created_at DESC);

CREATE INDEX management_query_events_query_created_idx
  ON public.management_query_events(query_id, created_at ASC, id ASC);

ALTER TABLE public.management_queries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.management_query_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.management_queries FROM public, anon, authenticated;
REVOKE ALL ON public.management_query_events FROM public, anon, authenticated;

GRANT SELECT, INSERT, UPDATE ON public.management_queries TO service_role;
GRANT SELECT, INSERT ON public.management_query_events TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_management_query_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'MANAGEMENT_QUERY_HISTORY_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS management_query_events_no_update
  ON public.management_query_events;
DROP TRIGGER IF EXISTS management_query_events_no_delete
  ON public.management_query_events;

CREATE TRIGGER management_query_events_no_update
  BEFORE UPDATE ON public.management_query_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_management_query_event_mutation();

CREATE TRIGGER management_query_events_no_delete
  BEFORE DELETE ON public.management_query_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_management_query_event_mutation();

COMMENT ON TABLE public.management_queries IS
  'Formal Owner/Director queries assigned to a specific Branch Manager.';

COMMENT ON TABLE public.management_query_events IS
  'Append-only timeline of management query creation, responses and decisions.';

-- Recipient-scoped Realtime alerts. Full notification content remains in
-- the server-mediated notification_inbox; this table only signals new queries.
CREATE TABLE public.management_query_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  query_id uuid NOT NULL REFERENCES public.management_queries(id) ON DELETE RESTRICT,
  recipient_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  station_id uuid NOT NULL REFERENCES public.stations(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX management_query_alerts_recipient_created_idx
  ON public.management_query_alerts(recipient_user_id, created_at DESC);

ALTER TABLE public.management_query_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS management_query_alerts_recipient_select
  ON public.management_query_alerts;

CREATE POLICY management_query_alerts_recipient_select
  ON public.management_query_alerts
  FOR SELECT TO authenticated
  USING (recipient_user_id = auth.uid());

REVOKE ALL ON TABLE public.management_query_alerts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.management_query_alerts TO authenticated;
GRANT SELECT, INSERT ON TABLE public.management_query_alerts TO service_role;

-- Enable Postgres Changes only when the Supabase Realtime publication exists.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'management_query_alerts'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.management_query_alerts';
  END IF;
END;
$$;


-- Atomically create a formal query, assign the active Branch Manager,
-- record the timeline/audit events, and deliver the manager's alert.
CREATE OR REPLACE FUNCTION public.create_management_query(
  p_actor_user_id uuid,
  p_station_id uuid,
  p_subject text,
  p_details text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_station public.stations%ROWTYPE;
  v_manager_ids uuid[];
  v_manager_id uuid;
  v_actor_role text;
  v_actor_name text;
  v_manager_name text;
  v_query_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_station_id IS NULL
     OR length(trim(coalesce(p_subject, ''))) NOT BETWEEN 3 AND 180
     OR length(trim(coalesce(p_details, ''))) NOT BETWEEN 3 AND 10000 THEN
    RAISE EXCEPTION 'INVALID_MANAGEMENT_QUERY_INPUT';
  END IF;

  SELECT role INTO v_actor_role
  FROM public.company_members
  WHERE user_id = p_actor_user_id
    AND status = 'active'
    AND role IN ('COMPANY_OWNER', 'COMPANY_DIRECTOR')
    AND company_id = (
      SELECT company_id FROM public.stations WHERE id = p_station_id
    )
  LIMIT 1;

  IF v_actor_role IS NULL THEN
    RAISE EXCEPTION 'MANAGEMENT_QUERY_CREATION_FORBIDDEN';
  END IF;

  SELECT * INTO v_station
  FROM public.stations
  WHERE id = p_station_id
  FOR UPDATE;

  IF NOT FOUND OR v_station.status <> 'active' THEN
    RAISE EXCEPTION 'MANAGEMENT_QUERY_STATION_UNAVAILABLE';
  END IF;

  SELECT array_agg(user_id) INTO v_manager_ids
  FROM public.station_members
  WHERE station_id = p_station_id
    AND role = 'STATION_MANAGER'
    AND status = 'active';

  IF coalesce(cardinality(v_manager_ids), 0) = 0 THEN
    RAISE EXCEPTION 'ACTIVE_BRANCH_MANAGER_NOT_FOUND';
  ELSIF cardinality(v_manager_ids) <> 1 THEN
    RAISE EXCEPTION 'MULTIPLE_ACTIVE_BRANCH_MANAGERS';
  END IF;

  v_manager_id := v_manager_ids[1];

  SELECT coalesce(
    nullif(trim(raw_user_meta_data->>'full_name'), ''),
    nullif(trim(raw_user_meta_data->>'name'), ''),
    nullif(trim(raw_user_meta_data->>'display_name'), ''),
    'Company leadership'
  )
  INTO v_actor_name
  FROM auth.users
  WHERE id = p_actor_user_id;

  INSERT INTO public.management_queries (
    company_id, station_id, assigned_manager_user_id,
    created_by, subject, details
  )
  VALUES (
    v_station.company_id, p_station_id, v_manager_id,
    p_actor_user_id, trim(p_subject), trim(p_details)
  )
  RETURNING id INTO v_query_id;

  INSERT INTO public.management_query_events (
    query_id, actor_user_id, actor_role, event_type,
    message, status_before, status_after
  )
  VALUES (
    v_query_id, p_actor_user_id, v_actor_role, 'query_created',
    trim(p_details), NULL, 'awaiting_manager_response'
  );

  INSERT INTO public.notification_inbox (
    user_id, company_id, station_id, fingerprint,
    title, message, severity, notification_type, action_path,
    sender_user_id, message_type
  )
  VALUES (
    v_manager_id, v_station.company_id, p_station_id,
    'management-query-created:' || v_query_id::text,
    'New management query: ' || trim(p_subject),
    'A formal query concerning ' || v_station.name ||
      ' was issued by ' || v_actor_name || '. Please review and respond.',
    'warning', 'management_query', '/management-queries',
    p_actor_user_id, 'system'
  );

  INSERT INTO public.management_query_alerts (
    query_id, recipient_user_id, company_id, station_id
  )
  VALUES (
    v_query_id, v_manager_id, v_station.company_id, p_station_id
  );

  INSERT INTO public.audit_events (
    company_id, station_id, actor_user_id, action,
    entity_type, entity_id, metadata
  )
  VALUES (
    v_station.company_id, p_station_id, p_actor_user_id,
    'MANAGEMENT_QUERY_CREATED', 'management_query', v_query_id::text,
    jsonb_build_object(
      'actor_role', v_actor_role,
      'branch_name', v_station.name,
      'assigned_manager_user_id', v_manager_id,
      'subject', trim(p_subject),
      'status_after', 'awaiting_manager_response',
      'submission_category', 'management_query'
    )
  );

  RETURN v_query_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_management_query(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_management_query(uuid, uuid, text, text)
  TO service_role;


-- Serialize manager reassignment with management-query creation.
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

  -- Must match the station lock used by create_management_query.
  SELECT *
  INTO v_station
  FROM public.stations
  WHERE id = v_inv.station_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Station not found';
  END IF;

  IF v_inv.role = 'STATION_MANAGER' THEN
    UPDATE public.station_members
    SET status = 'removed', updated_at = now()
    WHERE station_id = v_inv.station_id
      AND role = 'STATION_MANAGER'
      AND status = 'active'
      AND user_id <> p_actor_user_id;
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

-- Enforce management-query lifecycle transitions and immutable accountability.
CREATE OR REPLACE FUNCTION public.transition_management_query(
  p_actor_user_id uuid,
  p_query_id uuid,
  p_action text,
  p_message text,
  p_evidence_paths jsonb DEFAULT '[]'::jsonb
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_query public.management_queries%ROWTYPE;
  v_station public.stations%ROWTYPE;
  v_actor_role text;
  v_event_type text;
  v_next_status text;
  v_before text;
BEGIN
  IF p_actor_user_id IS NULL OR p_query_id IS NULL
     OR length(trim(coalesce(p_message, ''))) NOT BETWEEN 1 AND 10000
     OR p_action IS NULL
     OR p_action NOT IN (
       'manager_response',
       'clarification_requested',
       'resolved',
       'reopened'
     )
     OR p_evidence_paths IS NULL
     OR jsonb_typeof(p_evidence_paths) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_MANAGEMENT_QUERY_TRANSITION';
  END IF;

  SELECT * INTO v_query
  FROM public.management_queries
  WHERE id = p_query_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MANAGEMENT_QUERY_NOT_FOUND';
  END IF;

  SELECT * INTO v_station
  FROM public.stations
  WHERE id = v_query.station_id;

  IF NOT FOUND OR v_station.company_id <> v_query.company_id THEN
    RAISE EXCEPTION 'MANAGEMENT_QUERY_STATION_INVALID';
  END IF;

  v_before := v_query.status;

  IF p_action = 'manager_response' THEN
    IF v_query.assigned_manager_user_id <> p_actor_user_id THEN
      RAISE EXCEPTION 'MANAGEMENT_QUERY_MANAGER_FORBIDDEN';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.station_members sm
      WHERE sm.station_id = v_query.station_id
        AND sm.user_id = p_actor_user_id
        AND sm.role = 'STATION_MANAGER'
        AND sm.status = 'active'
    ) THEN
      RAISE EXCEPTION 'MANAGEMENT_QUERY_MANAGER_FORBIDDEN';
    END IF;

    IF v_before NOT IN (
      'awaiting_manager_response',
      'clarification_required',
      'reopened'
    ) THEN
      RAISE EXCEPTION 'MANAGEMENT_QUERY_RESPONSE_NOT_ALLOWED';
    END IF;

    v_actor_role := 'STATION_MANAGER';
    v_event_type := 'manager_response';
    v_next_status := 'response_submitted';

  ELSE
    SELECT role INTO v_actor_role
    FROM public.company_members
    WHERE company_id = v_query.company_id
      AND user_id = p_actor_user_id
      AND status = 'active'
      AND role IN ('COMPANY_OWNER', 'COMPANY_DIRECTOR')
    LIMIT 1;

    IF v_actor_role IS NULL THEN
      RAISE EXCEPTION 'MANAGEMENT_QUERY_LEADERSHIP_FORBIDDEN';
    END IF;

    IF p_action = 'clarification_requested' THEN
      IF v_before <> 'response_submitted' THEN
        RAISE EXCEPTION 'MANAGEMENT_QUERY_CLARIFICATION_NOT_ALLOWED';
      END IF;
      v_event_type := 'clarification_requested';
      v_next_status := 'clarification_required';

    ELSIF p_action = 'resolved' THEN
      IF v_before <> 'response_submitted' THEN
        RAISE EXCEPTION 'MANAGEMENT_QUERY_RESOLUTION_NOT_ALLOWED';
      END IF;
      v_event_type := 'resolved';
      v_next_status := 'resolved';

    ELSIF p_action = 'reopened' THEN
      IF v_before <> 'resolved' THEN
        RAISE EXCEPTION 'MANAGEMENT_QUERY_REOPEN_NOT_ALLOWED';
      END IF;
      v_event_type := 'reopened';
      v_next_status := 'reopened';
    END IF;
  END IF;

  IF p_action <> 'manager_response'
     AND p_evidence_paths <> '[]'::jsonb THEN
    RAISE EXCEPTION 'EVIDENCE_NOT_ALLOWED_FOR_THIS_ACTION';
  END IF;

  UPDATE public.management_queries
  SET status = v_next_status,
      updated_at = now(),
      resolved_at = CASE
        WHEN v_next_status = 'resolved' THEN now()
        ELSE NULL
      END
  WHERE id = p_query_id;

  INSERT INTO public.management_query_events (
    query_id, actor_user_id, actor_role, event_type,
    message, evidence_paths, status_before, status_after
  )
  VALUES (
    p_query_id, p_actor_user_id, v_actor_role, v_event_type,
    trim(p_message), p_evidence_paths, v_before, v_next_status
  );

  INSERT INTO public.audit_events (
    company_id, station_id, actor_user_id, action,
    entity_type, entity_id, metadata
  )
  VALUES (
    v_query.company_id, v_query.station_id, p_actor_user_id,
    'MANAGEMENT_QUERY_' || upper(v_event_type),
    'management_query', p_query_id::text,
    jsonb_build_object(
      'actor_role', v_actor_role,
      'branch_name', v_station.name,
      'assigned_manager_user_id', v_query.assigned_manager_user_id,
      'subject', v_query.subject,
      'status_before', v_before,
      'status_after', v_next_status,
      'submission_category', 'management_query'
    )
  );

  RETURN v_next_status;
END;
$$;

REVOKE ALL ON FUNCTION public.transition_management_query(
  uuid, uuid, text, text, jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.transition_management_query(
  uuid, uuid, text, text, jsonb
) TO service_role;

-- Deliver follow-up management-query notifications atomically with timeline events.
CREATE OR REPLACE FUNCTION public.notify_management_query_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_query public.management_queries%ROWTYPE;
  v_station public.stations%ROWTYPE;
  v_actor_name text;
  v_manager_name text;
  v_title text;
  v_message text;
  v_recipient record;
BEGIN
  IF NEW.event_type = 'query_created' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_query
  FROM public.management_queries
  WHERE id = NEW.query_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MANAGEMENT_QUERY_NOT_FOUND_FOR_NOTIFICATION';
  END IF;

  SELECT * INTO v_station
  FROM public.stations
  WHERE id = v_query.station_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MANAGEMENT_QUERY_STATION_NOT_FOUND_FOR_NOTIFICATION';
  END IF;

  SELECT coalesce(
    nullif(trim(raw_user_meta_data->>'full_name'), ''),
    nullif(trim(raw_user_meta_data->>'name'), ''),
    nullif(trim(raw_user_meta_data->>'display_name'), ''),
    'Name unavailable'
  )
  INTO v_actor_name
  FROM auth.users
  WHERE id = NEW.actor_user_id;

  v_actor_name := coalesce(v_actor_name, 'Name unavailable');

  SELECT coalesce(
    nullif(trim(raw_user_meta_data->>'full_name'), ''),
    nullif(trim(raw_user_meta_data->>'name'), ''),
    nullif(trim(raw_user_meta_data->>'display_name'), ''),
    'Name unavailable'
  )
  INTO v_manager_name
  FROM auth.users
  WHERE id = v_query.assigned_manager_user_id;

  v_manager_name := coalesce(v_manager_name, 'Name unavailable');

  v_title := CASE NEW.event_type
    WHEN 'manager_response' THEN 'Management query response submitted'
    WHEN 'clarification_requested' THEN 'Management query clarification requested'
    WHEN 'resolved' THEN 'Management query resolved'
    WHEN 'reopened' THEN 'Management query reopened'
    ELSE 'Management query updated'
  END;

  v_message := CASE NEW.event_type
    WHEN 'manager_response' THEN
      v_actor_name || ' submitted a response for "' || v_query.subject ||
      '" at ' || v_station.name || ' (Branch Manager: ' || v_manager_name || '). ' || NEW.message
    WHEN 'clarification_requested' THEN
      v_actor_name || ' requested clarification on "' || v_query.subject ||
      '" at ' || v_station.name || ' (Branch Manager: ' || v_manager_name || '). ' || NEW.message
    WHEN 'resolved' THEN
      v_actor_name || ' resolved "' || v_query.subject ||
      '" at ' || v_station.name || ' (Branch Manager: ' || v_manager_name || '). ' || NEW.message
    WHEN 'reopened' THEN
      v_actor_name || ' reopened "' || v_query.subject ||
      '" at ' || v_station.name || ' (Branch Manager: ' || v_manager_name || '). ' || NEW.message
    ELSE
      v_actor_name || ' updated "' || v_query.subject ||
      '" at ' || v_station.name || ' (Branch Manager: ' || v_manager_name || '). ' || NEW.message
  END;

  IF NEW.event_type = 'manager_response' THEN
    FOR v_recipient IN
      SELECT DISTINCT cm.user_id
      FROM public.company_members cm
      WHERE cm.company_id = v_query.company_id
        AND cm.status = 'active'
        AND cm.role IN ('COMPANY_OWNER', 'COMPANY_DIRECTOR')
        AND cm.user_id <> NEW.actor_user_id
    LOOP
      INSERT INTO public.notification_inbox (
        user_id, company_id, station_id, fingerprint,
        title, message, severity, notification_type, action_path,
        sender_user_id, message_type
      )
      VALUES (
        v_recipient.user_id, v_query.company_id, v_query.station_id,
        'management-query-event:' || NEW.id::text || ':' || v_recipient.user_id::text,
        v_title, v_message, 'info', 'management_query',
        '/management-queries', NEW.actor_user_id, 'system'
      )
      ON CONFLICT (user_id, fingerprint) DO NOTHING;

      INSERT INTO public.management_query_alerts (
        query_id, recipient_user_id, company_id, station_id
      )
      VALUES (
        v_query.id, v_recipient.user_id, v_query.company_id, v_query.station_id
      );
    END LOOP;
  ELSE
    IF v_query.assigned_manager_user_id <> NEW.actor_user_id THEN
      INSERT INTO public.notification_inbox (
        user_id, company_id, station_id, fingerprint,
        title, message, severity, notification_type, action_path,
        sender_user_id, message_type
      )
      VALUES (
        v_query.assigned_manager_user_id,
        v_query.company_id, v_query.station_id,
        'management-query-event:' || NEW.id::text || ':' ||
          v_query.assigned_manager_user_id::text,
        v_title, v_message, 'warning', 'management_query',
        '/management-queries', NEW.actor_user_id, 'system'
      )
      ON CONFLICT (user_id, fingerprint) DO NOTHING;

      INSERT INTO public.management_query_alerts (
        query_id, recipient_user_id, company_id, station_id
      )
      VALUES (
        v_query.id, v_query.assigned_manager_user_id,
        v_query.company_id, v_query.station_id
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_management_query_event()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS management_query_event_notify
  ON public.management_query_events;

CREATE TRIGGER management_query_event_notify
  AFTER INSERT ON public.management_query_events
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_management_query_event();
