import { afterEach, describe, expect, it, vi } from "vitest";
const key="NODE8P_NOVELTY_INCREMENTAL_ENABLED";
afterEach(()=>{vi.unstubAllEnvs();vi.resetModules();});
describe("novelty opt-in configuration",()=>{
  for(const [value,expected] of [[undefined,false],["",false],["false",false],["true",true]] as const){
    it("parses "+String(value),async()=>{
      vi.stubEnv(key,value);vi.resetModules();
      expect((await import("../src/measurement/config.js")).measurementConfig.incrementalNoveltyEnabled).toBe(expected);
    });
  }
  it("rejects invalid activation values",async()=>{
    vi.stubEnv(key,"yes");vi.resetModules();
    await expect(import("../src/measurement/config.js")).rejects.toThrow(key+" must be true or false");
  });
});
