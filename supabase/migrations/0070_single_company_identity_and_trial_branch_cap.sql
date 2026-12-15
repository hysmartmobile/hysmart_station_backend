-- HySmart Station v2.30.7: one account/company identity and one-branch trial.
-- Apply after 0069. Existing auth.users email uniqueness remains authoritative.

-- Company names are unique case-insensitively after trimming and whitespace normalization.
-- Abort safely if historical duplicate names need human reconciliation.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.companies
    GROUP BY lower(regexp_replace(trim(name), '\s+', ' ', 'g'))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'DUPLICATE_COMPANY_NAMES_EXIST: reconcile existing company names before applying v2.30.7';
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS companies_normalized_name_unique
  ON public.companies (lower(regexp_replace(trim(name), '\s+', ' ', 'g')));

-- Enforce one company workspace for a user even if an earlier membership was disabled.
-- A transaction-scoped lock serializes concurrent bootstrap attempts for the same identity/name.
CREATE OR REPLACE FUNCTION public.bootstrap_company_owner(
  p_user_id uuid, p_company_name text, p_company_currency text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  v_company_id uuid;
  v_name text := trim(regexp_replace(coalesce(p_company_name,''), '\s+', ' ', 'g'));
  v_created_at timestamptz := now();
  v_trial_ends_at timestamptz;
  v_currency text := upper(trim(coalesce(p_company_currency,'NGN')));
  v_email text;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION 'AUTHENTICATED_USER_REQUIRED'; END IF;
  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id=p_user_id;
  IF v_email IS NULL THEN RAISE EXCEPTION 'AUTHENTICATED_USER_NOT_FOUND'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('hysmart-company-user:'||p_user_id::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('hysmart-company-name:'||lower(v_name),0));
  IF length(v_name)<2 OR length(v_name)>160 THEN RAISE EXCEPTION 'COMPANY_NAME_INVALID: company name must contain 2–160 characters'; END IF;
  IF v_currency NOT IN ('NGN','USD','CAD','GHS','KES','ZAR','GBP','EUR','AUD','INR','PKR','UGX','TZS','RWF','XOF','XAF','AED') THEN RAISE EXCEPTION 'UNSUPPORTED_COMPANY_CURRENCY'; END IF;
  IF EXISTS (SELECT 1 FROM public.company_members WHERE user_id=p_user_id) THEN
    RAISE EXCEPTION 'ACCOUNT_ALREADY_HAS_COMPANY: this account already belongs to a company';
  END IF;
  IF EXISTS (SELECT 1 FROM public.companies WHERE lower(regexp_replace(trim(name), '\s+', ' ', 'g'))=lower(v_name)) THEN
    RAISE EXCEPTION 'COMPANY_NAME_ALREADY_EXISTS: a company with this name already exists';
  END IF;
  v_trial_ends_at := v_created_at + interval '7 days';
  INSERT INTO public.companies(name,created_by,trial_started_at,trial_ends_at,currency)
    VALUES(v_name,p_user_id,v_created_at,v_trial_ends_at,v_currency) RETURNING id INTO v_company_id;
  INSERT INTO public.company_members(company_id,user_id,role,status)
    VALUES(v_company_id,p_user_id,'COMPANY_OWNER','active');
  INSERT INTO public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_company_id,p_user_id,'COMPANY_CREATED','company',v_company_id::text,
      jsonb_build_object('name',v_name,'currency',v_currency,'trialStartedAt',v_created_at,'trialEndsAt',v_trial_ends_at));
  RETURN jsonb_build_object('companyId',v_company_id,'name',v_name,'currency',v_currency,
    'role','COMPANY_OWNER','trialStartedAt',v_created_at,'trialEndsAt',v_trial_ends_at);
END $$;
REVOKE ALL ON FUNCTION public.bootstrap_company_owner(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bootstrap_company_owner(uuid,text,text) TO service_role;

-- During the seven-day trial, exactly one active filling station can be created.
-- The existing RPC still handles paid plan limits after trial expiry. Company row lock
-- serializes simultaneous requests so two concurrent requests cannot both pass the cap.
DO $$
DECLARE r record; v_def text; v_new text; v_anchor text;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='create_station_for_owner'
  LOOP
    v_def := pg_get_functiondef(r.signature);
    v_anchor := '  if not v_trial_active or exists (select 1 from public.company_subscriptions where company_id=p_company_id and status=''active'' and current_period_end > now()) then';
    IF position(v_anchor in v_def)=0 THEN
      RAISE EXCEPTION 'TRIAL_BRANCH_LIMIT_PATCH_ANCHOR_NOT_FOUND: %',r.signature;
    END IF;
    v_new := replace(v_def, v_anchor,
      '  if v_trial_active then
    select count(*) into v_count from public.stations where company_id=p_company_id;
    if v_count >= 1 then
      raise exception ''TRIAL_BRANCH_LIMIT_REACHED: the seven-day trial permits one filling station only'';
    end if;
  end if;

'||v_anchor);
    IF v_new=v_def THEN RAISE EXCEPTION 'TRIAL_BRANCH_LIMIT_PATCH_FAILED: %',r.signature; END IF;
    EXECUTE v_new;
  END LOOP;
END $$;
