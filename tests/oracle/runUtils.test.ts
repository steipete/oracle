import { describe, expect, it } from "vitest";
import { formatTokenSummary, resolvePreviewMode } from "../../src/oracle/runUtils.js";

describe("runUtils #resolvePreviewMode", () => {
  it("returns undefined for falsy input", () => {
    expect(resolvePreviewMode(undefined)).toBeUndefined();
    expect(resolvePreviewMode(false)).toBeUndefined();
  });

  it("normalizes true to summary", () => {
    expect(resolvePreviewMode(true)).toBe("summary");
  });

  it("accepts supported strings", () => {
    expect(resolvePreviewMode("json")).toBe("json");
    expect(resolvePreviewMode("full")).toBe("full");
  });

  it("defaults invalid strings to summary", () => {
    expect(resolvePreviewMode("nonsense")).toBe("summary");
  });
});

describe("token summaries", () => {
  const usage = { inputTokens: 999, outputTokens: 4252, reasoningTokens: 0, totalTokens: 5251 };

  it("keeps the counter order and abbreviates thousands", () => {
    expect(formatTokenSummary(usage)).toBe("↑999 ↓4.25k ↻0 Δ5.25k");
    expect(formatTokenSummary({ ...usage, inputTokens: 4000 })).toContain("↑4k ");
  });

  it("distinguishes zero from a missing counter in saved sessions", () => {
    expect(formatTokenSummary({ outputTokens: 1500, reasoningTokens: 0 })).toBe("↑0* ↓1.5k ↻0 Δ0*");
  });

  it("marks estimates when the API omits a counter even if a total was calculated", () => {
    expect(formatTokenSummary(usage, { output_tokens: 4252, reasoning_tokens: 0 })).toBe(
      "↑999* ↓4.25k ↻0 Δ5.25k*",
    );
    expect(formatTokenSummary(usage, {})).toBe("↑999* ↓4.25k* ↻0* Δ5.25k*");
  });
});
