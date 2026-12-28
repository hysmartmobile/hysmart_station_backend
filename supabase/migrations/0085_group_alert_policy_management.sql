-- HySmart Station v2.37.0: configurable Group Enterprise anomaly escalation policy.
-- Group policies only route notifications; they never resolve or mutate company operational cases.
CREATE TABLE IF NOT EXISTS public.petroleum_group_alert_policies (
  group_id uuid PRIMARY KEY REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  minimum_severity text NOT NULL DEFAULT 'warning' CHECK (minimum_severity IN ('info','warning','critical')),
  notify_in_app boolean NOT NULL DEFAULT true,
  escalation_delays_minutes integer[] NOT NULL DEFAULT ARRAY[60,240,1440],
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT petroleum_group_alert_policy_delays_valid CHECK (
    cardinality(escalation_delays_minutes)=3 AND
    array_position(escalation_delays_minutes,NULL) IS NULL AND
    escalation_delays_minutes[1] BETWEEN 5 AND 10080 AND
    escalation_delays_minutes[2] BETWEEN escalation_delays_minutes[1] AND 10080 AND
    escalation_delays_minutes[3] BETWEEN escalation_delays_minutes[2] AND 10080
  )
);
ALTER TABLE public.petroleum_group_alert_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.petroleum_group_alert_policies FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.petroleum_group_alert_policies TO service_role;
CREATE INDEX IF NOT EXISTS petroleum_group_companies_company_status_idx ON public.petroleum_group_companies(company_id,status);
COMMENT ON TABLE public.petroleum_group_alert_policies IS 'Group-scoped routing preferences for existing operational anomaly cases; source-company workflows remain authoritative.';


-- Independent Group escalation clocks preserve the existing company anomaly schedule.
CREATE TABLE IF NOT EXISTS public.petroleum_group_anomaly_escalations (
  group_id uuid NOT NULL REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  anomaly_case_id uuid NOT NULL REFERENCES public.operational_anomaly_cases(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  station_id uuid NOT NULL REFERENCES public.stations(id) ON DELETE CASCADE,
  escalation_level integer NOT NULL DEFAULT 0 CHECK (escalation_level BETWEEN 0 AND 3),
  next_escalation_at timestamptz,
  last_escalated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(group_id,anomaly_case_id)
);
CREATE INDEX IF NOT EXISTS petroleum_group_anomaly_escalations_due_idx
  ON public.petroleum_group_anomaly_escalations(group_id,next_escalation_at) WHERE next_escalation_at IS NOT NULL;
ALTER TABLE public.petroleum_group_anomaly_escalations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.petroleum_group_anomaly_escalations FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.petroleum_group_anomaly_escalations TO service_role;
COMMENT ON TABLE public.petroleum_group_anomaly_escalations IS 'Independent group notification schedule; does not change source-company operational_anomaly_cases escalation fields.';
