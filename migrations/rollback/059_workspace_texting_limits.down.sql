BEGIN;
ALTER TABLE public.sms_workspace_profile DROP COLUMN IF EXISTS owner_limits;
COMMIT;
