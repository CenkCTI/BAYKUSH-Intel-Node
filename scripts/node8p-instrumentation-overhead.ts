import { performance } from "node:perf_hooks";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { WorkerTelemetry } from "../src/runtime/worker-telemetry.js";
import { ApiPerformanceTelemetry } from "../src/api/performance.js";
import { DatabasePoolTelemetry } from "../src/db/pool-telemetry.js";

const count = 10_000;
const worker = new WorkerTelemetry("MEASUREMENT");
const api = new ApiPerformanceTelemetry();
const pool = new DatabasePoolTelemetry();
const gauges = { configuredMax: 2, total: 1, idle: 1, waiting: 0 };
async function sample(instrumented: boolean, iterations: number) {
  const started = performance.now(), cpu = process.cpuUsage();
  for (let i = 0; i < iterations; i++) {
    const response = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: true });
    const client = {};
    if (instrumented) {
      await worker.measure("projection", async () => 1);
      api.observe("/v1/techint/entities/fixture", response as unknown as ServerResponse);
      pool.onAcquire(client);
      pool.onRelease(undefined, client);
    } else await Promise.resolve(1);
    response.emit("finish");
    response.emit("close");
  }
  const elapsedMs = performance.now() - started;
  const usage = process.cpuUsage(cpu);
  return { elapsedMs, cpuMs: (usage.user + usage.system) / 1000 };
}
// Warm up both paths. Alternate test order to reduce systematic JIT bias.
// This is an in-process microbenchmark, not a database or SLA load test.
await sample(false, 1000);
await sample(true, 1000);
const samples = [];
for (let round = 0; round < 3; round++) {
  if (round % 2 === 0) {
    const baseline = await sample(false, count);
    samples.push({ baseline, instrumented: await sample(true, count) });
  } else {
    const instrumented = await sample(true, count);
    samples.push({ baseline: await sample(false, count), instrumented });
  }
}
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const elapsedOverhead = mean(samples.map((s) => s.instrumented.elapsedMs - s.baseline.elapsedMs));
const cpuOverhead = mean(samples.map((s) => s.instrumented.cpuMs - s.baseline.cpuMs));
console.log(JSON.stringify({
  schemaVersion: "NODE8P_INSTRUMENTATION_MICROBENCHMARK_V1",
  environment: { node: process.version, platform: process.platform, architecture: process.arch },
  iterationsPerRound: count, rounds: samples,
  meanElapsedOverheadMicrosecondsPerCycle: elapsedOverhead * 1000 / count,
  meanCpuOverheadMicrosecondsPerCycle: cpuOverhead * 1000 / count,
  serializedBytes: {
    worker: Buffer.byteLength(JSON.stringify(worker.snapshot())),
    api: Buffer.byteLength(JSON.stringify(api.snapshot())),
    pool: Buffer.byteLength(JSON.stringify(pool.snapshot(gauges))),
  },
  semantics: "Synthetic cycle: worker stage + API response + pool checkout/release. No DB, network, production workload or latency SLA.",
}, null, 2));
