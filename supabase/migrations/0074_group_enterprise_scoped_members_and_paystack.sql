-- HySmart Station v2.32.0: scoped group executive invitations and Paystack verification.
CREATE TABLE IF NOT EXISTS public.petroleum_group_member_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  invited_email text NOT NULL CHECK (length(trim(invited_email)) BETWEEN 3 AND 320),
  invited_user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('GROUP_DIRECTOR','GROUP_EXECUTIVE','GROUP_FINANCE')),
  company_scope_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  invited_by uuid NOT NULL REFERENCES auth.users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','revoked','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  UNIQUE(group_id,invited_email)
);
CREATE INDEX IF NOT EXISTS petroleum_group_invites_user_idx ON public.petroleum_group_member_invitations(invited_user_id,status);
ALTER TABLE public.petroleum_group_member_invitations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.petroleum_group_member_invitations FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.petroleum_group_member_invitations TO service_role;
