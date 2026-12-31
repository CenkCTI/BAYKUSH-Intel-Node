import { readFileSync, statSync } from "node:fs";
import { Client } from "pg";
import { resolveSecret } from "../security/secrets.js";
import { collectDatabaseBaseline, databaseBaselineDelta } from "../runtime/db-baseline.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--previous" || !args[1])) throw new Error("Invalid arguments");
  let previous: unknown = null;
  if (args[1]) {
    if (statSync(args[1]).size > 1024 * 1024) throw new Error("Previous snapshot too large");
    previous = JSON.parse(readFileSync(args[1], "utf8")) as unknown;
  }
  const databaseUrl = resolveSecret(process.env, "DATABASE_URL");
  if (!databaseUrl) throw new Error("Database URL required");
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2500 });
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = '750ms'");
    await client.query("SET lock_timeout = '250ms'");
    const snapshot = await collectDatabaseBaseline(async (sql, values) => (await client.query<Record<string, unknown>>(sql, [...values])).rows);
    console.log(JSON.stringify({ ...snapshot, delta: databaseBaselineDelta(snapshot, previous) }, null, 2));
    if (snapshot.database === null) process.exitCode = 1;
  } finally { await client.end(); }
}
main().catch(() => { console.error("NODE8P database baseline unavailable (check arguments, read privileges and connectivity)"); process.exitCode = 1; });
