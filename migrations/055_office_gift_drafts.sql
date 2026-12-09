BEGIN;
CREATE TABLE IF NOT EXISTS public.office_gift_drafts (
  workspace_id text NOT NULL,
  brand_id uuid NOT NULL,
  id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  content jsonb NOT NULL,
  last_operation uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, brand_id, id),
  FOREIGN KEY (workspace_id, brand_id) REFERENCES public.brands(workspace_id,id)
);
ALTER TABLE public.office_gift_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.office_gift_drafts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS office_draft_brand_boundary ON public.office_gift_drafts;
CREATE POLICY office_draft_brand_boundary ON public.office_gift_drafts
  USING (workspace_id=current_setting('app.workspace_id',true) AND brand_id::text=current_setting('app.intake_brand_id',true))
  WITH CHECK (workspace_id=current_setting('app.workspace_id',true) AND brand_id::text=current_setting('app.intake_brand_id',true));
REVOKE ALL ON public.office_gift_drafts FROM PUBLIC;
DROP TRIGGER IF EXISTS flockletter_retention_insert_guard ON public.office_gift_drafts;
CREATE TRIGGER flockletter_retention_insert_guard BEFORE INSERT ON public.office_gift_drafts
  FOR EACH ROW EXECUTE FUNCTION public.flockletter_retention_insert_guard();
ALTER TABLE public.office_gift_drafts ENABLE ALWAYS TRIGGER flockletter_retention_insert_guard;
COMMIT;
