// Disjoint, fixed-width-in-count buckets; no individual samples are retained.
export const LATENCY_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000] as const;

export class LatencyHistogram {
  private readonly counts: number[] = Array.from({ length: LATENCY_BUCKETS_MS.length + 1 }, () => 0);
  private count = 0;
  private totalMs = 0;
  private maxMs: number | null = null;

  observe(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const index = LATENCY_BUCKETS_MS.findIndex((bound) => ms <= bound);
    const bucket = index === -1 ? LATENCY_BUCKETS_MS.length : index;
    this.counts[bucket] = (this.counts[bucket] ?? 0) + 1;
    this.count++;
    this.totalMs += ms;
    this.maxMs = Math.max(this.maxMs ?? 0, ms);
  }

  private upperBound(percentile: number): number | null {
    if (this.count === 0) return null;
    const rank = Math.ceil(percentile * this.count);
    let cumulative = 0;
    for (let index = 0; index < LATENCY_BUCKETS_MS.length; index++) {
      cumulative += this.counts[index] ?? 0;
      if (cumulative >= rank) return LATENCY_BUCKETS_MS[index] ?? null;
    }
    // A percentile in the overflow bucket has no finite bucket upper bound.
    return null;
  }

  snapshot() {
    return {
      count: this.count, totalMs: this.totalMs, maxMs: this.maxMs,
      bucketUpperBoundsMs: [...LATENCY_BUCKETS_MS],
      bucketCounts: this.counts.slice(0, LATENCY_BUCKETS_MS.length),
      overflowCount: this.counts[LATENCY_BUCKETS_MS.length] ?? 0,
      p50UpperBoundMs: this.upperBound(0.5),
      p95UpperBoundMs: this.upperBound(0.95),
      p99UpperBoundMs: this.upperBound(0.99),
    };
  }
}
