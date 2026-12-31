import { randomUUID } from "node:crypto";
import { startHeartbeatLoop } from "../../runtime/heartbeat.js";
import { WorkerTelemetry } from "../../runtime/worker-telemetry.js";
import { processNode7ActivityBatch } from "../activity.js";
import { processNode7ConvergenceBatch } from "../convergence.js";
import { processNode7DiscoveryBatch } from "../discovery.js";
import { processNode7GeographyBatch } from "../geography/runtime.js";

const activityFlag=process.env.NODE8P_ACTIVITY_INCREMENTAL_ENABLED??"false";
const convergenceFlag=process.env.NODE8P_CONVERGENCE_INCREMENTAL_ENABLED??"false";
const discoveryFlag=process.env.NODE8P_DISCOVERY_INCREMENTAL_ENABLED??"false";
const geographyFlag=process.env.NODE8P_GEOGRAPHY_INCREMENTAL_ENABLED??"false";
if(activityFlag!=="true"&&activityFlag!=="false")throw new Error("Invalid NODE8P_ACTIVITY_INCREMENTAL_ENABLED");
if(convergenceFlag!=="true"&&convergenceFlag!=="false")throw new Error("Invalid NODE8P_CONVERGENCE_INCREMENTAL_ENABLED");
if(discoveryFlag!=="true"&&discoveryFlag!=="false")throw new Error("Invalid NODE8P_DISCOVERY_INCREMENTAL_ENABLED");
if(geographyFlag!=="true"&&geographyFlag!=="false")throw new Error("Invalid NODE8P_GEOGRAPHY_INCREMENTAL_ENABLED");
const workerId = `node7-discovery-${process.pid}-${randomUUID()}`;
const idleDelayMs = 2_000;
const activeDelayMs = 250;
const telemetry = new WorkerTelemetry("DISCOVERY_WORKER");
const stopHeartbeat = startHeartbeatLoop("DISCOVERY_WORKER", () => ({ workerId, performance: telemetry.snapshot() }));

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  while (true) {
    const activity = await telemetry.measure("activity", () => processNode7ActivityBatch({ workerId, queueLimit: 500, processLimit: 100, incremental:activityFlag==="true" }));
    const convergence = await telemetry.measure("convergence", () => processNode7ConvergenceBatch({ workerId, queueLimit: 500, processLimit: 100, incremental:convergenceFlag==="true" }));
    const discovery = await telemetry.measure("discovery", () => processNode7DiscoveryBatch({ workerId, queueLimit: 500, processLimit: 100, incremental:discoveryFlag==="true" }));
    const geography = await telemetry.measure("geography", () => processNode7GeographyBatch({ workerId, queueLimit: 250, processLimit: 25, incremental:geographyFlag==="true" }));
    const active = activity.queued > 0 || activity.processed > 0
      || convergence.queued > 0 || convergence.processed > 0
      || discovery.queued > 0 || discovery.processed > 0
      || geography.queued > 0 || geography.processed > 0;
    await sleep(active ? activeDelayMs : idleDelayMs);
  }
}

function shutdown(): void {
  stopHeartbeat();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

main().catch((error) => {
  stopHeartbeat();
  console.error("NODE-7 discovery worker failed", error);
  process.exitCode = 1;
});
