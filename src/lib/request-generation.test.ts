import { describe, expect, it } from "vitest";
import { RequestGeneration } from "./request-generation";

describe("RequestGeneration", () => {
  it("accepts only the token from the latest begin()", () => {
    const generation = new RequestGeneration();
    const first = generation.begin();
    expect(generation.accepts(first)).toBe(true);

    const second = generation.begin();
    expect(generation.accepts(first)).toBe(false);
    expect(generation.accepts(second)).toBe(true);
  });

  it("invalidates an in-flight token", () => {
    const generation = new RequestGeneration();
    const token = generation.begin();
    generation.invalidate();
    expect(generation.accepts(token)).toBe(false);
  });

  it("accepts a new request started after invalidation", () => {
    const generation = new RequestGeneration();
    const stale = generation.begin();
    generation.invalidate();
    const fresh = generation.begin();
    expect(generation.accepts(stale)).toBe(false);
    expect(generation.accepts(fresh)).toBe(true);
  });
});
