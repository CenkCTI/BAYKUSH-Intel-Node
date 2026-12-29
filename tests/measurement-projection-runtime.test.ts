import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { projectionCandidateSql } from "../src/measurement/projection/candidate-sql.js";

describe("NODE-3 projection source enablement", () => {
  it("requires an enabled source for discovery and claiming, including both candidate branches", async () => {
    const runtime = await readFile("src/measurement/projection/runtime.ts", "utf8");
    expect(runtime.match(/source\.enabled = true/g) ?? []).toHaveLength(1);
    for (const target of ["canonical", "raw"] as const) {
      expect(projectionCandidateSql(target).match(/source\.enabled = true/g) ?? []).toHaveLength(1);
      expect(projectionCandidateSql(target, "scoped-topk").match(/source\.enabled = true/g) ?? []).toHaveLength(2);
    }
  });
});
