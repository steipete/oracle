import { describe, expect, it } from "vitest";
import { selectGeminiExecutionMode } from "../../src/gemini-web/executionMode.js";

describe("Gemini transport selection", () => {
  it("preserves HTTP by default for Extended Thinking", () => {
    expect(selectGeminiExecutionMode({ model: "gemini-3.1-pro", attachmentPaths: [] }).mode).toBe(
      "http",
    );
  });
  it("opts into Extended Thinking DOM explicitly", () => {
    expect(
      selectGeminiExecutionMode({
        model: "gemini-3.1-pro",
        attachmentPaths: [],
        browserMode: "dom",
      }).mode,
    ).toBe("dom");
  });
  it("can force Deep Think through HTTP", () => {
    expect(
      selectGeminiExecutionMode({
        model: "gemini-3-pro-deep-think",
        attachmentPaths: [],
        browserMode: "http",
      }).mode,
    ).toBe("http");
  });
  it.each([
    { attachmentPaths: ["fixture.txt"] },
    { attachmentPaths: [], generateImagePath: "out.png" },
    { attachmentPaths: [], editImagePath: "in.png" },
  ])("rejects unsupported explicit DOM operations instead of using HTTP: %j", (operation) => {
    expect(() =>
      selectGeminiExecutionMode({ model: "gemini-3.1-pro", browserMode: "dom", ...operation }),
    ).toThrow("text-only");
  });
  it("does not infer DOM support for other models", () => {
    expect(() =>
      selectGeminiExecutionMode({
        model: "gemini-3.5-flash",
        attachmentPaths: [],
        browserMode: "dom",
      }),
    ).toThrow("supports only");
  });
});
