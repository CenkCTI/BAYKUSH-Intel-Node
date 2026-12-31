-- Staged NODE-8P.5C novelty handoff. Legacy discovery remains the default.
CREATE FUNCTION public.node8p_capture_novelty_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.node7_entity_capabilities
    WHERE entity_type=NEW.entity_type AND novelty_enabled=true
  ) THEN
    INSERT INTO public.entity_novelty_outbox(entity_history_revision_id)
    VALUES (NEW.id)
    ON CONFLICT (entity_history_revision_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.node8p_capture_novelty_history() FROM PUBLIC;
CREATE TRIGGER node8p_capture_novelty_history
AFTER INSERT ON public.entity_history_revisions
FOR EACH ROW EXECUTE FUNCTION public.node8p_capture_novelty_history();

CREATE TABLE public.entity_novelty_reconciliation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  policy_revision_id uuid NOT NULL REFERENCES public.node7_derivation_policy_revisions(id),
  capability_sha256 char(64) NOT NULL CHECK (capability_sha256 ~ '^[0-9a-f]{64}$'),
  cursor_history_revision_id uuid REFERENCES public.entity_history_revisions(id),
  complete boolean NOT NULL DEFAULT false,
  generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.entity_novelty_reconciliation FROM PUBLIC;
GRANT SELECT, INSERT (singleton,policy_revision_id,capability_sha256),
  UPDATE (policy_revision_id,capability_sha256,cursor_history_revision_id,complete,generation,updated_at)
  ON public.entity_novelty_reconciliation TO baykush_projection;
