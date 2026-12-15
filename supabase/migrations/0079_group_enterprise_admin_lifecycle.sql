-- Group workspace lifecycle status values already exist in 0071. This migration
-- adds the audit index used by Platform Admin group status operations.
CREATE INDEX IF NOT EXISTS petroleum_group_audit_events_action_time_idx
  ON public.petroleum_group_audit_events(action,created_at DESC);
