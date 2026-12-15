-- HySmart Station v2.34.0: Group Enterprise deployment and customer acceptance.
-- Delivery records are separate from subscription activation and preserve company tenancy.
CREATE TABLE IF NOT EXISTS public.petroleum_group_deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL UNIQUE REFERENCES public.petroleum_groups(id) ON DELETE RESTRICT,
  contracting_entity text,
  contract_reference text,
  implementation_owner text,
  target_go_live_date date,
  deployment_status text NOT NULL DEFAULT 'planning' CHECK (deployment_status IN ('planning','onboarding','validation','customer_acceptance','live','on_hold','completed')),
  scope_notes text,
  customer_acceptance_note text,
  customer_accepted_by uuid REFERENCES auth.users(id),
  customer_accepted_at timestamptz,
  created_by uuid NOT NULL REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.petroleum_group_deployment_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deployment_id uuid NOT NULL REFERENCES public.petroleum_group_deployments(id) ON DELETE CASCADE,
  milestone_code text NOT NULL CHECK (milestone_code IN ('contract_scope','company_onboarding','station_allocation','group_access','company_operations','data_migration','integrations','role_training','end_to_end_testing','customer_acceptance')),
  title text NOT NULL,
  description text NOT NULL,
  status text NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started','in_progress','blocked','completed')),
  owner_role text NOT NULL DEFAULT 'HYSMART_IMPLEMENTATION',
  due_date date,
  evidence_reference text,
  notes text,
  completed_by uuid REFERENCES auth.users(id),
  completed_at timestamptz,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(deployment_id,milestone_code)
);
CREATE INDEX IF NOT EXISTS petroleum_group_deployments_status_idx ON public.petroleum_group_deployments(deployment_status,updated_at DESC);
CREATE INDEX IF NOT EXISTS petroleum_group_deployment_milestones_idx ON public.petroleum_group_deployment_milestones(deployment_id,sort_order);
ALTER TABLE public.petroleum_group_deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_group_deployment_milestones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.petroleum_group_deployments,public.petroleum_group_deployment_milestones FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.petroleum_group_deployments,public.petroleum_group_deployment_milestones TO service_role;

CREATE OR REPLACE FUNCTION public.create_petroleum_group_deployment(
  p_group_id uuid, p_actor_user_id uuid, p_contracting_entity text DEFAULT NULL,
  p_contract_reference text DEFAULT NULL, p_implementation_owner text DEFAULT NULL,
  p_target_go_live_date date DEFAULT NULL, p_scope_notes text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_deployment_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN RAISE EXCEPTION 'GROUP_PLATFORM_ADMIN_REQUIRED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_groups g JOIN public.petroleum_group_subscriptions s ON s.group_id=g.id WHERE g.id=p_group_id AND g.status='active' AND s.status='active' AND s.current_period_end>now()) THEN RAISE EXCEPTION 'GROUP_NOT_ACTIVE'; END IF;
  INSERT INTO public.petroleum_group_deployments(group_id,contracting_entity,contract_reference,implementation_owner,target_go_live_date,scope_notes,created_by)
  VALUES(p_group_id,nullif(trim(p_contracting_entity),''),nullif(trim(p_contract_reference),''),nullif(trim(p_implementation_owner),''),p_target_go_live_date,nullif(trim(p_scope_notes),''),p_actor_user_id)
  ON CONFLICT(group_id) DO UPDATE SET contracting_entity=coalesce(EXCLUDED.contracting_entity,petroleum_group_deployments.contracting_entity),contract_reference=coalesce(EXCLUDED.contract_reference,petroleum_group_deployments.contract_reference),implementation_owner=coalesce(EXCLUDED.implementation_owner,petroleum_group_deployments.implementation_owner),target_go_live_date=coalesce(EXCLUDED.target_go_live_date,petroleum_group_deployments.target_go_live_date),scope_notes=coalesce(EXCLUDED.scope_notes,petroleum_group_deployments.scope_notes),updated_at=now()
  RETURNING id INTO v_deployment_id;
  INSERT INTO public.petroleum_group_deployment_milestones(deployment_id,milestone_code,title,description,sort_order) VALUES
  (v_deployment_id,'contract_scope','Contract and scope confirmed','Confirm contracting entity, agreed companies/stations, user limits, features, support, renewal and exit terms.',1),
  (v_deployment_id,'company_onboarding','Legal companies onboarded','Register or link each legally separate company after its Company Owner/Director consent.',2),
  (v_deployment_id,'station_allocation','Station capacity allocated','Record and verify each company station allocation against exact group capacity.',3),
  (v_deployment_id,'group_access','Group access configured','Invite Group Owner/Director and scope each Executive/Finance member to authorised companies.',4),
  (v_deployment_id,'company_operations','Company operations configured','Verify each company stations, tanks, pumps, nozzles, products, users and opening balances.',5),
  (v_deployment_id,'data_migration','Agreed data migration validated','Import only agreed data, reconcile it to source records and obtain company sign-off.',6),
  (v_deployment_id,'integrations','Integrations configured and tested','Record each contracted ATG, payment, accounting or external integration and its test result.',7),
  (v_deployment_id,'role_training','Role-based training completed','Train headquarters, company owners/directors, branch managers and attendants.',8),
  (v_deployment_id,'end_to_end_testing','End-to-end acceptance tests passed','Test sales, shifts, reconciliation, inventory, approvals, reports, access isolation and exceptions.',9),
  (v_deployment_id,'customer_acceptance','Customer deployment acceptance','Obtain customer acceptance only after the agreed scope and deployment tests are complete.',10)
  ON CONFLICT(deployment_id,milestone_code) DO NOTHING;
  RETURN jsonb_build_object('deploymentId',v_deployment_id,'milestonesCreated',10);
END $$;
REVOKE ALL ON FUNCTION public.create_petroleum_group_deployment(uuid,uuid,text,text,text,date,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_petroleum_group_deployment(uuid,uuid,text,text,text,date,text) TO service_role;
COMMENT ON TABLE public.petroleum_group_deployments IS 'Customer-specific Group Enterprise implementation record; subscription activation is not deployment acceptance.';
COMMENT ON TABLE public.petroleum_group_deployment_milestones IS 'Auditable deployment milestones covering legal company onboarding, allocation, access, operations, migration, integrations, training, testing and customer acceptance.';

CREATE OR REPLACE FUNCTION public.accept_petroleum_group_deployment(
  p_group_id uuid,p_actor_user_id uuid,p_acceptance_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_deployment public.petroleum_group_deployments%ROWTYPE; v_incomplete integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_group_members WHERE group_id=p_group_id AND user_id=p_actor_user_id AND status='active' AND role IN ('GROUP_OWNER','GROUP_DIRECTOR')) THEN RAISE EXCEPTION 'GROUP_LEADER_REQUIRED'; END IF;
  IF length(trim(coalesce(p_acceptance_note,'')))<10 THEN RAISE EXCEPTION 'CUSTOMER_ACCEPTANCE_NOTE_REQUIRED'; END IF;
  SELECT * INTO v_deployment FROM public.petroleum_group_deployments WHERE group_id=p_group_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_DEPLOYMENT_NOT_FOUND'; END IF;
  IF v_deployment.customer_accepted_at IS NOT NULL THEN RETURN jsonb_build_object('alreadyAccepted',true,'deploymentId',v_deployment.id,'acceptedAt',v_deployment.customer_accepted_at); END IF;
  SELECT count(*) INTO v_incomplete FROM public.petroleum_group_deployment_milestones WHERE deployment_id=v_deployment.id AND milestone_code<>'customer_acceptance' AND status<>'completed';
  IF v_incomplete>0 THEN RAISE EXCEPTION 'DEPLOYMENT_MILESTONES_INCOMPLETE:%',v_incomplete; END IF;
  UPDATE public.petroleum_group_deployment_milestones SET status='completed',completed_by=p_actor_user_id,completed_at=now(),notes=trim(p_acceptance_note),updated_at=now() WHERE deployment_id=v_deployment.id AND milestone_code='customer_acceptance';
  UPDATE public.petroleum_group_deployments SET deployment_status='completed',customer_acceptance_note=trim(p_acceptance_note),customer_accepted_by=p_actor_user_id,customer_accepted_at=now(),updated_at=now() WHERE id=v_deployment.id;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata) VALUES(p_group_id,p_actor_user_id,'GROUP_DEPLOYMENT_CUSTOMER_ACCEPTED','deployment',v_deployment.id,jsonb_build_object('milestonesComplete',true));
  RETURN jsonb_build_object('alreadyAccepted',false,'deploymentId',v_deployment.id,'acceptedAt',now(),'status','completed');
END $$;
REVOKE ALL ON FUNCTION public.accept_petroleum_group_deployment(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.accept_petroleum_group_deployment(uuid,uuid,text) TO service_role;
