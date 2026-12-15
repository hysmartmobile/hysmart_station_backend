-- HySmart Station v2.31.0 — Group Enterprise tenancy foundation.
-- Adds a parent petroleum-group layer without changing existing company tenancy,
-- company_members, station_members, Starter/Multi/Enterprise plans or their limits.
-- Group membership is additive; a user may hold a group role while retaining
-- their existing single-company membership and operational role.

CREATE TABLE IF NOT EXISTS public.petroleum_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 180),
  legal_name text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended','closed')),
  created_by uuid NOT NULL REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_groups_normalized_name_unique
  ON public.petroleum_groups (lower(regexp_replace(trim(name), '\s+', ' ', 'g')));

CREATE TABLE IF NOT EXISTS public.petroleum_group_members (
  group_id uuid NOT NULL REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('GROUP_OWNER','GROUP_DIRECTOR','GROUP_EXECUTIVE','GROUP_FINANCE')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','suspended','removed')),
  company_scope_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  invited_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id,user_id)
);
CREATE INDEX IF NOT EXISTS petroleum_group_members_user_idx
  ON public.petroleum_group_members(user_id,status);

CREATE TABLE IF NOT EXISTS public.petroleum_group_companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  company_id uuid NOT NULL UNIQUE REFERENCES public.companies(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended','removed')),
  station_limit integer NOT NULL CHECK (station_limit >= 1),
  linked_by uuid NOT NULL REFERENCES auth.users(id),
  linked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(group_id,company_id)
);
CREATE INDEX IF NOT EXISTS petroleum_group_companies_group_idx
  ON public.petroleum_group_companies(group_id,status);

CREATE TABLE IF NOT EXISTS public.petroleum_group_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL UNIQUE REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  plan text NOT NULL DEFAULT 'group_enterprise' CHECK (plan = 'group_enterprise'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','past_due','suspended','cancelled','expired')),
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  company_limit integer NOT NULL CHECK (company_limit >= 2),
  station_limit integer NOT NULL CHECK (station_limit >= 2),
  current_period_start timestamptz,
  current_period_end timestamptz,
  accepted_quote_id uuid,
  activated_by uuid REFERENCES auth.users(id),
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status <> 'active') OR (current_period_start IS NOT NULL AND current_period_end IS NOT NULL AND current_period_end > current_period_start))
);
CREATE INDEX IF NOT EXISTS petroleum_group_subscriptions_status_idx
  ON public.petroleum_group_subscriptions(status,current_period_end);

CREATE TABLE IF NOT EXISTS public.petroleum_group_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS petroleum_group_audit_events_group_time_idx
  ON public.petroleum_group_audit_events(group_id,created_at DESC);

-- Company and group records are never merged. A company may belong to at most
-- one active group, and its existing company_id remains the tenant boundary.
CREATE OR REPLACE FUNCTION public.enforce_group_company_capacity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_sub public.petroleum_group_subscriptions%ROWTYPE; v_company_count integer; v_station_count integer;
BEGIN
  IF NEW.status <> 'active' THEN RETURN NEW; END IF;
  SELECT * INTO v_sub FROM public.petroleum_group_subscriptions
   WHERE group_id=NEW.group_id AND status='active' AND current_period_end > now() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_SUBSCRIPTION_REQUIRED: an active Group Enterprise subscription is required'; END IF;
  SELECT count(*) INTO v_company_count FROM public.petroleum_group_companies
   WHERE group_id=NEW.group_id AND status='active' AND id<>coalesce(NEW.id,'00000000-0000-0000-0000-000000000000'::uuid);
  IF v_company_count >= v_sub.company_limit THEN RAISE EXCEPTION 'GROUP_COMPANY_LIMIT_REACHED'; END IF;
  SELECT count(*) INTO v_station_count FROM public.stations s
   WHERE s.company_id=NEW.company_id AND s.status='active';
  IF v_station_count > NEW.station_limit THEN RAISE EXCEPTION 'COMPANY_STATION_ALLOCATION_TOO_LOW'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS petroleum_group_company_capacity_guard ON public.petroleum_group_companies;
CREATE TRIGGER petroleum_group_company_capacity_guard
  BEFORE INSERT OR UPDATE OF group_id,company_id,status,station_limit
  ON public.petroleum_group_companies
  FOR EACH ROW EXECUTE FUNCTION public.enforce_group_company_capacity();

-- Group subscription totals are checked on every company link change. Actual
-- station creation is enforced by migration 0072 at the existing owner RPC.
CREATE OR REPLACE FUNCTION public.enforce_group_total_station_allocation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_group_id uuid; v_limit integer; v_total integer;
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  v_group_id := NEW.group_id;
  SELECT station_limit INTO v_limit FROM public.petroleum_group_subscriptions
   WHERE group_id=v_group_id AND status='active' AND current_period_end > now();
  IF v_limit IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.petroleum_group_companies WHERE group_id=v_group_id AND status='active') THEN
      RAISE EXCEPTION 'GROUP_SUBSCRIPTION_REQUIRED';
    END IF;
    RETURN NEW;
  END IF;
  SELECT coalesce(sum(station_limit),0) INTO v_total FROM public.petroleum_group_companies
   WHERE group_id=v_group_id AND status='active'
     AND id<>coalesce(NEW.id,OLD.id,'00000000-0000-0000-0000-000000000000'::uuid);
  IF TG_OP <> 'DELETE' AND NEW.status='active' THEN v_total := v_total + NEW.station_limit; END IF;
  IF v_total > v_limit THEN RAISE EXCEPTION 'GROUP_STATION_LIMIT_REACHED'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS petroleum_group_total_station_allocation_guard ON public.petroleum_group_companies;
CREATE TRIGGER petroleum_group_total_station_allocation_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.petroleum_group_companies
  FOR EACH ROW EXECUTE FUNCTION public.enforce_group_total_station_allocation();

-- A negotiated subscription cannot be reduced below the currently allocated
-- companies or stations. Existing capacity must be renegotiated before reduction.
CREATE OR REPLACE FUNCTION public.guard_petroleum_group_subscription_capacity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_company_count integer; v_allocated_stations integer;
BEGIN
  IF NEW.status='active' THEN
    SELECT count(*),coalesce(sum(station_limit),0)
      INTO v_company_count,v_allocated_stations
      FROM public.petroleum_group_companies
      WHERE group_id=NEW.group_id AND status='active';
    IF v_company_count > NEW.company_limit THEN
      RAISE EXCEPTION 'GROUP_COMPANY_LIMIT_BELOW_CURRENT_ALLOCATION';
    END IF;
    IF v_allocated_stations > NEW.station_limit THEN
      RAISE EXCEPTION 'GROUP_STATION_LIMIT_BELOW_CURRENT_ALLOCATION';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS petroleum_group_subscription_capacity_guard ON public.petroleum_group_subscriptions;
CREATE TRIGGER petroleum_group_subscription_capacity_guard
  BEFORE INSERT OR UPDATE OF status,company_limit,station_limit,group_id
  ON public.petroleum_group_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.guard_petroleum_group_subscription_capacity();

ALTER TABLE public.petroleum_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_group_companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_group_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_group_audit_events ENABLE ROW LEVEL SECURITY;

-- SECURITY DEFINER helpers avoid recursive RLS evaluation when policies inspect
-- group membership. They expose only boolean authorization decisions.
CREATE OR REPLACE FUNCTION public.is_active_petroleum_group_member(p_group_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp SET row_security=off AS $$
  SELECT EXISTS (SELECT 1 FROM public.petroleum_group_members gm
    WHERE gm.group_id=p_group_id AND gm.user_id=auth.uid() AND gm.status='active')
$$;
CREATE OR REPLACE FUNCTION public.is_petroleum_group_leader(p_group_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp SET row_security=off AS $$
  SELECT EXISTS (SELECT 1 FROM public.petroleum_group_members gm
    WHERE gm.group_id=p_group_id AND gm.user_id=auth.uid() AND gm.status='active'
      AND gm.role IN ('GROUP_OWNER','GROUP_DIRECTOR'))
$$;
CREATE OR REPLACE FUNCTION public.has_petroleum_group_company_scope(p_group_id uuid,p_company_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp SET row_security=off AS $$
  SELECT EXISTS (SELECT 1 FROM public.petroleum_group_members gm
    WHERE gm.group_id=p_group_id AND gm.user_id=auth.uid() AND gm.status='active'
      AND (gm.role IN ('GROUP_OWNER','GROUP_DIRECTOR') OR p_company_id=ANY(gm.company_scope_ids)))
$$;
REVOKE ALL ON FUNCTION public.is_active_petroleum_group_member(uuid),
  public.is_petroleum_group_leader(uuid),public.has_petroleum_group_company_scope(uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.is_active_petroleum_group_member(uuid),
  public.is_petroleum_group_leader(uuid),public.has_petroleum_group_company_scope(uuid,uuid) TO authenticated,service_role;

-- Authenticated users can read only groups and company links in their assigned scope.
-- All writes remain service-role-only until the guarded Group Enterprise API exists.
DROP POLICY IF EXISTS petroleum_groups_member_read ON public.petroleum_groups;
CREATE POLICY petroleum_groups_member_read ON public.petroleum_groups FOR SELECT TO authenticated
  USING (public.is_active_petroleum_group_member(id));
DROP POLICY IF EXISTS petroleum_group_members_self_read ON public.petroleum_group_members;
CREATE POLICY petroleum_group_members_self_read ON public.petroleum_group_members FOR SELECT TO authenticated
  USING (user_id=auth.uid() OR public.is_petroleum_group_leader(group_id));
DROP POLICY IF EXISTS petroleum_group_companies_member_read ON public.petroleum_group_companies;
CREATE POLICY petroleum_group_companies_member_read ON public.petroleum_group_companies FOR SELECT TO authenticated
  USING (public.has_petroleum_group_company_scope(group_id,company_id));
DROP POLICY IF EXISTS petroleum_group_subscription_member_read ON public.petroleum_group_subscriptions;
CREATE POLICY petroleum_group_subscription_member_read ON public.petroleum_group_subscriptions FOR SELECT TO authenticated
  USING (public.is_petroleum_group_leader(group_id));
DROP POLICY IF EXISTS petroleum_group_audit_leader_read ON public.petroleum_group_audit_events;
CREATE POLICY petroleum_group_audit_leader_read ON public.petroleum_group_audit_events FOR SELECT TO authenticated
  USING (public.is_petroleum_group_leader(group_id));

REVOKE ALL ON public.petroleum_groups,public.petroleum_group_members,public.petroleum_group_companies,
  public.petroleum_group_subscriptions,public.petroleum_group_audit_events FROM anon,authenticated;
GRANT SELECT ON public.petroleum_groups,public.petroleum_group_members,public.petroleum_group_companies,
  public.petroleum_group_subscriptions,public.petroleum_group_audit_events TO authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.petroleum_groups,public.petroleum_group_members,
  public.petroleum_group_companies,public.petroleum_group_subscriptions,public.petroleum_group_audit_events TO service_role;

COMMENT ON TABLE public.petroleum_groups IS 'Parent workspace for a petroleum group; separate from existing company workspaces.';
COMMENT ON TABLE public.petroleum_group_companies IS 'Links independent company tenants to one group; company_id remains the operational data boundary.';
COMMENT ON TABLE public.petroleum_group_members IS 'Group-level roles and explicit company scopes; does not replace company_members or station_members.';
COMMENT ON TABLE public.petroleum_group_subscriptions IS 'Negotiated Group Enterprise entitlement with exact company and station capacity.';
