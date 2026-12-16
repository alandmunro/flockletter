BEGIN;
ALTER TABLE public.sms_workspace_profile ADD COLUMN IF NOT EXISTS owner_limits jsonb;
COMMIT;
