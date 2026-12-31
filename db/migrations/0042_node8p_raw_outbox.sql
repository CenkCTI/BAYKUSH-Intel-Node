-- Staged RAW handoff; no historical backfill or runtime activation.
CREATE TABLE public.raw_measurement_outbox (
  raw_record_id uuid PRIMARY KEY REFERENCES public.raw_source_records(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT raw_outbox_processed_order CHECK (processed_at IS NULL OR processed_at >= created_at)
);
CREATE INDEX raw_measurement_outbox_pending_idx
  ON public.raw_measurement_outbox(created_at, raw_record_id)
  WHERE processed_at IS NULL;
REVOKE ALL ON public.raw_measurement_outbox FROM PUBLIC;
GRANT INSERT (raw_record_id) ON public.raw_measurement_outbox TO baykush_ingest;
GRANT SELECT, UPDATE (processed_at) ON public.raw_measurement_outbox TO baykush_projection;
-- No DELETE, broad projection grant, or API exposure.
