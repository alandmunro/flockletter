BEGIN;
-- Historical recipients and opt-out links reference these identities. A removed
-- address remains a suppression record and cannot become sendable on reimport.
ALTER TABLE public.subscribers ADD COLUMN IF NOT EXISTS removed_at timestamptz
  CONSTRAINT removed_contact_is_suppressed
  CHECK (removed_at IS NULL OR state IN ('unsubscribed','hard_bounced','complained'));
-- A number can appear in more than one brand's directory.
ALTER TABLE public.sms_contacts ADD COLUMN IF NOT EXISTS removed_from_brands uuid[] NOT NULL DEFAULT '{}';
COMMIT;
