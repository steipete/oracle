import type { ProviderDomAdapter, ProviderDomFlowContext } from "../providerDomFlow.js";
import { joinSelectors } from "../providerDomFlow.js";

const UI_TIMEOUT_MS = 60_000;
const RESPONSE_TIMEOUT_MS = 10 * 60_000;

interface GeminiDomProviderState {
  thinkingMode?: "deep-think" | "extended-thinking";
  inputTimeoutMs?: number;
  timeoutMs?: number;
}

export const GEMINI_THINKING_SELECTORS = {
  input: [
    "rich-textarea .ql-editor",
    '[role="textbox"][aria-label*="prompt" i]',
    'div[contenteditable="true"]',
  ],
  sendButton: ["button.send-button", 'button[aria-label="Send message"]'],
  toolsButton: ["button.toolbox-drawer-button", 'button[aria-label="Tools"]'],
  toolsMenuItem: ['[role="menuitemcheckbox"]', ".toolbox-drawer-item-list-button"],
  thinkingActive: [".toolbox-drawer-item-deselect-button", 'button[aria-label*="Deselect"]'],
  uploadButton: ['button[aria-label="Open upload file menu"]', ".upload-card-button"],
  uploadMenuItem: ['[role="menuitem"]'],
  uploadTrigger: [".hidden-local-file-upload-button", ".hidden-local-upload-button"],
  uploaderContainer: [".uploader-button-container", ".file-uploader"],
  uploaderElement: ["uploader.upload-button"],
  userTurnAttachment: [".file-preview-container"],
  responseTurn: ["model-response"],
  responseText: ["message-content", ".model-response-text message-content"],
  responseComplete: [".response-footer.complete"],
  userQuery: ["user-query"],
  userQueryText: ["user-query-content", ".query-text"],
  spinner: ['[role="progressbar"]'],
  thoughtsToggle: [".thoughts-header-button", '[data-test-id="thoughts-header-button"]'],
  thoughtsContent: ["model-thoughts", '[data-test-id="model-thoughts"]'],
  hasThoughts: [".has-thoughts"],
} as const;

function asSelectorLiteral(selectors: readonly string[]): string {
  return JSON.stringify(joinSelectors(selectors));
}

function promptNotSentError(status: string): Error {
  const reason =
    status === "no-editor"
      ? "the prompt box was not found"
      : status === "empty"
        ? "the prompt box stayed empty after text insertion"
        : "the prompt box could not be verified";
  return new Error(
    `Gemini prompt was not sent: ${reason} (status=${status}). Open Gemini in Chrome, make sure the prompt box is ready, and retry.`,
  );
}

function readTimeouts(ctx: ProviderDomFlowContext): {
  uiTimeoutMs: number;
  responseTimeoutMs: number;
} {
  const state = ctx.state as GeminiDomProviderState | undefined;
  const uiTimeoutMs =
    typeof state?.inputTimeoutMs === "number" && Number.isFinite(state.inputTimeoutMs)
      ? Math.max(1_000, state.inputTimeoutMs)
      : UI_TIMEOUT_MS;
  const responseTimeoutMs =
    typeof state?.timeoutMs === "number" && Number.isFinite(state.timeoutMs)
      ? Math.max(1_000, state.timeoutMs)
      : RESPONSE_TIMEOUT_MS;
  return { uiTimeoutMs, responseTimeoutMs };
}

async function waitForUi(ctx: ProviderDomFlowContext): Promise<void> {
  ctx.log?.("[gemini-web] Waiting for Gemini UI to load...");
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  const { uiTimeoutMs } = readTimeouts(ctx);
  const uiDeadline = Date.now() + uiTimeoutMs;
  let uiReady = false;
  let sawLoginRedirect = false;

  while (Date.now() < uiDeadline) {
    const state = await ctx.evaluate<{ ready?: boolean; requiresLogin?: boolean }>(
      `(() => {
        const editor = document.querySelector(${inputSelector});
        const href = location.href || '';
        const bodyText = (document.body?.innerText || '').toLowerCase();
        const requiresLogin =
          href.includes('accounts.google.com') ||
          (bodyText.includes('sign in') && bodyText.includes('google'));
        return { ready: Boolean(editor), requiresLogin };
      })()`,
    );
    if (state?.ready) {
      uiReady = true;
      break;
    }
    if (state?.requiresLogin) {
      sawLoginRedirect = true;
    }
    await ctx.delay(1_000);
  }

  if (!uiReady) {
    if (sawLoginRedirect) {
      throw new Error("Gemini is showing a sign-in flow. Please sign in in Chrome and retry.");
    }
    throw new Error("Timed out waiting for Gemini UI prompt input to become ready.");
  }
}

function modeLabel(ctx: ProviderDomFlowContext): string {
  return ctx.state?.thinkingMode === "extended-thinking" ? "Extended Thinking" : "Deep Think";
}

// Keep the same matcher in selection and active-state verification.
function modeMatcher(ctx: ProviderDomFlowContext): string {
  const terms =
    ctx.state?.thinkingMode === "extended-thinking"
      ? ["extended thinking", "complex problem solving"]
      : ["deep think", "deep thinking", "max parallel reasoning"];
  return `const matchesMode = (item) => {
    const normalize = (value) => (value || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\\s+/g, ' ').trim();
    const signals = [item.textContent, item.getAttribute('aria-label'), item.getAttribute('data-test-id')];
    for (const child of item.querySelectorAll('[aria-label], [data-test-id]')) {
      signals.push(child.getAttribute('aria-label'), child.getAttribute('data-test-id'));
    }
    return signals.some(value => ${JSON.stringify(terms)}.some(term => normalize(value).includes(term)));
  };`;
}

async function selectMode(ctx: ProviderDomFlowContext): Promise<void> {
  const label = modeLabel(ctx);
  const toolsButtonSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.toolsButton);
  const toolsClickResult = await ctx.evaluate<string>(
    `(() => {
      const btn = document.querySelector(${toolsButtonSelectors});
      if (btn instanceof HTMLElement) {
        btn.click();
        return 'clicked';
      }
      return 'not-found';
    })()`,
  );
  if (toolsClickResult !== "clicked") {
    throw new Error(`Unable to open Gemini tools menu; ${label} toggle is not accessible.`);
  }
  await ctx.delay(1_000);

  const itemSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.toolsMenuItem);
  const clickResult = await ctx.evaluate<string>(
    `(() => {
      ${modeMatcher(ctx)}
      const items = Array.from(document.querySelectorAll(${itemSelectors})).filter(item =>
        item instanceof HTMLElement && item.getClientRects().length > 0 &&
        !item.hasAttribute('disabled') && item.getAttribute('aria-disabled') !== 'true' && matchesMode(item));
      if (items.length !== 1) return 'not-found-or-ambiguous';
      if (items[0].getAttribute('aria-checked') !== 'true') items[0].click();
      return 'clicked';
    })()`,
  );
  if (clickResult !== "clicked") {
    throw new Error(`Unable to select "${label}" unambiguously from Gemini tools menu.`);
  }
  await ctx.delay(1_500);

  const activeSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.thinkingActive);
  const active = await ctx.evaluate<boolean>(
    `(() => {
      ${modeMatcher(ctx)}
      const active = Array.from(document.querySelectorAll(${activeSelectors})).filter(item =>
        item instanceof HTMLElement && item.getClientRects().length > 0);
      return active.length === 1 && matchesMode(active[0]);
    })()`,
  );
  if (!active) {
    throw new Error(`${label} did not appear selected after clicking the tools menu item.`);
  }
}

async function typePrompt(ctx: ProviderDomFlowContext): Promise<void> {
  ctx.log?.("[gemini-web] Typing prompt...");
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  if (ctx.insertText) {
    // Gemini's Quill editor ignores synthetic execCommand input; use trusted insertion.
    const focusResult = await ctx.evaluate<string>(
      `(() => {
        const editor = document.querySelector(${inputSelector});
        if (!(editor instanceof HTMLElement)) return 'no-editor';
        editor.focus();
        editor.textContent = '';
        return 'focused';
      })()`,
    );
    if (focusResult !== "focused") {
      throw promptNotSentError(focusResult ?? "unknown");
    }
    await ctx.insertText(ctx.prompt);
    const inserted = await ctx.evaluate<string>(
      `(() => {
        const editor = document.querySelector(${inputSelector});
        if (!(editor instanceof HTMLElement)) return 'no-editor';
        return (editor.textContent || '').trim().length > 0 ? 'typed' : 'empty';
      })()`,
    );
    if (inserted !== "typed") {
      throw promptNotSentError(inserted ?? "unknown");
    }
    await ctx.delay(500);
    return;
  }
  const typeResult = await ctx.evaluate<string>(
    `(() => {
      const editor = document.querySelector(${inputSelector});
      if (!(editor instanceof HTMLElement)) return 'no-editor';
      editor.focus();
      editor.textContent = '';
      if (typeof document.execCommand === 'function') {
        document.execCommand('insertText', false, ${JSON.stringify(ctx.prompt)});
      } else {
        editor.textContent = ${JSON.stringify(ctx.prompt)};
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(ctx.prompt)} }));
      }
      const typed = (editor.textContent || '').trim().length > 0;
      return typed ? 'typed' : 'empty';
    })()`,
  );
  if (typeResult !== "typed") {
    throw new Error(`Failed to type Gemini prompt (status=${typeResult ?? "unknown"}).`);
  }
  await ctx.delay(500);
}

async function submitPrompt(ctx: ProviderDomFlowContext): Promise<void> {
  ctx.log?.("[gemini-web] Sending prompt...");
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  const sendButtonSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.sendButton);
  const sendResult = await ctx.evaluate<string>(
    `(() => {
      const btn = document.querySelector(${sendButtonSelectors});
      if (btn instanceof HTMLElement) {
        btn.click();
        return 'clicked';
      }
      const editor = document.querySelector(${inputSelector});
      if (editor instanceof HTMLElement) {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
        return 'enter';
      }
      return 'not-found';
    })()`,
  );
  if (sendResult !== "clicked" && sendResult !== "enter") {
    throw new Error("Failed to submit prompt in Gemini thinking mode (send control not found).");
  }
}

async function waitForResponse(ctx: ProviderDomFlowContext): Promise<{ text: string }> {
  ctx.log?.(`[gemini-web] Waiting for ${modeLabel(ctx)} response (this may take a while)...`);
  const responseTurnSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.responseTurn);
  const responseTextSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.responseText);
  const responseCompleteSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.responseComplete);
  const spinnerSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.spinner);
  const { responseTimeoutMs } = readTimeouts(ctx);
  const responseDeadline = Date.now() + responseTimeoutMs;
  let lastLog = 0;
  let responseText = "";

  while (Date.now() < responseDeadline) {
    const payload = await ctx.evaluate<string>(
      `(() => {
        const turns = document.querySelectorAll(${responseTurnSel});
        if (turns.length === 0) return JSON.stringify({ status: 'waiting' });
        const lastTurn = turns[turns.length - 1];
        const footer = lastTurn.querySelector(${responseCompleteSel});
        const content = lastTurn.querySelector(${responseTextSel});
        const text = content?.textContent?.trim() ?? '';
        const lower = text.toLowerCase();
        if (lower.includes('generating your response') || lower.includes('check back later') || lower.includes("i'm on it")) {
          return JSON.stringify({ status: 'generating' });
        }
        if (footer && text.length > 0) {
          return JSON.stringify({ status: 'done', text });
        }
        const spinners = lastTurn.querySelectorAll(${spinnerSel});
        const visibleSpinners = Array.from(spinners).filter((s) => s instanceof HTMLElement && s.offsetParent !== null);
        if (text.length > 0 && visibleSpinners.length === 0 && !footer) {
          return JSON.stringify({ status: 'streaming' });
        }
        return JSON.stringify({ status: 'generating' });
      })()`,
    );

    try {
      const parsed = JSON.parse(payload ?? "{}") as { status?: string; text?: string };
      if (parsed.status === "done" && typeof parsed.text === "string" && parsed.text.length > 0) {
        responseText = parsed.text;
        break;
      }
      const now = Date.now();
      if (now - lastLog > 10_000) {
        ctx.log?.(
          `[gemini-web] ${modeLabel(ctx)} still generating... (${parsed.status ?? "unknown"})`,
        );
        lastLog = now;
      }
    } catch {
      // ignore parse errors while polling
    }
    await ctx.delay(3_000);
  }

  if (!responseText) {
    throw new Error(
      `${modeLabel(ctx)} timed out waiting for response (${Math.ceil(responseTimeoutMs / 1000)} seconds).`,
    );
  }
  return { text: responseText };
}

async function extractThoughts(ctx: ProviderDomFlowContext): Promise<string | null> {
  const thoughtsToggleSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.thoughtsToggle);
  const thoughtsContentSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.thoughtsContent);

  const thinkResult = await ctx.evaluate<string>(
    `(() => {
      const toggle = document.querySelector(${thoughtsToggleSel});
      if (!(toggle instanceof HTMLElement)) return 'no-toggle';
      toggle.click();
      return 'clicked';
    })()`,
  );
  if (thinkResult !== "clicked") {
    return null;
  }

  await ctx.delay(1_500);
  const extractedThoughts = await ctx.evaluate<string>(
    `(() => {
      const el = document.querySelector(${thoughtsContentSel});
      if (!el) return '';
      const full = el.textContent?.trim() ?? '';
      const btn = el.querySelector('.thoughts-header-button, [data-test-id="thoughts-header-button"]');
      const btnText = btn?.textContent?.trim() ?? '';
      if (btnText && full.startsWith(btnText)) {
        return full.slice(btnText.length).trim();
      }
      return full;
    })()`,
  );
  return typeof extractedThoughts === "string" && extractedThoughts.length > 0
    ? extractedThoughts
    : null;
}

export const geminiThinkingDomProvider: ProviderDomAdapter = {
  providerName: "gemini-web",
  waitForUi,
  selectMode,
  typePrompt,
  submitPrompt,
  waitForResponse,
  extractThoughts,
};
