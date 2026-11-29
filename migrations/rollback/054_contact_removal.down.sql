BEGIN;
SET LOCAL row_security = off;
-- Dropping these markers would republish contacts that owners permanently removed.
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.subscribers WHERE removed_at IS NOT NULL)
    OR EXISTS (SELECT FROM public.sms_contacts WHERE cardinality(removed_from_brands)>0) THEN
    RAISE EXCEPTION 'Cannot roll back contact removal while removal records exist';
  END IF;
END $$;
ALTER TABLE public.subscribers DROP COLUMN removed_at;
ALTER TABLE public.sms_contacts DROP COLUMN removed_from_brands;
COMMIT;
