import { Pool, type PoolClient } from "pg";
import { config } from "../config.js";
import { DatabasePoolTelemetry } from "./pool-telemetry.js";

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.databasePoolMax,
  application_name: "baykush-intelligence-node",
});

const telemetry = new DatabasePoolTelemetry();
pool.on("acquire", (client: PoolClient) => telemetry.onAcquire(client));
pool.on("release", (error: Error | undefined, client: PoolClient) => telemetry.onRelease(error, client));

export function databasePerformanceSnapshot() {
  return telemetry.snapshot({
    configuredMax: config.databasePoolMax,
    total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount,
  });
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await telemetry.measureAcquire(() => pool.connect());
  return telemetry.measureTransaction(async () => {
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}
