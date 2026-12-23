import { setTimeout as delay } from "node:timers/promises";
import { PENDING_CHAT_PATH } from "../conversationUrl.js";
import type {
  BrowserArchiveMode,
  BrowserArchiveResult,
  BrowserLogger,
  BrowserResearchMode,
  ChromeClient,
} from "../types.js";
import { buildUserTurnAttachmentExpression, renderedUserPrompt } from "./attachments.js";
import { buildSubmittedUserIdExpression } from "./completionAnnouncement.js";

export interface CreatedConversation {
  path?: string;
  messageId: string;
}

export async function readCreatedConversation(
  Runtime: ChromeClient["Runtime"],
  runId: string,
  startUrl: string,
  prompt: string,
) {
  const turn = buildUserTurnAttachmentExpression({
    readSubmission: true,
    minTurnIndex: 0,
    expectedConversationId: null,
    expectedPrompt: "",
  });
  const evaluated = await Runtime.evaluate({
    expression: `(() => { const id = ${buildSubmittedUserIdExpression(runId)}; if (!id) return null; const turn = ${turn}; return turn.messageId === id ? turn : null; })()`,
    returnByValue: true,
  }).catch(() => null);
  return identifyCreatedConversation(startUrl, prompt, evaluated?.result?.value);
}

function chatPath(url?: string | null) {
  if (!url || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (parsed.origin !== "https://chatgpt.com") return undefined;
  return parsed.origin + parsed.pathname.replace(/\/$/, "");
}

// Bind the original submission before later navigation can overwrite the run's last URL.
export function identifyCreatedConversation(
  startUrl: string | null,
  prompt: string,
  submitted?: { url: string | null; text: string; messageId: string; hasBubble?: boolean },
): CreatedConversation | undefined {
  const start = chatPath(startUrl);
  const path = chatPath(submitted?.url);
  if (!start || /\/c(?:\/|$)/.test(start) || !submitted?.messageId || !path) return;
  // The user turn can render before ChatGPT allocates its durable URL. Only the
  // same first message may bind that late route after the answer has been saved.
  const pending = path === start || PENDING_CHAT_PATH.test(path);
  if (!pending && !/\/c\/[a-z0-9-]+$/i.test(path)) return;
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ");
  const text = normalize(submitted.text);
  const matches = (value: string) =>
    value.length > 0 &&
    (value === normalize(prompt) || value === normalize(renderedUserPrompt(prompt)));
  // Older layouts can put the speaker label directly in the turn, outside a message bubble.
  const withoutSpeaker = submitted.hasBubble === false ? text.replace(/^you said: /i, "") : "";
  if (!matches(text) && !matches(withoutSpeaker)) return;
  return { path: pending ? undefined : path, messageId: submitted.messageId };
}

export interface BrowserArchiveDecision {
  mode: BrowserArchiveMode;
  shouldArchive: boolean;
  reason: string;
}

export function isProjectChatgptUrl(url?: string | null): boolean {
  return /\/project(?:[/?#]|$)/i.test(url ?? "");
}

export function isTemporaryChatgptUrl(url?: string | null): boolean {
  try {
    const parsed = new URL(url ?? "");
    return (parsed.searchParams.get("temporary-chat") ?? "").trim().toLowerCase() === "true";
  } catch {
    return false;
  }
}

export function resolveBrowserArchiveDecision({
  mode = "auto",
  chatgptUrl,
  conversationUrl,
  researchMode,
  followUpCount,
}: {
  mode?: BrowserArchiveMode;
  chatgptUrl?: string | null;
  conversationUrl?: string | null;
  researchMode?: BrowserResearchMode;
  followUpCount?: number;
}): BrowserArchiveDecision {
  if (mode === "never") {
    return { mode, shouldArchive: false, reason: "disabled" };
  }
  if (!conversationUrl) {
    return { mode, shouldArchive: false, reason: "missing-conversation-url" };
  }
  if (isTemporaryChatgptUrl(chatgptUrl) || isTemporaryChatgptUrl(conversationUrl)) {
    return { mode, shouldArchive: false, reason: "temporary-chat" };
  }
  if (mode === "always") {
    return { mode, shouldArchive: true, reason: "forced" };
  }
  if (isProjectChatgptUrl(chatgptUrl) || isProjectChatgptUrl(conversationUrl)) {
    return { mode, shouldArchive: false, reason: "project-conversation" };
  }
  if (researchMode === "deep") {
    return { mode, shouldArchive: false, reason: "deep-research" };
  }
  if ((followUpCount ?? 0) > 0) {
    return { mode, shouldArchive: false, reason: "multi-turn" };
  }
  return { mode, shouldArchive: true, reason: "successful-one-shot" };
}

export async function archiveChatGptConversation(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  {
    mode,
    conversationUrl,
    createdConversation,
  }: {
    mode: BrowserArchiveMode;
    conversationUrl?: string | null;
    createdConversation?: CreatedConversation;
  },
): Promise<BrowserArchiveResult> {
  const path = chatPath(conversationUrl);
  if (
    !createdConversation ||
    !path ||
    !/\/c\/[a-z0-9-]+$/i.test(path) ||
    (createdConversation.path && path !== createdConversation.path)
  ) {
    logger("[browser] ChatGPT archive skipped (conversation-not-owned).");
    return {
      mode,
      attempted: false,
      archived: false,
      reason: "conversation-not-owned",
      conversationUrl: conversationUrl ?? undefined,
    };
  }
  const evaluated = await Runtime.evaluate({
    expression: buildArchiveConversationExpression({ ...createdConversation, path }),
    awaitPromise: true,
    returnByValue: true,
  });
  const value = evaluated.result?.value as
    | { status: "archived" | "checking"; conversationUrl?: string | null }
    | { status: "skipped"; reason: string; conversationUrl?: string | null }
    | { status: "failed"; error: string; conversationUrl?: string | null }
    | undefined;
  const resolvedUrl = value?.conversationUrl ?? conversationUrl ?? undefined;
  if (
    value?.status === "archived" ||
    (value?.status === "checking" &&
      (await verifyArchivedComposer(Runtime, { ...createdConversation, path })))
  ) {
    logger("[browser] Archived ChatGPT conversation after saving local artifacts.");
    return { mode, attempted: true, archived: true, conversationUrl: resolvedUrl };
  }
  const reason =
    value?.status === "skipped"
      ? value.reason
      : value?.status === "checking"
        ? "archive-not-confirmed"
        : "archive-failed";
  const error = value?.status === "failed" ? value.error : undefined;
  logger(`[browser] ChatGPT archive skipped (${error ?? reason}).`);
  return {
    mode,
    attempted: true,
    archived: false,
    reason,
    conversationUrl: resolvedUrl,
    error,
  };
}

export function buildArchiveConversationExpressionForTest(
  createdConversation: Required<CreatedConversation>,
): string {
  return buildArchiveConversationExpression(createdConversation);
}

function archiveIdentity(createdConversation: Required<CreatedConversation>): string {
  return `
    const expected = ${JSON.stringify(createdConversation)};
    const conversationUrl = expected.path;
    const currentPath = () => {
      const url = new URL(location.href);
      return url.origin + url.pathname.replace(/\\/$/, '');
    };
    const ownsChat = () => {
      if (currentPath() !== expected.path) return false;
      const user = document.querySelector('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"]');
      const id = user?.getAttribute('data-message-id') || user?.getAttribute('data-chatgpt-selection-message-id') ||
        user?.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0];
      return Boolean(id && id === expected.messageId);
    };
  `;
}

async function verifyArchivedComposer(
  Runtime: ChromeClient["Runtime"],
  createdConversation: Required<CreatedConversation>,
): Promise<boolean> {
  const expression = `(() => {
    ${archiveIdentity(createdConversation)}
    const path = currentPath();
    if (path === 'https://chatgpt.com') return 'loading';
    if (path !== expected.path) return 'other';
    if (!ownsChat()) return 'loading';
    const buttons = document.querySelectorAll('main [data-thread-composer-backdrop] button');
    const found = Array.from(buttons).some(button =>
      !button.closest('nav, aside, [role="navigation"], [data-message-author-role], [data-chatgpt-search-unit-key]') &&
      button.getClientRects().length && getComputedStyle(button).visibility !== 'hidden' &&
      ['unarchive', 'unarchive chat', 'unarchive conversation', 'przywróć czat', 'アーカイブを解除'].includes(
        (button.innerText || button.getAttribute('aria-label') || '').trim().toLowerCase()));
    return found ? 'archived' : 'loading';
  })()`;
  // A navigation can destroy the previous execution context before hydration finishes.
  for (let attempt = 0; attempt < 32; attempt++) {
    const result = await Runtime.evaluate({ expression, returnByValue: true }).catch(() => null);
    if (result?.result?.value === "archived") return true;
    if (result?.result?.value === "other") return false;
    await delay(250);
  }
  return false;
}

function buildArchiveConversationExpression(
  createdConversation: Required<CreatedConversation>,
): string {
  return `(() => {
    ${archiveIdentity(createdConversation)}
    const notOwned = () => ({ status: 'skipped', reason: 'conversation-not-owned', conversationUrl });
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const normalize = (value) =>
      String(value ?? '')
        .replace(/\\s+/g, ' ')
        .trim()
        .toLowerCase();
    const isVisible = (element) => {
      if (!element || !(element instanceof HTMLElement)) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelFor = (element) =>
      normalize(element.getAttribute?.('aria-label') || element.getAttribute?.('title') || element.textContent);
    const click = (element) => {
      const rect = element.getBoundingClientRect();
      const eventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
      };
      if (typeof PointerEvent === 'function') {
        element.dispatchEvent(new PointerEvent('pointerdown', {
          ...eventInit,
          buttons: 1,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }));
      }
      element.dispatchEvent(new MouseEvent('mousedown', { ...eventInit, buttons: 1 }));
      if (typeof PointerEvent === 'function') {
        element.dispatchEvent(new PointerEvent('pointerup', {
          ...eventInit,
          buttons: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }));
      }
      element.dispatchEvent(new MouseEvent('mouseup', { ...eventInit, buttons: 0 }));
      element.dispatchEvent(new MouseEvent('click', { ...eventInit, buttons: 0 }));
    };
    const findConversationMenuButton = () => {
      const buttons = Array.from(document.querySelectorAll('button,[role="button"]'))
        .filter((element) => element instanceof HTMLElement && isVisible(element) &&
          element.closest('header, [role="banner"], #page-header') &&
          !element.closest('aside, nav, [role="navigation"], a[href*="/c/"]'));
      const titleMenus = buttons.filter(button =>
        button.hasAttribute('data-chat-title-menu') && button.getAttribute('aria-haspopup') === 'menu');
      if (titleMenus.length) return titleMenus.length === 1 ? titleMenus[0] : null;
      const labelled = buttons
        .map((element) => ({ element, label: labelFor(element), rect: element.getBoundingClientRect() }))
        .filter(({ label }) =>
          label.includes('more') ||
          label.includes('chat actions') ||
          label.includes('conversation options') ||
          label.includes('open menu') ||
          label.includes('więcej') ||
          label.includes('opcje') ||
          label === 'その他' ||
          label.includes('会話オプション')
        );
      const headerCandidates = labelled
        .filter(({ rect }) => rect.top < 180 && rect.right > window.innerWidth - 420)
        .sort((a, b) => b.rect.right - a.rect.right);
      // Other labelled buttons can belong to the composer or a sidebar conversation.
      return headerCandidates.length === 1 ? headerCandidates[0].element : null;
    };
    const visible = selector => Array.from(document.querySelectorAll(selector)).filter(isVisible);
    const visibleMenuCandidates = (button) => {
      const menus = visible('[role="menu"]');
      if (menus.length !== 1) return [];
      const menu = menus[0];
      const controls = button.getAttribute('aria-controls');
      const owner = menu.getAttribute('aria-labelledby');
      if ((controls && controls !== menu.id) || (owner && owner !== button.id)) return [];
      if (!controls && !owner && button.getAttribute('aria-expanded') !== 'true') return [];
      return Array.from(menu.querySelectorAll('[role="menuitem"],[role="option"],button,div[tabindex],a'))
        .filter(element => isVisible(element) && element.closest('[role="menu"]') === menu);
    };
    // The title menu renders the Archive shortcut as a hidden suffix ("ArchiveA").
    const actionLabel = element => {
      if (element.getAttribute('aria-label') || element.getAttribute('title')) return labelFor(element);
      const text = (element.textContent || '').trim();
      if (text.endsWith('A') && Array.from(element.querySelectorAll('[aria-hidden="true"]'))
        .some(node => node.textContent?.trim() === 'A')) return normalize(text.slice(0, -1));
      return normalize(text);
    };
    const findArchiveMenuItem = (button) => {
      const candidates = visibleMenuCandidates(button);
      return candidates.find((element) => {
        const label = actionLabel(element);
        if (!label) return false;
        if (
          label.includes('unarchive') ||
          label.includes('restore') ||
          label.includes('アーカイブを解除')
        ) return false;
        return (
          label === 'archive' ||
          label === 'archive chat' ||
          label === 'archive conversation' ||
          label === 'archiwizuj' ||
          label === 'アーカイブ' ||
          label === 'アーカイブする'
        );
      }) ?? null;
    };
    const findArchiveConfirmationButton = () => {
      const candidates = Array.from(document.querySelectorAll('[role="dialog"] button,[role="dialog"] [role="button"]'))
        .filter((element) => element instanceof HTMLElement && isVisible(element));
      return candidates.find((element) => {
        const label = labelFor(element);
        if (!label) return false;
        if (
          label.includes('unarchive') ||
          label.includes('restore') ||
          label.includes('アーカイブを解除')
        ) return false;
        return (
          label === 'archive' ||
          label === 'archiwizuj' ||
          label === 'archive conversation' ||
          label === 'archive chat' ||
          label === 'アーカイブ' ||
          label === 'アーカイブする'
        );
      }) ?? null;
    };
    const hasUnarchiveMenuItem = (button) => {
      const candidates = visibleMenuCandidates(button);
      if (findArchiveMenuItem(button)) return false;
      return candidates.some((element) => {
        const label = actionLabel(element);
        return ['unarchive', 'unarchive chat', 'unarchive conversation', 'restore chat',
          'restore conversation', 'przywróć czat', 'przywroc czat', 'アーカイブを解除'].includes(label);
      });
    };
    const notifications = () => visible('[role="status"],[role="alert"],[data-testid*="toast"],[class*="toast"],[class*="snackbar"]');
    const noticeText = node => {
      let text = normalize(node.textContent);
      for (const action of node.querySelectorAll('button,[role="button"]')) {
        const suffix = normalize(action.textContent);
        if (suffix && text.endsWith(suffix)) text = text.slice(0, -suffix.length).trim();
      }
      return text || labelFor(node);
    };
    const previousNotices = new Map(notifications().map(node => [node, noticeText(node)]));
    const hasArchiveConfirmation = () => {
      const labels = notifications().filter(node => previousNotices.get(node) !== noticeText(node)).map(noticeText);
      // "unarchived" contains "archived", so each toast is judged on its own.
      return labels.some((label) => {
        if (!label) return false;
        if (
          label.includes('unarchive') ||
          label.includes('restore') ||
          label.includes('アーカイブを解除')
        ) return false;
        const message = label.replace(/\\s*undo$/, '').replace(/[.!。]+$/, '').trim();
        return ['archived', 'conversation archived', 'chat archived', 'zarchiwizowano',
          'zarchiwizowano czat', 'アーカイブしました', 'アーカイブされました',
          'チャットをアーカイブしました', 'チャットがアーカイブされました'].includes(message);
      });
    };
    const waitForArchiveConfirmation = async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (currentPath() !== 'https://chatgpt.com' && !ownsChat()) return false;
        if (hasArchiveConfirmation()) return true;
        await sleep(150);
      }
      return false;
    };
    const openHeaderMenu = async () => {
      if (!ownsChat() || visible('[role="menu"],[role="dialog"]').length) return null;
      const button = findConversationMenuButton();
      if (!button) return null;
      click(button);
      await sleep(350);
      return ownsChat() && button === findConversationMenuButton() ? button : null;
    };
    const closeMenu = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const verifyArchivedStateFromMenu = async () => {
      const button = await openHeaderMenu();
      if (!button) return false;
      const archived = hasUnarchiveMenuItem(button);
      closeMenu();
      return archived;
    };
    return (async () => {
      const menuButton = await openHeaderMenu();
      if (!ownsChat()) return notOwned();
      if (!menuButton) {
        return { status: 'skipped', reason: 'conversation-menu-not-found', conversationUrl };
      }
      const archiveItem = findArchiveMenuItem(menuButton);
      if (!archiveItem || visible('[role="dialog"]').length) {
        closeMenu();
        return { status: 'skipped', reason: 'archive-menu-item-not-found', conversationUrl };
      }
      let interrupted = false;
      const watch = new AbortController();
      const onInput = e => { if (e.isTrusted) interrupted = true; };
      for (const type of ['input', 'keydown', 'pointerdown']) {
        document.addEventListener(type, onInput, { capture: true, signal: watch.signal });
      }
      try {
        click(archiveItem);
        await sleep(350);
        if (ownsChat() && visible('[role="dialog"]').length === 1) {
          const confirmButton = findArchiveConfirmationButton();
          if (confirmButton) {
            click(confirmButton);
            await sleep(500);
          }
        }
        if (await waitForArchiveConfirmation() || await verifyArchivedStateFromMenu()) {
          return { status: 'archived', conversationUrl };
        }
        // Title-menu archiving can return to an empty homepage without a toast.
        if (menuButton.hasAttribute('data-chat-title-menu') && !interrupted &&
            location.href === 'https://chatgpt.com/' && !visible('[role="dialog"],[role="menu"]').length) {
          const editors = visible('main form [contenteditable="true"][role="textbox"], main form textarea');
          if (editors.length === 1 && !(editors[0].value || editors[0].innerText || '').trim()) {
            location.replace(expected.path);
            return { status: 'checking', conversationUrl };
          }
        }
        return { status: 'skipped', reason: 'archive-not-confirmed', conversationUrl };
      } finally {
        watch.abort();
      }
    })().catch((error) => ({
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      conversationUrl,
    }));
  })()`;
}
