import { statSync, readFileSync } from "node:fs";
import { Client } from "pg";
import { resolveSecret } from "../security/secrets.js";
import { DEFAULT_QUEUE_SAMPLE_CAP, collectQueueSamples, collectWorkerSamples, sampleCap, workerRates, queueDepthChanges } from "../runtime/queue-telemetry.js";

function options(args: string[]) {
  let cap = DEFAULT_QUEUE_SAMPLE_CAP;
  let previous: unknown = null;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key || !value || seen.has(key)) throw new Error("Invalid queue snapshot arguments");
    seen.add(key);
    if (key === "--cap") cap = sampleCap(Number(value));
    else if (key === "--previous") {
      const info = statSync(value);
      if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error("Invalid previous snapshot");
      previous = JSON.parse(readFileSync(value, "utf8")) as unknown;
    } else throw new Error("Invalid queue snapshot arguments");
  }
  return { cap, previous };
}

async function main() {
  const { cap, previous } = options(process.argv.slice(2));
  const connectionString = resolveSecret(process.env, "DATABASE_URL", { required: true });
  if (!connectionString) throw new Error("Missing database configuration");
  const client = new Client({ connectionString, connectionTimeoutMillis: 2500, statement_timeout: 750, application_name: "baykush-node8p-queue-snapshot" });
  client.on("error", () => { /* connection failure is reported without raw details */ });
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = '750ms'");
    await client.query("SET lock_timeout = '250ms'");
    const query = async (sql: string, values: readonly unknown[]) => (await client.query<Record<string, unknown>>(sql, [...values])).rows;
    const samples = await collectQueueSamples(query, cap);
    const workerResult = await collectWorkerSamples(query);
    console.log(JSON.stringify({
      schemaVersion: "NODE8P_QUEUE_SNAPSHOT_V1",
      observedAt: new Date().toISOString(), cap,
      samples, workerStatus: workerResult.status, workers: workerResult.workers,
      rates: workerRates(workerResult.workers, previous),
      depthChanges: queueDepthChanges(samples, previous),
      semantics: "Per-sample bounded queue state, per-worker observed committed transitions. Unknown and lower bounds are not exact totals.",
    }, null, 2));
  } finally { await client.end(); }
}

main().catch(() => {
  // Never emit connection URLs, file paths, SQL errors or raw metadata.
  console.error("NODE8P_QUEUE_SNAPSHOT_FAILED");
  process.exitCode = 1;
});
