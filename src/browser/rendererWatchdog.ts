import { BrowserAutomationError } from "../oracle/errors.js";
import type { ChromeClient } from "./types.js";

const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 30_000;
// A single miss can be a laptop waking up: the timer fires before the queued reply arrives.
const MAX_MISSED_PINGS = 2;

/**
 * Runs `operation` while pinging the page. A frozen renderer keeps its DevTools socket open but
 * never answers, so awaited `Runtime.evaluate` calls hang past any deadline checked between them.
 */
export async function raceWithRendererWatchdog<T>(
  Runtime: Pick<ChromeClient["Runtime"], "evaluate">,
  operation: () => Promise<T>,
  options: {
    buildRuntimeDiagnostics: () => Record<string, unknown>;
    intervalMs?: number;
    pingTimeoutMs?: number;
  },
): Promise<T> {
  const intervalMs = options.intervalMs ?? PING_INTERVAL_MS;
  const pingTimeoutMs = options.pingTimeoutMs ?? PING_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
  const ping = async (): Promise<boolean> => {
    // A rejection still proves something answered; disconnects are handled by their own listener.
    const answered = Runtime.evaluate({ expression: "1", returnByValue: true }).then(
      () => true,
      () => true,
    );
    const result = await Promise.race([answered, pause(pingTimeoutMs).then(() => false)]);
    clearTimeout(timer);
    return result;
  };
  const watch = async (): Promise<never> => {
    let missed = 0;
    while (missed < MAX_MISSED_PINGS) {
      if (missed === 0) await pause(intervalMs);
      const answered = await ping();
      if (stopped) return new Promise<never>(() => undefined);
      missed = answered ? 0 : missed + 1;
    }
    throw new BrowserAutomationError(
      "The ChatGPT tab stopped responding before the answer was captured; reattach to read it from the saved conversation.",
      {
        stage: "assistant-timeout",
        rendererUnresponsive: true,
        runtime: options.buildRuntimeDiagnostics(),
      },
    );
  };
  try {
    return await Promise.race([operation(), watch()]);
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
}
