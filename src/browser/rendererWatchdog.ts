import { BrowserAutomationError } from "../oracle/errors.js";
import { BrowserCancellation, currentBrowserAbortSignal } from "./cancellation.js";
import type { ChromeClient } from "./types.js";

export type StartRendererWait = (timeoutMs: number) => void;

// Keep the poller inside the controller's grace window, including a sleep across the deadline.
export function rendererPollRemaining(timeoutMs: number): () => number {
  const graceMs = currentBrowserAbortSignal() ? 4_500 : 0;
  let last = Date.now();
  let deadline = last + timeoutMs + graceMs;
  let resumed = false;
  return () => {
    const now = Date.now();
    if (graceMs && !resumed && now >= deadline && last <= deadline - graceMs) {
      resumed = true;
      deadline = now + graceMs;
    }
    last = now;
    return Math.max(0, deadline - now);
  };
}

// Renderer timers and deadlines checked between CDP calls both stop working when a tab freezes.
// Give each wait its full budget. A separate grace timer lets queued replies run after wake-up.
export async function withRendererWatchdog<T>(
  client: ChromeClient,
  timeoutMs: number,
  operation: (client: ChromeClient, startWait: StartRendererWait) => Promise<T>,
  buildRuntimeDiagnostics?: () => Record<string, unknown>,
): Promise<T> {
  const controller = new AbortController();
  const parent = currentBrowserAbortSignal();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const cancellation = new BrowserCancellation(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startWait = (ms: number) => {
    if (signal.aborted) return;
    clearTimeout(timer);
    // Node turns a delay over 2^31-1 ms into a 1 ms timer.
    const chunk = Math.min(ms, 2_147_483_647);
    timer = setTimeout(() => {
      if (ms > chunk) startWait(ms - chunk);
      else timer = setTimeout(() => controller.abort(), 5_000);
    }, chunk);
  };
  try {
    startWait(timeoutMs);
    return await cancellation.run(() =>
      cancellation.call(() => operation(cancellation.client(client), startWait)),
    );
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    throw new BrowserAutomationError(
      "The ChatGPT tab did not respond in time. Reattach to read the saved conversation without sending the prompt again.",
      {
        stage: "assistant-timeout",
        rendererUnresponsive: true,
        runtime: buildRuntimeDiagnostics?.(),
      },
    );
  } finally {
    clearTimeout(timer);
    controller.abort();
    cancellation.dispose();
  }
}
