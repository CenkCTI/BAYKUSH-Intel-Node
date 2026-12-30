import type { WorkerTelemetry } from "../runtime/worker-telemetry.js";
export type IncrementalStage = "canonicalOutbox" | "rawOutbox" | "coverageOutbox" | "noveltyOutbox" | "noveltyReconciliation";
export async function runIncrementalStage(telemetry: WorkerTelemetry, stage: IncrementalStage, work: () => Promise<number>, stopping: boolean, report: (stage: IncrementalStage, error: unknown) => void): Promise<number> {
  if (stopping) return 0;
  try { return await telemetry.measure(stage, work); }
  catch (error) { report(stage,error); return 0; }
}
