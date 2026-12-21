import { describe, expect, test } from "vitest";
import { shouldRequirePrompt } from "../../src/cli/promptRequirement.js";

describe("shouldRequirePrompt", () => {
  test("allows status subcommand without prompt", () => {
    const requires = shouldRequirePrompt(["status"], { status: undefined });
    expect(requires).toBe(false);
  });

  test("allows session subcommand without prompt", () => {
    const requires = shouldRequirePrompt(["session", "abc123"], { session: undefined });
    expect(requires).toBe(false);
  });

  test("requires prompt for default run", () => {
    const requires = shouldRequirePrompt(["--model", "gpt-5.1"], {});
    expect(requires).toBe(true);
  });

  test.each(["summary", "json", "full"])(
    "requires a prompt for --dry-run %s even with --status",
    (dryRun) => {
      expect(shouldRequirePrompt(["--status", "--dry-run", dryRun], { status: true, dryRun })).toBe(
        true,
      );
      expect(
        shouldRequirePrompt(["--status", "--preview", dryRun], { status: true, preview: dryRun }),
      ).toBe(true);
    },
  );

  test("uses an existing prompt for an empty argument list", () => {
    expect(shouldRequirePrompt([], { preview: "summary" })).toBe(true);
    expect(shouldRequirePrompt([], { prompt: "Review" })).toBe(false);
  });

  test("allows root --session flag without prompt", () => {
    const requires = shouldRequirePrompt(["--session", "abc123"], { session: "abc123" });
    expect(requires).toBe(false);
  });
});
