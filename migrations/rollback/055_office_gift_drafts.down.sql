BEGIN;
-- Preserve saved private drafts during an application rollback.
LOCK TABLE public.office_gift_drafts IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.office_gift_drafts NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.office_gift_drafts) THEN
    RAISE EXCEPTION 'Retain office gift drafts before rolling back this migration';
  END IF;
END $$;
DROP TABLE IF EXISTS public.office_gift_drafts;
COMMIT;
