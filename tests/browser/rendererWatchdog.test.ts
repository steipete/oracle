import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { raceWithRendererWatchdog } from "../../src/browser/rendererWatchdog.js";

const never = () => new Promise<never>(() => undefined);
const options = {
  buildRuntimeDiagnostics: () => ({ tabUrl: "https://chatgpt.com/c/saved" }),
  intervalMs: 1_000,
  pingTimeoutMs: 2_000,
};

describe("raceWithRendererWatchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("fails with a reattachable error when the page never answers", async () => {
    const evaluate = vi.fn(never);
    const failure = raceWithRendererWatchdog({ evaluate } as never, never, options).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await failure).toMatchObject({
      details: {
        stage: "assistant-timeout",
        rendererUnresponsive: true,
        runtime: { tabUrl: "https://chatgpt.com/c/saved" },
      },
    });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  test("tolerates one missed ping", async () => {
    const evaluate = vi.fn(async () => ({ result: { value: 1 } }));
    evaluate.mockImplementationOnce(never);
    let finish: (value: string) => void = () => undefined;
    const result = raceWithRendererWatchdog(
      { evaluate } as never,
      () => new Promise<string>((resolve) => (finish = resolve)),
      options,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    finish("answer");
    await expect(result).resolves.toBe("answer");
  });

  test("leaves rejected pings to the disconnect handler", async () => {
    const evaluate = vi.fn(async () => {
      throw new Error("WebSocket connection closed");
    });
    let fail: (error: Error) => void = () => undefined;
    const result = raceWithRendererWatchdog(
      { evaluate } as never,
      () => new Promise<string>((_, reject) => (fail = reject)),
      options,
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    fail(new Error("disconnected"));
    expect(await result).toMatchObject({ message: "disconnected" });
  });

  test("stops pinging once the operation settles", async () => {
    const evaluate = vi.fn(never);
    await expect(
      raceWithRendererWatchdog({ evaluate } as never, async () => "answer", options),
    ).resolves.toBe("answer");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(evaluate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
