BEGIN;
LOCK TABLE public.office_gift_drafts IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.office_gift_drafts NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.office_gift_drafts WHERE campaign_id IS NOT NULL OR funding_intent IS NOT NULL) THEN
    RAISE EXCEPTION 'Preserve funded office purchases and invitations before schema rollback';
  END IF;
END $$;
ALTER TABLE public.office_gift_drafts FORCE ROW LEVEL SECURITY;
DROP INDEX IF EXISTS public.office_gift_campaign;
ALTER TABLE public.office_gift_drafts DROP COLUMN handoffs, DROP COLUMN funding_intent, DROP COLUMN campaign_id;
COMMIT;
