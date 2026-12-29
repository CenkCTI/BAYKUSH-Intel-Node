import { readFileSync, statSync } from "node:fs";
import { comparePerformanceEvidence } from "../runtime/performance-interval.js";

function read(path: string): unknown {
  const info = statSync(path);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error("Invalid snapshot");
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}
try {
  const [previous, current, ...rest] = process.argv.slice(2);
  if (!previous || !current || rest.length !== 0) throw new Error("Expected previous and current snapshot paths");
  console.log(JSON.stringify(comparePerformanceEvidence(read(current), read(previous)), null, 2));
} catch {
  console.error("NODE8P_PERFORMANCE_COMPARISON_FAILED");
  process.exitCode = 1;
}
