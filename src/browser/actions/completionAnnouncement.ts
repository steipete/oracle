import { PENDING_CHAT_PATH } from "../conversationUrl.js";
import { buildConversationTurnListExpression } from "../conversationTurns.js";
import {
  RESPONSE_COMPLETE_ANNOUNCEMENTS,
  PROMPT_PRIMARY_SELECTOR,
  PROMPT_FALLBACK_SELECTOR,
  SEND_BUTTON_SELECTORS,
} from "../constants.js";

const TRACKER_KEY = "__oracleCurrentTurnCompletionV1";

export function buildArchiveDispatchExpression(runId: string, active: boolean) {
  return `(() => { const tracker = window[${JSON.stringify(TRACKER_KEY)}]; if (tracker?.runId === ${JSON.stringify(runId)}) tracker.dispatching = ${active}; })()`;
}

export function buildSubmittedUserIdExpression(runId: string) {
  return `(() => { const tracker = window[${JSON.stringify(TRACKER_KEY)}]; return tracker?.runId === ${JSON.stringify(runId)} ? tracker.submittedUserId : null; })()`;
}

/** Start before prompt dispatch so even a fast answer has a turn-scoped completion signal. */
export function buildInstallCompletionAnnouncementExpression(
  baselineTurns?: number | null,
  runId?: string,
): string {
  const baselineLiteral =
    typeof baselineTurns === "number" && Number.isFinite(baselineTurns) && baselineTurns >= 0
      ? Math.floor(baselineTurns)
      : "null";
  return `(() => {
    const key = ${JSON.stringify(TRACKER_KEY)};
    window[key]?.observer?.disconnect?.();
    const turns = () => ${buildConversationTurnListExpression()};
    const baseline = ${baselineLiteral} ?? turns().length;
    const completeNode = () => Array.from(
      document.querySelectorAll('[role="status"][aria-live="polite"]'),
    ).find((node) => ${JSON.stringify(RESPONSE_COMPLETE_ANNOUNCEMENTS)}.includes((node.textContent || '').trim())) ?? null;
    const isAssistant = (node) => {
      const key = (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key') || '').toLowerCase();
      if (key.endsWith(':user')) return false;
      if (key.endsWith(':assistant')) return true;
      const role = (node.getAttribute?.('data-message-author-role') || node.getAttribute?.('data-turn') || '').toLowerCase();
      if (role === 'user') return false;
      if (role === 'assistant') return true;
      return Boolean(node.querySelector?.('[data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"], [data-message-author-role="assistant"], [data-turn="assistant"]'));
    };
    const tracker = {
      baseline,
      runId: ${JSON.stringify(runId ?? null)},
      submittedUserId: null,
      priorCompleteNode: completeNode(),
      sawIncomplete: false,
      completedTurnIndex: null,
      observer: null,
    };
    tracker.sawIncomplete = !tracker.priorCompleteNode;
    // Only a send from an empty composer can establish archive ownership.
    // Pin its first user node before a durable route can replace the page.
    let awaitingUser = false;
    let firstUser = null;
    if (tracker.runId && baseline === 0 && turns().length === 0 && !location.pathname.includes('/c/')) {
      const start = location.pathname;
      const signal = AbortSignal.timeout(60000);
      let dispatched = false;
      const onSend = event => {
        if (dispatched || window[key] !== tracker || !event.isTrusted) return;
        const send = event.type === 'click'
          ? event.target?.closest?.(${JSON.stringify(SEND_BUTTON_SELECTORS.join(","))})
          : event.key === 'Enter' && !event.shiftKey && event.target?.closest?.(${JSON.stringify(PROMPT_PRIMARY_SELECTOR + "," + PROMPT_FALLBACK_SELECTOR)});
        if (!send) return;
        dispatched = true;
        awaitingUser = tracker.dispatching === true && location.pathname === start && turns().length === 0;
      };
      document.addEventListener('click', onSend, { capture: true, signal });
      document.addEventListener('keydown', onSend, { capture: true, signal });
    }
    const observe = () => {
      if (awaitingUser) {
        const user = document.querySelector('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"]');
        if (location.pathname.includes('/c/') && !${PENDING_CHAT_PATH}.test(location.pathname)) {
          awaitingUser = false;
        } else if (firstUser && firstUser !== user) {
          awaitingUser = false;
        } else if (user) {
          firstUser = user;
          tracker.submittedUserId = user.getAttribute('data-message-id') ||
            user.getAttribute('data-chatgpt-selection-message-id') ||
            user.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0];
          if (tracker.submittedUserId) awaitingUser = false;
        }
      }
      const currentCompleteNode = completeNode();
      if (!currentCompleteNode) {
        tracker.sawIncomplete = true;
        tracker.priorCompleteNode = null;
        return;
      }
      if (!tracker.sawIncomplete && currentCompleteNode === tracker.priorCompleteNode) return;
      const currentTurns = turns();
      for (let index = currentTurns.length - 1; index >= baseline; index -= 1) {
        if (!isAssistant(currentTurns[index])) continue;
        tracker.completedTurnIndex = index;
        tracker.sawIncomplete = false;
        tracker.priorCompleteNode = currentCompleteNode;
        tracker.observer?.disconnect();
        return;
      }
    };
    tracker.observer = new MutationObserver(observe);
    tracker.observer.observe(document.body, { childList: true, subtree: true, characterData: true,
      attributeFilter: ['data-message-id', 'data-chatgpt-selection-message-id', 'data-chatgpt-search-message-ids'] });
    window[key] = tracker;
    return { baseline };
  })()`;
}

export function buildReadCompletionAnnouncementExpression(turnIndex: number): string {
  return `(() => {
    const tracker = window[${JSON.stringify(TRACKER_KEY)}];
    return tracker?.completedTurnIndex === ${Math.floor(turnIndex)} &&
      tracker.completedTurnIndex >= tracker.baseline;
  })()`;
}
