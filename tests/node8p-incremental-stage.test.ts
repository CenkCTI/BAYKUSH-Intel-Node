import { describe, it, expect, vi } from "vitest";
import { WorkerTelemetry } from "../src/runtime/worker-telemetry.js";
import { runIncrementalStage, type IncrementalStage } from "../src/measurement/incremental-stage.js";
describe("incremental measurement failure boundary", () => {
  const stages: IncrementalStage[] = ["canonicalOutbox","rawOutbox","coverageOutbox","noveltyOutbox","noveltyReconciliation"];
  for (const failed of stages) {
    it("isolates " + failed, async () => {
      const telemetry=new WorkerTelemetry("MEASUREMENT");
      const report=vi.fn();
      const fault=Object.assign(new Error("statement timeout"),{code:"57014"});
      for (const stage of stages) {
        const result=await runIncrementalStage(telemetry,stage,async()=>{if(stage===failed)throw fault;return 3;},false,report);
        expect(result).toBe(stage===failed?0:3);
      }
      expect(report).toHaveBeenCalledExactlyOnceWith(failed,fault);
      const snapshot=telemetry.snapshot().stages;
      for(const stage of stages){
        expect(snapshot[stage]?.started).toBe(1);
        expect(snapshot[stage]?.threw).toBe(stage===failed?1:0);
        expect(snapshot[stage]?.returnedUnits).toBe(stage===failed?0:3);
        expect(snapshot[stage]?.escapedErrors.statementTimeout).toBe(stage===failed?1:0);
        expect(snapshot[stage]?.inFlight).toBe(0);
      }
    });
  }
  it("does not start work after shutdown",async()=>{
    const telemetry=new WorkerTelemetry("MEASUREMENT");
    const work=vi.fn(async()=>1),report=vi.fn();
    expect(await runIncrementalStage(telemetry,"rawOutbox",work,true,report)).toBe(0);
    expect(work).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(telemetry.snapshot().stages.rawOutbox?.started).toBe(0);
  });
});
