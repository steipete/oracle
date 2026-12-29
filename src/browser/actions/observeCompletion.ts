import type { BrowserLogger, ChromeClient } from "../types.js";

// Register on the original client before Send. Only the shared DOM gate can
// confirm an answer. A stream ending can interrupt one sleep between samples.
export function observeCompletion(Network: ChromeClient["Network"], logger: BrowserLogger) {
  const requests = new Map<string, boolean>();
  let wake = new AbortController();
  let active = false;
  const unsubscribe = [
    Network.requestWillBeSent(({ requestId, request }) => {
      requests.delete(requestId);
      if (
        active &&
        request.method === "POST" &&
        /^https:\/\/chatgpt\.com\/backend-api\/(?:f\/)?conversation(?:[?#]|$)/.test(request.url)
      ) {
        requests.set(requestId, false);
      }
    }),
    Network.dataReceived(({ requestId, dataLength }) => {
      if (dataLength > 0 && requests.get(requestId) === false) {
        requests.set(requestId, true);
        logger("[browser] ChatGPT response stream started");
      }
    }),
    Network.loadingFailed(({ requestId }) => {
      if (requests.delete(requestId))
        logger("[browser] ChatGPT stream failed, waiting for page confirmation");
    }),
    Network.loadingFinished(({ requestId }) => {
      const received = requests.get(requestId);
      requests.delete(requestId);
      if (received && !wake.signal.aborted) {
        logger("[browser] ChatGPT stream ended, checking the rendered answer");
        wake.abort();
      }
    }),
  ];
  return {
    beginTurn(baselineTurns: number | null) {
      if (baselineTurns === null) {
        throw new Error("Cannot identify the current conversation turn before Send");
      }
      active = true;
      requests.clear();
      wake = new AbortController();
    },
    get signal() {
      return wake.signal;
    },
    dispose() {
      active = false;
      requests.clear();
      for (const remove of unsubscribe) remove();
    },
  };
}
