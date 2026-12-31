import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { LatencyHistogram } from "../runtime/performance-metrics.js";
import { classifyWorkerError } from "../runtime/worker-telemetry.js";

function failures() { return { statementTimeout: 0, queryCanceled: 0, lockTimeout: 0, other: 0 }; }

// Pool event observations cover the real client borrow interval, including
// direct pool.query and explicit transactions. They are NOT SQL execution time.
export class DatabasePoolTelemetry {
  private readonly epoch = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private readonly startMs: number;
  private readonly borrowedAt = new WeakMap<object, number>();
  private readonly lease = new LatencyHistogram();
  private readonly acquire = new LatencyHistogram();
  private readonly transactions = new LatencyHistogram();
  private readonly leaseErrors = failures();
  private readonly acquireErrors = failures();
  private readonly transactionErrors = failures();
  private acquired = 0;
  private released = 0;
  private unmatchedReleases = 0;

  constructor(private readonly clock: () => number = () => performance.now()) {
    this.startMs = clock();
  }

  onAcquire(client: object): void {
    this.acquired++;
    this.borrowedAt.set(client, this.clock());
  }

  onRelease(error: unknown, client: object): void {
    this.released++;
    const started = this.borrowedAt.get(client);
    this.borrowedAt.delete(client);
    if (started === undefined) this.unmatchedReleases++;
    else this.lease.observe(Math.max(0, this.clock() - started));
    if (error !== null && error !== undefined) this.leaseErrors[classifyWorkerError(error)]++;
  }

  async measureAcquire<T>(work: () => Promise<T>): Promise<T> {
    const started = this.clock();
    try { return await work(); }
    catch (error) { this.acquireErrors[classifyWorkerError(error)]++; throw error; }
    finally { this.acquire.observe(Math.max(0, this.clock() - started)); }
  }

  async measureTransaction<T>(work: () => Promise<T>): Promise<T> {
    const started = this.clock();
    try { return await work(); }
    catch (error) { this.transactionErrors[classifyWorkerError(error)]++; throw error; }
    finally { this.transactions.observe(Math.max(0, this.clock() - started)); }
  }

  snapshot(gauges: { configuredMax: number; total: number; idle: number; waiting: number }) {
    return {
      schemaVersion: "NODE8P_DB_POOL_V1",
      processEpoch: this.epoch, startedAt: this.startedAt,
      elapsedSinceStartMs: Math.max(0, this.clock() - this.startMs),
      pool: { ...gauges, nonIdle: Math.max(0, gauges.total - gauges.idle) },
      acquired: this.acquired, released: this.released, unmatchedReleases: this.unmatchedReleases,
      lease: this.lease.snapshot(), explicitTransactionAcquire: this.acquire.snapshot(),
      explicitTransaction: this.transactions.snapshot(),
      leaseErrors: { ...this.leaseErrors }, acquireErrors: { ...this.acquireErrors },
      transactionErrors: { ...this.transactionErrors },
    };
  }
}
