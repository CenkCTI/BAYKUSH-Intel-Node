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

describe("novelty dirty bucket coalescing opt-in",()=>{
  const coalescing="NODE8P_NOVELTY_COALESCING_ENABLED";
  for(const [value,expected] of [[undefined,false],["",false],["false",false],["true",true]] as const){
    it("parses "+String(value)+" without activating incremental novelty",async()=>{
      vi.stubEnv(key,"false");vi.stubEnv(coalescing,value);vi.resetModules();
      const {measurementConfig}=await import("../src/measurement/config.js");
      expect(measurementConfig.noveltyCoalescingEnabled).toBe(expected);
      expect(measurementConfig.incrementalNoveltyEnabled).toBe(false);
    });
  }
  it("rejects invalid values",async()=>{
    vi.stubEnv(coalescing,"yes");vi.resetModules();
    await expect(import("../src/measurement/config.js")).rejects.toThrow(coalescing+" must be true or false");
  });
});
