import { describe, expect, test, vi } from "vitest";
import type { BrowserPromptArtifacts } from "../../src/browser/prompt.js";
import { runDryRunSummary } from "../../src/cli/dryRun.js";
import type { RunOracleOptions } from "../../src/oracle.js";

const runOptions: RunOracleOptions = { prompt: "Review this", model: "gpt-5.2-pro", file: [] };
const base = { cwd: "/repo", version: "1.2.3", runOptions };
const file = { path: "/repo/report.txt", displayPath: "report.txt", sizeBytes: 2048 };

async function browserSummary(
  options: Partial<Parameters<typeof runDryRunSummary>[0]>,
  artifacts: Partial<BrowserPromptArtifacts> = {},
) {
  const lines: string[] = [];
  await runDryRunSummary(
    { ...base, engine: "browser", browserConfig: {}, ...options, log: (line) => lines.push(line) },
    {
      assembleBrowserPromptImpl: async () => ({
        markdown: "bundle",
        composerText: "Preview text",
        estimatedInputTokens: 77,
        attachments: [],
        inlineFileCount: 0,
        tokenEstimateIncludesInlineFiles: false,
        attachmentsPolicy: "auto",
        attachmentMode: "inline",
        fallback: null,
        ...artifacts,
      }),
    },
  );
  return lines.join("\n");
}

describe("runDryRunSummary", () => {
  test("estimates search overhead offline and keeps credentials out of the JSON bundle", async () => {
    const preview = async (search: boolean) => {
      const log = vi.fn();
      await runDryRunSummary({
        ...base,
        engine: "api",
        runOptions: { ...runOptions, search, apiKey: "synthetic-only", maxInput: 8000 },
        previewMode: "json",
        log,
      });
      expect(log).toHaveBeenCalledOnce();
      const json = log.mock.calls[0][0];
      expect(json).not.toContain("synthetic-only");
      expect(JSON.parse(json)).toMatchObject({
        inputTokenBudget: 8000,
        prompt: "Review this",
        files: [],
      });
      return JSON.parse(json).tokenEstimate;
    };
    expect(await preview(true)).toBeGreaterThan(await preview(false));
  });

  test.each([true, false])(
    "includes the assembled API prompt in full mode with files=%s",
    async (matched) => {
      const lines: string[] = [];
      await runDryRunSummary(
        { ...base, engine: "api", previewMode: "full", log: (line) => lines.push(line) },
        {
          readFilesImpl: async () =>
            matched ? [{ path: "/repo/notes.md", content: "notes" }] : [],
        },
      );
      expect(lines.join("\n")).toContain("Assembled Prompt\nReview this");
      expect(lines.join("\n").includes("1 | notes")).toBe(matched);
    },
  );

  test.each([true, false])("reports API token estimates with matched files=%s", async (matched) => {
    const log = vi.fn();
    await runDryRunSummary(
      { ...base, engine: "api", runOptions: { ...runOptions, file: ["notes.md"] }, log },
      {
        readFilesImpl: async () => (matched ? [{ path: "/repo/notes.md", content: "notes" }] : []),
      },
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("[dry-run] Oracle (1.2.3) would call gpt-5.2-pro"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(matched ? "File Token Usage" : "No files matched"),
    );
  });

  test("shows browser uploads, cookie source and archive policy", async () => {
    const output = await browserSummary(
      { browserConfig: { cookieSync: true } },
      { attachments: [file], attachmentMode: "upload" },
    );
    expect(output).toContain("[dry-run] Oracle (1.2.3) would launch browser mode");
    expect(output).toContain("Browser control: launch visible Chrome");
    expect(output).toContain("Attachments to upload");
    expect(output).toContain("report.txt");
    expect(output).toContain("Cookies: copy from Chrome");
    expect(output).toContain("ChatGPT archive policy: auto");
  });

  test("shows bundle size and inline cookie source", async () => {
    const output = await browserSummary(
      {
        browserConfig: {
          inlineCookies: [{ name: "a", value: "b", domain: "chatgpt.com" }],
          inlineCookiesSource: "inline-file",
        },
      },
      {
        attachments: [file],
        attachmentMode: "bundle",
        bundled: { originalCount: 3, bundlePath: file.path },
      },
    );
    expect(output).toContain("Bundled upload");
    expect(output).toContain("bundled 3 files into /repo/report.txt");
    expect(output).toContain("Cookies: inline payload (1) via inline-file");
  });

  test("distinguishes the picker target from the requested model and shows defaults", async () => {
    const output = await browserSummary({
      runOptions: { ...runOptions, model: "gpt-5.6" },
      browserConfig: { desiredModel: "GPT-5.6 Sol" },
    });
    expect(output).toContain("browser mode (target=GPT-5.6 Sol; requested=gpt-5.6)");
    expect(output).toContain("Cookies: Chrome copy disabled");
    expect(output).toContain("No files attached");
  });

  test("reports inline files and counts only nonempty follow-ups", async () => {
    const output = await browserSummary(
      {
        runOptions: { ...runOptions, browserFollowUps: ["challenge it", " ", "summarize it"] },
        browserConfig: { cookieSync: false },
      },
      { inlineFileCount: 2, tokenEstimateIncludesInlineFiles: true },
    );
    expect(output).toContain("Inline file content");
    expect(output).toContain("2 files pasted directly");
    expect(output).toContain("cookie-sync");
    expect(output).toContain("Browser follow-ups: 2");
    expect(output).toContain("Multi-turn is explicit only");
  });

  test.each([undefined, "full"] as const)(
    "rejects follow-ups before assembling Deep Research (%s)",
    async (previewMode) => {
      const assemble = vi.fn();
      await expect(
        runDryRunSummary(
          {
            ...base,
            engine: "browser",
            previewMode,
            runOptions: { ...runOptions, browserFollowUps: ["challenge it"] },
            log: vi.fn(),
            browserConfig: { researchMode: "deep" },
          },
          { assembleBrowserPromptImpl: assemble },
        ),
      ).rejects.toThrow(/follow-ups are not supported with Deep Research/i);
      expect(assemble).not.toHaveBeenCalled();
    },
  );

  test.each(["summary", "json", "full"] as const)(
    "keeps the CLI %s preview distinct from the MCP summary",
    async (previewMode) => {
      const output = await browserSummary(
        { previewMode, browserConfig: { attachRunning: true } },
        { attachments: [{ ...file, generatedBundle: false }], attachmentMode: "upload" },
      );
      expect(output).toContain("[preview] Oracle (1.2.3) browser mode");
      expect(output).toContain(
        "Browser control: attach to an already-running local Chrome session",
      );
      expect(output).toContain("leaves the existing browser process alone");
      expect(output).toContain("Cookies: Chrome copy disabled");
      expect(output).not.toContain("archive policy");
      expect(output.includes("Composer Text\nPreview text")).toBe(previewMode === "full");
      if (previewMode === "summary") {
        expect(output).not.toContain("Preview JSON");
        return;
      }
      const json = output.split("Preview JSON\n")[1].split("\n\nComposer Text")[0];
      expect(JSON.parse(json)).toEqual({
        model: runOptions.model,
        engine: "browser",
        composerText: "Preview text",
        attachments: [file],
        inlineFileCount: 0,
        tokenEstimate: 77,
        browserFollowUps: [],
      });
    },
  );
});
