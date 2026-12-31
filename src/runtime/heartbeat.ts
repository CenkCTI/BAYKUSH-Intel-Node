import { config } from "../config.js";
import { pool, databasePerformanceSnapshot } from "../db/pool.js";
import { recordHeartbeat } from "./repository.js";

export type RuntimeComponent = "API" | "SCHEDULER" | "WORKER" | "NORMALIZER" | "MEASUREMENT" | "BACKFILL" | "STREAM_WORKER" | "RECOVERY_WORKER" | "DISCOVERY_WORKER";

async function persistHeartbeat(component: RuntimeComponent, metadata: Record<string, unknown>): Promise<void> {
  if (component === "API" || component === "SCHEDULER" || component === "WORKER" || component === "NORMALIZER") {
    await recordHeartbeat(component, config.instanceId, metadata); return;
  }
  await pool.query(
    `INSERT INTO runtime_heartbeats(component,instance_id,heartbeat_at,metadata)
     VALUES ($1,$2,now(),$3::jsonb)
     ON CONFLICT (component,instance_id)
     DO UPDATE SET heartbeat_at=EXCLUDED.heartbeat_at,metadata=EXCLUDED.metadata`,
    [component, config.instanceId, JSON.stringify(metadata)],
  );
}

// The existing heartbeat write path, shared with the isolated acceptance runner.
export async function publishRuntimeHeartbeat(component: RuntimeComponent, metadata: Record<string, unknown> = {}): Promise<void> {
  await persistHeartbeat(component, { ...metadata, databasePerformance: databasePerformanceSnapshot() });
}

export function startHeartbeatLoop(component: RuntimeComponent, metadata: Record<string, unknown> | (() => Record<string, unknown>) = {}): () => void {
  let stopped = false;
  const send = async () => { if (stopped) return; try { await publishRuntimeHeartbeat(component, typeof metadata === "function" ? metadata() : metadata); } catch (error) { console.error(`[${component}] heartbeat failed`, error); } };
  void send(); const timer = setInterval(() => void send(), config.heartbeatIntervalMs); timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
