-- Staged coverage handoff; legacy reconciliation remains active.
CREATE TABLE public.coverage_run_outbox (
  collection_run_id uuid PRIMARY KEY REFERENCES public.collection_runs(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT coverage_outbox_processed_order CHECK (processed_at IS NULL OR processed_at >= created_at)
);
CREATE INDEX coverage_run_outbox_pending_idx
  ON public.coverage_run_outbox(created_at, collection_run_id)
  WHERE processed_at IS NULL;
REVOKE ALL ON public.coverage_run_outbox FROM PUBLIC;
GRANT SELECT, UPDATE (processed_at) ON public.coverage_run_outbox TO baykush_projection;

-- No direct event insertion grant to runtime writers. The trigger owner
-- performs only the fixed identity insert, using qualified objects.
CREATE FUNCTION public.node8p_capture_terminal_run()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.state NOT IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state IS NOT DISTINCT FROM NEW.state THEN
      RETURN NEW;
    END IF;
  END IF;
  INSERT INTO public.coverage_run_outbox(collection_run_id)
  VALUES (NEW.id)
  ON CONFLICT (collection_run_id) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.node8p_capture_terminal_run() FROM PUBLIC;
CREATE TRIGGER node8p_capture_terminal_run
AFTER INSERT OR UPDATE OF state ON public.collection_runs
FOR EACH ROW EXECUTE FUNCTION public.node8p_capture_terminal_run();
-- No historical backfill, reprocessing semantics change or consumer activation.
