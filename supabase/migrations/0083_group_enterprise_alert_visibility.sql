-- HySmart Station v2.35.0: indexed source records for scoped, read-only Group Enterprise alert visibility.
-- No alert is synthesized here; the feed reads operational_anomaly_cases created by existing operational controls.
CREATE INDEX IF NOT EXISTS operational_anomaly_cases_company_last_seen_idx
  ON public.operational_anomaly_cases(company_id,last_seen_at DESC);
CREATE INDEX IF NOT EXISTS operational_anomaly_cases_company_severity_status_idx
  ON public.operational_anomaly_cases(company_id,severity,status,last_seen_at DESC);
COMMENT ON INDEX public.operational_anomaly_cases_company_last_seen_idx IS
  'Supports date-bounded Group Enterprise alert visibility without changing source anomaly records.';
COMMENT ON INDEX public.operational_anomaly_cases_company_severity_status_idx IS
  'Supports scoped Group Enterprise severity and status filtering; remediation remains in the company workflow.';
