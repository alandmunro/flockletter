BEGIN;
-- Old rows cannot distinguish an internal audience group from the whole brand.
-- Keep them unclassified. Never guess a comparison baseline for those rows.
ALTER TABLE public.customer_deliveries ADD COLUMN IF NOT EXISTS review_context jsonb;
CREATE INDEX IF NOT EXISTS delivery_review_audience ON public.customer_deliveries
  (workspace_id,brand_id,(review_context->>'segment'),approved_at DESC)
  WHERE review_context IS NOT NULL AND approved_at IS NOT NULL;
COMMIT;
