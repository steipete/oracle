import { describe, expect, it } from "vitest";
import { resolveRunOptionsFromConfig } from "../../src/cli/runOptions.js";
import { buildBrowserConfig } from "../../src/cli/browserConfig.js";
import { buildConsultBrowserConfig } from "../../src/mcp/tools/consult.js";
import { DEFAULT_MODEL } from "../../src/oracle/config.js";
import type { UserConfig } from "../../src/config.js";

describe("engine-specific implicit model defaults", () => {
  it.each([
    { engine: "browser" as const, env: {} },
    { userConfig: { engine: "browser" as const }, env: { OPENAI_API_KEY: "synthetic" } },
    { env: { ORACLE_ENGINE: "browser" } },
    { env: {} },
  ])("selects GPT-6 Pro for omitted browser models: %j", async (input) => {
    const result = resolveRunOptionsFromConfig({
      prompt: "Synthetic default regression",
      ...input,
    });
    expect(result.resolvedEngine).toBe("browser");
    expect(result.runOptions.model).toBe("gpt-6-pro");
    expect(await buildBrowserConfig({ model: result.runOptions.model })).toMatchObject({
      desiredModel: "GPT-6",
      thinkingTime: "pro",
    });
    expect(
      buildConsultBrowserConfig({ userConfig: {}, env: {}, runModel: result.runOptions.model }),
    ).toMatchObject({ desiredModel: "GPT-6", thinkingTime: "pro", modelIsImplicitDefault: true });
  });

  it.each([
    { engine: "api" as const, env: {} },
    { env: { OPENAI_API_KEY: "synthetic" } },
    { env: { AZURE_OPENAI_ENDPOINT: "https://synthetic.openai.azure.com" } },
  ])("preserves the API default, including automatic Azure routing: %j", (input) => {
    const result = resolveRunOptionsFromConfig({ prompt: "Synthetic API regression", ...input });
    expect(result.resolvedEngine).toBe("api");
    expect(result.runOptions.model).toBe(DEFAULT_MODEL);
  });

  it.each([
    { model: "gpt-5.6-sol", userConfig: { model: "gpt-5.5-pro" } },
    { userConfig: { model: "gpt-5.6-sol" } },
  ])("preserves explicit and saved model preferences", (input) => {
    expect(
      resolveRunOptionsFromConfig({
        prompt: "Synthetic preferences",
        engine: "browser",
        env: {},
        ...input,
      }).runOptions.model,
    ).toBe("gpt-5.6-sol");
  });

  it.each(["current", "ignore"] as const)(
    "preserves %s without forcing Pro effort",
    (modelStrategy) => {
      const userConfig: UserConfig = { browser: { modelStrategy } };
      const result = resolveRunOptionsFromConfig({
        prompt: "Synthetic preferences",
        engine: "browser",
        userConfig,
        env: {},
      });
      expect(
        buildConsultBrowserConfig({ userConfig, env: {}, runModel: result.runOptions.model }),
      ).toMatchObject({ modelStrategy, thinkingTime: undefined });
    },
  );

  it("preserves saved effort for an implicit browser default", () => {
    const userConfig: UserConfig = { browser: { thinkingTime: "standard" } };
    const result = resolveRunOptionsFromConfig({
      prompt: "Synthetic preferences",
      engine: "browser",
      userConfig,
      env: {},
    });
    expect(
      buildConsultBrowserConfig({ userConfig, env: {}, runModel: result.runOptions.model })
        .thinkingTime,
    ).toBe("standard");
  });
});
