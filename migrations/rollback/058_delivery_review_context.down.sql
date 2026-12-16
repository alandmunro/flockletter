BEGIN;
DROP INDEX IF EXISTS public.delivery_review_audience;
ALTER TABLE public.customer_deliveries DROP COLUMN IF EXISTS review_context;
COMMIT;
