-- Staged NODE-8P.5B convergence handoff. Legacy reconciliation remains the default.
CREATE TABLE public.entity_convergence_outbox (
  entity_activity_revision_id uuid PRIMARY KEY REFERENCES public.entity_activity_bucket_revisions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT convergence_outbox_processed_order
    CHECK (processed_at IS NULL OR processed_at >= created_at)
);
CREATE INDEX entity_convergence_outbox_pending_idx
  ON public.entity_convergence_outbox(created_at, entity_activity_revision_id)
  WHERE processed_at IS NULL;
REVOKE ALL ON public.entity_convergence_outbox FROM PUBLIC;
GRANT SELECT, UPDATE (processed_at) ON public.entity_convergence_outbox TO baykush_projection;

CREATE FUNCTION public.node8p_capture_convergence_activity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.entity_convergence_outbox(entity_activity_revision_id)
  VALUES (NEW.id)
  ON CONFLICT (entity_activity_revision_id) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.node8p_capture_convergence_activity() FROM PUBLIC;
CREATE TRIGGER node8p_capture_convergence_activity
AFTER INSERT ON public.entity_activity_bucket_revisions
FOR EACH ROW EXECUTE FUNCTION public.node8p_capture_convergence_activity();

CREATE TABLE public.entity_convergence_reconciliation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  policy_revision_id uuid NOT NULL REFERENCES public.node7_derivation_policy_revisions(id),
  capability_sha256 char(64) NOT NULL CHECK (capability_sha256 ~ '^[0-9a-f]{64}$'),
  cursor_activity_revision_id uuid REFERENCES public.entity_activity_bucket_revisions(id),
  complete boolean NOT NULL DEFAULT false,
  generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.entity_convergence_reconciliation FROM PUBLIC;
GRANT SELECT, INSERT (singleton,policy_revision_id,capability_sha256),
  UPDATE (policy_revision_id,capability_sha256,cursor_activity_revision_id,complete,generation,updated_at)
  ON public.entity_convergence_reconciliation TO baykush_projection;
