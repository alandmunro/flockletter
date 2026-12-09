BEGIN;
ALTER TABLE public.office_gift_drafts
  ADD COLUMN IF NOT EXISTS campaign_id uuid,
  ADD COLUMN IF NOT EXISTS funding_intent jsonb,
  ADD COLUMN IF NOT EXISTS handoffs jsonb NOT NULL DEFAULT '{}';
CREATE UNIQUE INDEX IF NOT EXISTS office_gift_campaign ON public.office_gift_drafts(workspace_id,campaign_id) WHERE campaign_id IS NOT NULL;
COMMIT;
