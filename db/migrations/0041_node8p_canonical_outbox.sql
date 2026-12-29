-- Staged handoff schema; no historical backfill or runtime activation.
CREATE TABLE public.canonical_measurement_outbox (
  canonical_record_id uuid PRIMARY KEY REFERENCES public.canonical_evidence_records(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT canonical_outbox_processed_order CHECK (processed_at IS NULL OR processed_at >= created_at)
);
CREATE INDEX canonical_measurement_outbox_pending_idx
  ON public.canonical_measurement_outbox(created_at, canonical_record_id)
  WHERE processed_at IS NULL;
REVOKE ALL ON public.canonical_measurement_outbox FROM PUBLIC;
GRANT INSERT (canonical_record_id) ON public.canonical_measurement_outbox TO baykush_ingest;
GRANT SELECT, UPDATE (processed_at) ON public.canonical_measurement_outbox TO baykush_projection;
-- No DELETE, broad measurement write grant, or API exposure.
