-- Capture every new immutable observation revision, including retractions.
-- Legacy discovery remains active; historical reconciliation follows separately.
CREATE TABLE public.entity_activity_outbox (
  entity_observation_revision_id uuid PRIMARY KEY REFERENCES public.entity_observation_revisions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT activity_outbox_processed_order CHECK (processed_at IS NULL OR processed_at >= created_at)
);
CREATE INDEX entity_activity_outbox_pending_idx
  ON public.entity_activity_outbox(created_at, entity_observation_revision_id)
  WHERE processed_at IS NULL;
REVOKE ALL ON public.entity_activity_outbox FROM PUBLIC;
GRANT SELECT, UPDATE (processed_at) ON public.entity_activity_outbox TO baykush_projection;

-- Fixed, qualified insert only. No direct producer INSERT grant is required.
CREATE FUNCTION public.node8p_capture_activity_observation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.entity_activity_outbox(entity_observation_revision_id)
  VALUES (NEW.id)
  ON CONFLICT (entity_observation_revision_id) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.node8p_capture_activity_observation() FROM PUBLIC;
CREATE TRIGGER node8p_capture_activity_observation
AFTER INSERT ON public.entity_observation_revisions
FOR EACH ROW EXECUTE FUNCTION public.node8p_capture_activity_observation();
-- No historical backfill, policy filtering, or consumer activation.
