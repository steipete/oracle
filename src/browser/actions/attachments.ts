import { withoutBrowserCancellation } from "../cancellation.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { Lexer, type Token, type Tokens } from "marked";
import type { ChromeClient, BrowserAttachment, BrowserLogger } from "../types.js";
import { INPUT_SELECTORS, SEND_BUTTON_SELECTORS, UPLOAD_STATUS_SELECTORS } from "../constants.js";
import { buildConversationTurnListExpression } from "../conversationTurns.js";
import { delay } from "../utils.js";
import { logDomFailure } from "../domDebug.js";
import { BrowserAutomationError } from "../../oracle/errors.js";
import { transferAttachmentViaDataTransfer } from "./attachmentDataTransfer.js";
import { buildAttachmentProgressExpression } from "./attachmentProgress.js";
import { buildActiveComposerRootExpression } from "./composerRoot.js";
import {
  assertComposerPlusStayedInPlace,
  assertComposerNavigationSnapshot,
  buildComposerNavigationValidationExpression,
  buildComposerNavigationProbeExpression,
  withGuardedFileInput,
  dispatchGuardedFileInputEvents,
  clearGuardedFileInput,
} from "./attachmentContext.js";
export {
  captureComposerNavigationUrl,
  assertComposerPlusStayedInPlace,
  buildComposerNavigationProbeExpression,
  assertComposerNavigationSnapshot,
  composerNavigationIdentityFromUrl,
} from "./attachmentContext.js";
import {
  beginAttachmentEvidence,
  confirmAttachmentEvidence,
  buildAttachmentEvidenceExpression,
} from "./attachmentEvidence.js";

export function buildAttachmentNamePattern(
  expectedName: string,
  allowStemOnly = false,
): RegExp | null {
  const baseName = expectedName.split("/").pop()?.split("\\").pop() ?? expectedName;
  const normalizedExpected = baseName.toLowerCase().replace(/\s+/g, " ").trim();
  if (!normalizedExpected) return null;
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Unicode letters, numbers, and combining marks continue a filename, not its label.
  const filenameChars = String.raw`\p{L}\p{N}\p{M}._-`;
  const boundary = `(?=$|[^${filenameChars}])`;
  const extensionIndex = normalizedExpected.lastIndexOf(".");
  let name = `${escape(normalizedExpected)}${boundary}`;
  if (extensionIndex > 0 && extensionIndex < normalizedExpected.length - 1) {
    const stem = normalizedExpected.slice(0, extensionIndex);
    const extension = escape(normalizedExpected.slice(extensionIndex));
    name = `${escape(stem)}(?:\\s*\\([0-9]+(?:-[0-9]+)*\\))?${extension}${boundary}`;
    if (allowStemOnly && stem.length >= 6) {
      // A visible extension or collision suffix must not fall through to a bare stem.
      name = `(?:${name}|${escape(stem)}(?!\\s*[.(])${boundary})`;
    }
  }
  return new RegExp(`(?:^|[^${filenameChars}])${name}`, "iu");
}

export interface ComposerPlusActivationResult {
  method: "trusted-keyboard" | "synthetic" | "unavailable";
  startUrl: string;
}

type ComposerPlusProbe = {
  status?: "focused" | "missing" | "work-selected" | "mode-unverified" | "context-changed";
  navigation?: unknown;
  startUrl?: string;
  focused?: boolean;
};

const COMPOSER_PLUS_SELECTORS = [
  "#composer-plus-btn",
  'button[data-testid="composer-plus-btn"]',
  'button[data-composer-navigation-target="add-context"]',
];

export async function activateComposerPlus(
  runtime: ChromeClient["Runtime"],
  input?: ChromeClient["Input"],
  navigationUrl?: string,
): Promise<ComposerPlusActivationResult> {
  const guardId = randomUUID();
  const probe = await Promise.resolve(
    runtime.evaluate({
      expression: `(() => {
        const navigation = ${navigationUrl ? buildComposerNavigationValidationExpression(navigationUrl) : buildComposerNavigationProbeExpression()};
        const startUrl = navigation.currentUrl;
        if (navigation.contextMatches === false) return { status: 'context-changed', startUrl, navigation };
        if (navigation.workSelected) {
          return { status: 'work-selected', startUrl };
        }
        if (navigation.modeUnverified) return { status: 'mode-unverified', startUrl };
        const selectors = ${JSON.stringify(COMPOSER_PLUS_SELECTORS)};
        for (const selector of selectors) {
          const node = document.querySelector(selector);
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const nodes = window.__oracleAttachmentPlusNodes ??= Object.create(null);
          nodes[${JSON.stringify(guardId)}] = node;
          node.focus({ preventScroll: true });
          return { status: 'focused', startUrl, focused: document.activeElement === node };
        }
        return { status: 'missing', startUrl };
      })()`,
      returnByValue: true,
    }),
  ).then((result) => result?.result?.value as ComposerPlusProbe | undefined);

  const startUrl = navigationUrl ?? (typeof probe?.startUrl === "string" ? probe.startUrl : "");
  if (probe?.status === "context-changed") {
    assertComposerNavigationSnapshot(startUrl, probe.navigation);
  }
  if (probe?.status === "mode-unverified") {
    throw new BrowserAutomationError(
      "ChatGPT mode could not be verified; attachment preparation was stopped.",
      {
        stage: "upload-attachment",
        code: "attachment-control-mode-unverified",
        startUrl,
      },
    );
  }
  if (probe?.status === "work-selected") {
    throw new BrowserAutomationError(
      "Oracle refused to open the attachment menu because ChatGPT is in Work mode.",
      {
        stage: "upload-attachment",
        code: "attachment-control-work-mode",
        startUrl,
      },
    );
  }
  if (probe?.status !== "focused") {
    return { method: "unavailable", startUrl };
  }

  const trusted = Boolean(input && typeof input.dispatchKeyEvent === "function");
  let delivery: { sawKeyDown?: boolean; clicked?: boolean; blocked?: unknown } | undefined;
  try {
    const prepared = await runtime.evaluate({
      expression: `(() => {
        const button = window.__oracleAttachmentPlusNodes?.[${JSON.stringify(guardId)}];
        const check = () => {
          const navigation = ${buildComposerNavigationValidationExpression(startUrl)};
          const rect = button?.getBoundingClientRect();
          return { ...navigation, focused: button instanceof HTMLElement && button.isConnected &&
            document.activeElement === button && ${JSON.stringify(COMPOSER_PLUS_SELECTORS)}.map(selector => document.querySelector(selector)).find(node => {
              if (!(node instanceof HTMLElement)) return false;
              const bounds = node.getBoundingClientRect();
              return bounds.width > 0 && bounds.height > 0;
            }) === button &&
            !button.hasAttribute('disabled') && button.getAttribute('aria-disabled') !== 'true' &&
            rect.width > 0 && rect.height > 0 };
        };
        const safeCheck = () => { try { return check(); } catch { return { currentUrl: location.href, contextMatches: false, focused: false }; } };
        const guard = { sawKeyDown: false, clicked: false, blocked: null };
        const cancel = (event, state) => { event.preventDefault(); event.stopImmediatePropagation(); guard.blocked = state; };
        const onKey = event => {
          if (event.key !== 'Enter' || !event.isTrusted) return;
          if (event.type === 'keyup') { if (guard.blocked) cancel(event, guard.blocked); return; }
          guard.sawKeyDown = true;
          const state = safeCheck();
          if (guard.blocked || !state.contextMatches || !state.focused) cancel(event, guard.blocked ?? state);
        };
        const onClick = event => {
          if (!guard.sawKeyDown && ${trusted}) return;
          const state = safeCheck();
          if (guard.blocked || !state.contextMatches || !state.focused || !(event.target instanceof Node) || !button.contains(event.target)) cancel(event, guard.blocked ?? state);
          else guard.clicked = true;
        };
        guard.cleanup = () => {
          window.removeEventListener('keydown', onKey, true);
          window.removeEventListener('keyup', onKey, true);
          window.removeEventListener('click', onClick, true);
        };
        const guards = window.__oracleAttachmentPlusGuards ??= Object.create(null);
        guards[${JSON.stringify(guardId)}] = guard;
        const state = safeCheck();
        if (!state.contextMatches || !state.focused) { guard.blocked = state; return state; }
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('keyup', onKey, true);
        window.addEventListener('click', onClick, true);
        if (!${trusted}) button.click();
        return state;
      })()`,
      returnByValue: true,
    });
    const state = prepared.result?.value as { focused?: boolean } | undefined;
    assertComposerNavigationSnapshot(startUrl, state);
    if (!state?.focused)
      throw new BrowserAutomationError(
        "Attachment menu focus changed before activation; upload was stopped.",
        { stage: "upload-attachment", code: "attachment-plus-not-ready" },
      );
    if (trusted && input) {
      const enter = {
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      } as const;
      // A transport failure can follow a successful dispatch; never activate twice.
      await input.dispatchKeyEvent({ type: "keyDown", ...enter, text: "\r", unmodifiedText: "\r" });
      await input.dispatchKeyEvent({ type: "keyUp", ...enter });
    }
  } finally {
    const observed = await withoutBrowserCancellation(() =>
      runtime
        .evaluate({
          expression: `(() => {
        const guards = window.__oracleAttachmentPlusGuards;
        const guard = guards?.[${JSON.stringify(guardId)}];
        const nodes = window.__oracleAttachmentPlusNodes;
        if (nodes) delete nodes[${JSON.stringify(guardId)}];
        if (!guard) return null;
        const summary = { sawKeyDown: guard.sawKeyDown, clicked: guard.clicked, blocked: guard.blocked };
        guard.cleanup(); delete guards[${JSON.stringify(guardId)}]; return summary;
      })()`,
          returnByValue: true,
        })
        .catch(() => undefined),
    );
    delivery = observed?.result?.value as typeof delivery;
  }
  if (delivery?.blocked) {
    assertComposerNavigationSnapshot(startUrl, delivery.blocked);
    throw new BrowserAutomationError(
      "Attachment menu focus changed at activation; upload was stopped.",
      { stage: "upload-attachment", code: "attachment-plus-not-ready" },
    );
  }
  if (!delivery || (trusted ? !delivery.sawKeyDown : !delivery.clicked)) {
    throw new BrowserAutomationError(
      "Attachment menu activation could not be verified; do not retry automatically.",
      { stage: "upload-attachment", code: "attachment-plus-ambiguous" },
    );
  }
  return { method: trusted ? "trusted-keyboard" : "synthetic", startUrl };
}

export async function uploadAttachmentFile(
  deps: {
    runtime: ChromeClient["Runtime"];
    dom?: ChromeClient["DOM"];
    input?: ChromeClient["Input"];
  },
  attachment: BrowserAttachment,
  logger: BrowserLogger,
  options?: { expectedCount?: number; navigationUrl?: string },
): Promise<boolean> {
  const { runtime, dom, input } = deps;
  if (!dom) {
    throw new Error("DOM domain unavailable while uploading attachments.");
  }
  const expectedCount =
    typeof options?.expectedCount === "number" && Number.isFinite(options.expectedCount)
      ? Math.max(0, Math.floor(options.expectedCount))
      : 0;

  const readAttachmentSignals = async (name: string) => {
    const namePattern = buildAttachmentNamePattern(name, true);
    const check = await runtime.evaluate({
      expression: `(() => {
        const expected = ${JSON.stringify(name)};
        const normalizedExpected = String(expected || '').toLowerCase().replace(/\\s+/g, ' ').trim();
        const expectedNoExt = normalizedExpected.replace(/\\.[a-z0-9]{1,10}$/i, '');
        const namePatternSource = ${JSON.stringify(namePattern?.source ?? "")};
        const namePattern = namePatternSource ? new RegExp(namePatternSource, 'iu') : null;
        const normalize = (value) => String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim();
        const matchesExpected = (value) => {
          const text = normalize(value);
          if (!text) return false;
          if (namePattern?.test(text)) return true;
          if (text.includes('…') || text.includes('...')) {
            const marker = text.includes('…') ? '…' : '...';
            const [prefixRaw, suffixRaw] = text.split(marker);
            const prefix = normalize(prefixRaw);
            const suffix = normalize(suffixRaw);
            const target = expectedNoExt.length >= 6 ? expectedNoExt : normalizedExpected;
            const matchesPrefix = !prefix || target.includes(prefix);
            const matchesSuffix = !suffix || target.includes(suffix);
            return matchesPrefix && matchesSuffix;
          }
          return false;
        };

        const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
        const findPromptNode = () => {
          for (const selector of promptSelectors) {
            const nodes = Array.from(document.querySelectorAll(selector));
            for (const node of nodes) {
              if (!(node instanceof HTMLElement)) continue;
              const rect = node.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) return node;
            }
          }
          for (const selector of promptSelectors) {
            const node = document.querySelector(selector);
            if (node) return node;
          }
          return null;
        };
        const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
        const attachmentSelectors = [
          'input[type="file"]',
          '[data-testid*="attachment"]',
          '[data-testid*="upload"]',
          '[aria-label*="Remove"]',
          '[aria-label*="remove"]',
        ];
        const locateComposerRoot = () => {
          const promptNode = findPromptNode();
          if (promptNode) {
            const initial =
              promptNode.closest('[data-testid*="composer"]') ??
              promptNode.closest('form') ??
              promptNode.parentElement ??
              document.body;
            let current = initial;
            let fallback = initial;
            while (current && current !== document.body) {
              const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
              if (hasSend) {
                fallback = current;
                const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
                if (hasAttachment) {
                  return current;
                }
              }
              current = current.parentElement;
            }
            return fallback ?? initial;
          }
          return document.querySelector('form') ?? document.body;
        };
        const root = locateComposerRoot();
        const scope = (() => {
          if (!root) return document.body;
          const parent = root.parentElement;
          const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
          return parentHasSend ? parent : root;
        })();
        const rootTextRaw = root ? (root.innerText || root.textContent || '') : '';
        const chipSelector = [
          '[data-testid*="attachment"]',
          '[data-testid*="chip"]',
          '[data-testid*="upload"]',
          '[data-testid*="file"]',
          '[aria-label*="Remove"]',
          'button[aria-label*="Remove"]',
          '[aria-label*="remove"]',
        ].join(',');
        const localCandidates = scope ? Array.from(scope.querySelectorAll(chipSelector)) : [];
        const globalCandidates = Array.from(document.querySelectorAll(chipSelector));
        const matchCandidates = localCandidates.length > 0 ? localCandidates : globalCandidates;
        const serializeChip = (node) => {
          const text = node?.textContent ?? '';
          const aria = node?.getAttribute?.('aria-label') ?? '';
          const title = node?.getAttribute?.('title') ?? '';
          const testid = node?.getAttribute?.('data-testid') ?? '';
          return [text, aria, title, testid].map(normalize).join('|');
        };
        const chipSignature = localCandidates.map(serializeChip).join('||');
        let uiMatch = false;
        for (const node of matchCandidates) {
          if (node?.tagName === 'INPUT' && node?.type === 'file') continue;
          const text = node?.textContent ?? '';
          const aria = node?.getAttribute?.('aria-label') ?? '';
          const title = node?.getAttribute?.('title') ?? '';
          if ([text, aria, title].some(matchesExpected)) {
            uiMatch = true;
            break;
          }
        }

        if (!uiMatch) {
          const removeScope = root ?? document;
          const cardTexts = Array.from(removeScope.querySelectorAll('[aria-label*="Remove"],[aria-label*="remove"]')).map(
            (btn) => btn?.parentElement?.parentElement?.innerText ?? '',
          );
          if (cardTexts.some(matchesExpected)) {
            uiMatch = true;
          }
        }

        const inputScope = scope ? Array.from(scope.querySelectorAll('input[type="file"]')) : [];
        const inputs = [];
        const inputSeen = new Set();
        for (const el of [...inputScope, ...Array.from(document.querySelectorAll('input[type="file"]'))]) {
          if (!inputSeen.has(el)) {
            inputSeen.add(el);
            inputs.push(el);
          }
        }
        const inputNames = [];
        let inputCount = 0;
        for (const el of inputs) {
          if (!(el instanceof HTMLInputElement)) continue;
          const files = Array.from(el.files || []);
          if (files.length > 0) {
            inputCount += files.length;
            for (const file of files) {
              if (file?.name) inputNames.push(file.name);
            }
          }
        }
        const inputMatch = inputNames.some((file) => matchesExpected(file));
        const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
        const uploading = uploadingSelectors.some((selector) => {
          return Array.from(document.querySelectorAll(selector)).some((node) => {
            const ariaBusy = node.getAttribute?.('aria-busy');
            const dataState = node.getAttribute?.('data-state');
            if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
              return true;
            }
            const text = node.textContent?.toLowerCase?.() ?? '';
            return /\\buploading\\b/.test(text) || /\\bprocessing\\b/.test(text);
          });
        });

        const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
        const collectFileCount = (candidates) => {
          let count = 0;
          for (const node of candidates) {
            if (!(node instanceof HTMLElement)) continue;
            if (node.matches('textarea,input,[contenteditable="true"]')) continue;
            const dataTestId = node.getAttribute?.('data-testid') ?? '';
            const aria = node.getAttribute?.('aria-label') ?? '';
            const title = node.getAttribute?.('title') ?? '';
            const tooltip =
              node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
            const text = node.textContent ?? '';
            const parent = node.parentElement;
            const parentText = parent?.textContent ?? '';
            const parentAria = parent?.getAttribute?.('aria-label') ?? '';
            const parentTitle = parent?.getAttribute?.('title') ?? '';
            const parentTooltip =
              parent?.getAttribute?.('data-tooltip') ?? parent?.getAttribute?.('data-tooltip-content') ?? '';
            const parentTestId = parent?.getAttribute?.('data-testid') ?? '';
            const values = [
              text,
              aria,
              title,
              tooltip,
              dataTestId,
              parentText,
              parentAria,
              parentTitle,
              parentTooltip,
              parentTestId,
            ];
            let hasFileHint = false;
            for (const raw of values) {
              if (!raw) continue;
              const normalized = normalize(raw);
              if (normalized.includes('file') || normalized.includes('attachment')) {
                hasFileHint = true;
                break;
              }
            }
            if (!hasFileHint) continue;
            for (const raw of values) {
              if (!raw) continue;
              const match = normalize(raw).match(countRegex);
              if (match) {
                const parsed = Number(match[1]);
                if (Number.isFinite(parsed)) {
                  count = Math.max(count, parsed);
                }
              }
            }
          }
          return count;
        };
        const fileCountSelectors = [
          'button',
          '[role="button"]',
          '[data-testid*="file"]',
          '[data-testid*="upload"]',
          '[data-testid*="attachment"]',
          '[data-testid*="chip"]',
          '[aria-label*="file"]',
          '[title*="file"]',
          '[aria-label*="attachment"]',
          '[title*="attachment"]',
        ].join(',');
        const fileCountScope =
          scope && scope !== document.body
            ? scope
            : root && root !== document.body
              ? root
              : null;
        const localFileNodes = fileCountScope
          ? Array.from(fileCountScope.querySelectorAll(fileCountSelectors))
          : [];
        const fileCount = collectFileCount(localFileNodes);
        const hasAttachmentSignal = localCandidates.length > 0 || inputCount > 0 || uploading;
        if (!uiMatch && rootTextRaw && hasAttachmentSignal && matchesExpected(rootTextRaw)) {
          uiMatch = true;
        }

        return {
          ui: uiMatch || (${buildAttachmentEvidenceExpression([name])})[0],
          input: inputMatch,
          inputCount,
          chipCount: localCandidates.length,
          chipSignature,
          uploading,
          fileCount,
        };
      })()`,
      returnByValue: true,
    });
    const value = check?.result?.value as
      | {
          ui?: boolean;
          input?: boolean;
          inputCount?: number;
          chipCount?: number;
          chipSignature?: string;
          uploading?: boolean;
          fileCount?: number;
        }
      | undefined;
    return {
      ui: Boolean(value?.ui),
      input: Boolean(value?.input),
      inputCount: typeof value?.inputCount === "number" ? value?.inputCount : 0,
      chipCount: typeof value?.chipCount === "number" ? value?.chipCount : 0,
      chipSignature: typeof value?.chipSignature === "string" ? value?.chipSignature : "",
      uploading: Boolean(value?.uploading),
      fileCount: typeof value?.fileCount === "number" ? value?.fileCount : 0,
    };
  };

  // Work suggestions sit close to the composer. Activate only the exact plus control and
  // verify that the page did not enter Work or another conversation before touching files.
  const plusActivation = await activateComposerPlus(runtime, input, options?.navigationUrl);
  const navigationUrl = options?.navigationUrl ?? plusActivation.startUrl;
  const assertNavigation = () => assertComposerPlusStayedInPlace(runtime, navigationUrl);
  await delay(350);
  await assertNavigation();

  const normalizeForMatch = (value: string): string =>
    String(value || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  const expectedName = path.basename(attachment.path);
  const expectedNamePattern = buildAttachmentNamePattern(expectedName, true);
  const matchesExpectedName = (value: string): boolean => {
    const normalized = normalizeForMatch(value);
    if (!normalized) return false;
    return expectedNamePattern?.test(normalized) ?? false;
  };
  const isImageAttachment = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif)$/i.test(expectedName);
  const attachmentUiTimeoutMs = 25_000;
  const attachmentUiSignalWaitMs = 5_000;

  const initialSignals = await readAttachmentSignals(expectedName);
  let inputConfirmed = false;

  if (initialSignals.ui) {
    logger(`Attachment already present: ${path.basename(attachment.path)}`);
    return true;
  }
  const isExpectedSatisfied = (signals: { chipCount?: number; ui?: boolean }): boolean => {
    if (expectedCount <= 0) return false;
    const chipCount = typeof signals.chipCount === "number" ? signals.chipCount : 0;
    return Boolean(signals.ui && chipCount >= expectedCount);
  };
  if (initialSignals.input) {
    logger(`Attachment already queued in file input: ${path.basename(attachment.path)}`);
    return true;
  }

  const documentNode = await dom.getDocument();
  const candidateSetup = await runtime.evaluate({
    expression: `(() => {
      const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
      const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
      const findPromptNode = () => {
        for (const selector of promptSelectors) {
          const nodes = Array.from(document.querySelectorAll(selector));
          for (const node of nodes) {
            if (!(node instanceof HTMLElement)) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return node;
          }
        }
        for (const selector of promptSelectors) {
          const node = document.querySelector(selector);
          if (node) return node;
        }
        return null;
      };
      const attachmentSelectors = [
        'input[type="file"]',
        '[data-testid*="attachment"]',
        '[data-testid*="upload"]',
        '[aria-label*="Remove"]',
        '[aria-label*="remove"]',
      ];
      const locateComposerRoot = () => {
        const promptNode = findPromptNode();
        if (promptNode) {
          const initial =
            promptNode.closest('[data-testid*="composer"]') ??
            promptNode.closest('form') ??
            promptNode.parentElement ??
            document.body;
          let current = initial;
          let fallback = initial;
          while (current && current !== document.body) {
            const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
            if (hasSend) {
              fallback = current;
              const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
              if (hasAttachment) {
                return current;
              }
            }
            current = current.parentElement;
          }
          return fallback ?? initial;
        }
        return document.querySelector('form') ?? document.body;
      };
      const root = locateComposerRoot();
      const scope = (() => {
        if (!root) return document.body;
        const parent = root.parentElement;
        const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
        return parentHasSend ? parent : root;
      })();
      const localInputs = scope ? Array.from(scope.querySelectorAll('input[type="file"]')) : [];
      const globalInputs = Array.from(document.querySelectorAll('input[type="file"]'));
      const inputs = [];
      const inputSeen = new Set();
      for (const el of [...localInputs, ...globalInputs]) {
        if (!inputSeen.has(el)) {
          inputSeen.add(el);
          inputs.push(el);
        }
      }
      const baselineInputCount = inputs.reduce((total, el) => {
        if (!(el instanceof HTMLInputElement)) return total;
        const count = Array.from(el.files || []).length;
        return total + count;
      }, 0);
      const isImageAttachment = ${JSON.stringify(isImageAttachment)};
      const acceptIsImageOnly = (accept) => {
        if (!accept) return false;
        const parts = String(accept)
          .split(',')
          .map((p) => p.trim().toLowerCase())
          .filter(Boolean);
        return parts.length > 0 && parts.every((p) => p.startsWith('image/'));
      };
      const chipContainer = scope ?? document;
        const chipSelector = '[data-testid*="attachment"],[data-testid*="chip"],[data-testid*="upload"],[data-testid*="file"],[aria-label*="Remove"],[aria-label*="remove"]';
      const baselineChipCount = chipContainer.querySelectorAll(chipSelector).length;
      const baselineChips = Array.from(chipContainer.querySelectorAll(chipSelector))
        .slice(0, 20)
        .map((node) => ({
          text: (node.textContent || '').trim(),
          aria: node.getAttribute?.('aria-label') ?? '',
          title: node.getAttribute?.('title') ?? '',
          testid: node.getAttribute?.('data-testid') ?? '',
        }));
      const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
      const baselineUploading = uploadingSelectors.some((selector) => {
        return Array.from(document.querySelectorAll(selector)).some((node) => {
          const ariaBusy = node.getAttribute?.('aria-busy');
          const dataState = node.getAttribute?.('data-state');
          if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
            return true;
          }
          const text = node.textContent?.toLowerCase?.() ?? '';
          return /\\buploading\\b/.test(text) || /\\bprocessing\\b/.test(text);
        });
      });
      const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
      const collectFileCount = (candidates) => {
        let count = 0;
        for (const node of candidates) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches('textarea,input,[contenteditable="true"]')) continue;
          const dataTestId = node.getAttribute?.('data-testid') ?? '';
          const aria = node.getAttribute?.('aria-label') ?? '';
          const title = node.getAttribute?.('title') ?? '';
          const tooltip =
            node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
          const text = node.textContent ?? '';
          const parent = node.parentElement;
          const parentText = parent?.textContent ?? '';
          const parentAria = parent?.getAttribute?.('aria-label') ?? '';
          const parentTitle = parent?.getAttribute?.('title') ?? '';
          const parentTooltip =
            parent?.getAttribute?.('data-tooltip') ?? parent?.getAttribute?.('data-tooltip-content') ?? '';
          const parentTestId = parent?.getAttribute?.('data-testid') ?? '';
          const values = [
            text,
            aria,
            title,
            tooltip,
            dataTestId,
            parentText,
            parentAria,
            parentTitle,
            parentTooltip,
            parentTestId,
          ];
          let hasFileHint = false;
          for (const raw of values) {
            if (!raw) continue;
            const lowered = String(raw).toLowerCase();
            if (lowered.includes('file') || lowered.includes('attachment')) {
              hasFileHint = true;
              break;
            }
          }
          if (!hasFileHint) continue;
          for (const raw of values) {
            if (!raw) continue;
            const match = String(raw).toLowerCase().match(countRegex);
            if (match) {
              const parsed = Number(match[1]);
              if (Number.isFinite(parsed)) {
                count = Math.max(count, parsed);
              }
            }
          }
        }
        return count;
      };
      const fileCountSelectors = [
        'button',
        '[role="button"]',
        '[data-testid*="file"]',
        '[data-testid*="upload"]',
        '[data-testid*="attachment"]',
        '[data-testid*="chip"]',
        '[aria-label*="file"]',
        '[title*="file"]',
        '[aria-label*="attachment"]',
        '[title*="attachment"]',
      ].join(',');
      const fileCountScope =
        scope && scope !== document.body
          ? scope
          : root && root !== document.body
            ? root
            : null;
      const localFileNodes = fileCountScope
        ? Array.from(fileCountScope.querySelectorAll(fileCountSelectors))
        : [];
      const baselineFileCount = collectFileCount(localFileNodes);

      // Mark candidates with stable indices so we can select them via DOM.querySelector.
      // Learned: ChatGPT sometimes renders a zero-sized file input that does *not* trigger uploads;
      // keep it as a fallback, but strongly prefer visible (even sr-only 1x1) inputs.
      const localSet = new Set(localInputs);
      let idx = 0;
      let candidates = inputs.map((el) => {
        const accept = el.getAttribute('accept') || '';
        const imageOnly = acceptIsImageOnly(accept);
        const rect = el instanceof HTMLElement ? el.getBoundingClientRect() : { width: 0, height: 0 };
        const visible = rect.width > 0 && rect.height > 0;
        const local = localSet.has(el);
        const score =
          (el.hasAttribute('multiple') ? 100 : 0) +
          (local ? 40 : 0) +
          (visible ? 30 : -200) +
          (!imageOnly ? 30 : isImageAttachment ? 20 : 5);
        el.setAttribute('data-oracle-upload-candidate', 'true');
        el.setAttribute('data-oracle-upload-idx', String(idx));
        return { idx: idx++, score, imageOnly };
      });

      // When the attachment isn't an image, avoid inputs that only accept images.
      // Some ChatGPT surfaces expose multiple file inputs (e.g. image-only vs generic upload).
      if (!isImageAttachment) {
        const nonImage = candidates.filter((candidate) => !candidate.imageOnly);
        if (nonImage.length > 0) {
          candidates = nonImage;
        }
      }

      // Prefer higher scores first.
      candidates.sort((a, b) => b.score - a.score);
      return {
        ok: candidates.length > 0,
        baselineChipCount,
        baselineChips,
        baselineUploading,
        baselineFileCount,
        baselineInputCount,
        order: candidates.map((c) => c.idx),
      };
    })()`,
    returnByValue: true,
  });
  const candidateValue = candidateSetup?.result?.value as
    | {
        ok?: boolean;
        baselineChipCount?: number;
        baselineChips?: Array<Record<string, string>>;
        baselineUploading?: boolean;
        baselineFileCount?: number;
        baselineInputCount?: number;
        order?: number[];
      }
    | undefined;
  const candidateOrder = Array.isArray(candidateValue?.order) ? candidateValue.order : [];
  const baselineChipCount =
    typeof candidateValue?.baselineChipCount === "number" ? candidateValue.baselineChipCount : 0;
  const baselineChips = Array.isArray(candidateValue?.baselineChips)
    ? candidateValue.baselineChips
    : [];
  const baselineUploading = Boolean(candidateValue?.baselineUploading);
  const baselineInputCount =
    typeof candidateValue?.baselineInputCount === "number" ? candidateValue.baselineInputCount : 0;
  const serializeChips = (chips: Array<Record<string, string>>): string =>
    chips
      .map((chip) =>
        [chip.text, chip.aria, chip.title, chip.testid]
          .map((value) =>
            String(value || "")
              .toLowerCase()
              .replace(/\s+/g, " ")
              .trim(),
          )
          .join("|"),
      )
      .join("||");
  const baselineChipSignature = serializeChips(baselineChips);
  if (!candidateValue?.ok || candidateOrder.length === 0) {
    await logDomFailure(runtime, logger, "file-input-missing");
    throw new Error("Unable to locate ChatGPT file attachment input.");
  }

  const hasChipDelta = (signals: { chipCount?: number; chipSignature?: string }): boolean => {
    const chipCount = typeof signals.chipCount === "number" ? signals.chipCount : 0;
    const chipSignature = typeof signals.chipSignature === "string" ? signals.chipSignature : "";
    if (chipCount > baselineChipCount) return true;
    if (baselineChipSignature && chipSignature && chipSignature !== baselineChipSignature)
      return true;
    return false;
  };
  const hasInputDelta = (signals: { inputCount?: number }): boolean =>
    (typeof signals.inputCount === "number" ? signals.inputCount : 0) > baselineInputCount;
  const hasUploadDelta = (signals: { uploading?: boolean }): boolean =>
    Boolean(signals.uploading && !baselineUploading);
  const waitForAttachmentUiSignal = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    let sawInputSignal = false;
    let latest: {
      signals: {
        ui: boolean;
        input: boolean;
        inputCount: number;
        chipCount: number;
        chipSignature: string;
        uploading: boolean;
        fileCount: number;
      };
      chipDelta: boolean;
      inputDelta: boolean;
      uploadDelta: boolean;
      expectedSatisfied: boolean;
    } | null = null;
    while (Date.now() < deadline) {
      const signals = await readAttachmentSignals(expectedName);
      const chipDelta = hasChipDelta(signals);
      const inputDelta = hasInputDelta(signals) || signals.input;
      const uploadDelta = hasUploadDelta(signals);
      const expectedSatisfied = isExpectedSatisfied(signals);
      if (inputDelta) {
        sawInputSignal = true;
      }
      latest = {
        signals,
        chipDelta,
        inputDelta: sawInputSignal,
        uploadDelta,
        expectedSatisfied,
      };
      if (signals.ui || chipDelta || uploadDelta || expectedSatisfied) {
        return latest;
      }
      await delay(250);
    }
    return latest;
  };

  const inputSnapshotFor = (idx: number) => `(() => {
    const input = document.querySelector('input[type="file"][data-oracle-upload-idx="${idx}"]');
    if (!(input instanceof HTMLInputElement)) {
      return { names: [], value: '', count: 0 };
    }
    return {
      names: Array.from(input.files || []).map((file) => file?.name ?? '').filter(Boolean),
      value: input.value || '',
      count: Array.from(input.files || []).length,
    };
  })()`;

  const parseInputSnapshot = (value: unknown) => {
    const snapshot = value as { names?: string[]; value?: string; count?: number } | undefined;
    const names = Array.isArray(snapshot?.names) ? (snapshot?.names ?? []) : [];
    const valueText = typeof snapshot?.value === "string" ? snapshot.value : "";
    const count = typeof snapshot?.count === "number" ? snapshot.count : names.length;
    return {
      names,
      value: valueText,
      count: Number.isFinite(count) ? count : names.length,
    };
  };

  const readInputSnapshot = async (idx: number) => {
    const snapshot = await runtime
      .evaluate({ expression: inputSnapshotFor(idx), returnByValue: true })
      .then((res) => parseInputSnapshot(res?.result?.value))
      .catch(() => parseInputSnapshot(undefined));
    return snapshot;
  };

  const snapshotMatchesExpected = (snapshot: { names: string[]; value: string }): boolean => {
    const nameMatch = snapshot.names.some((name) => matchesExpectedName(name));
    return nameMatch || Boolean(snapshot.value && matchesExpectedName(snapshot.value));
  };

  const inputSignalsFor = (
    baseline: { names: string[]; value: string; count: number },
    current: { names: string[]; value: string; count: number },
  ) => {
    const baselineCount = baseline.count ?? baseline.names.length;
    const currentCount = current.count ?? current.names.length;
    const countDelta = currentCount > baselineCount;
    const valueDelta = Boolean(current.value) && current.value !== baseline.value;
    const baselineEmpty = baselineCount === 0 && !baseline.value;
    const nameMatch =
      current.names.some((name) => matchesExpectedName(name)) ||
      (current.value && matchesExpectedName(current.value));
    const touched = nameMatch || countDelta || (baselineEmpty && valueDelta);
    return {
      touched,
      nameMatch,
      countDelta,
      valueDelta,
    };
  };

  const composerSnapshotFor = (idx: number) => `(() => {
    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const composerAttachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = composerAttachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) {
              return current;
            }
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const root = locateComposerRoot();
    const scope = (() => {
      if (!root) return document.body;
      const parent = root.parentElement;
      const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
      return parentHasSend ? parent : root;
    })();
    const chipContainer = scope ?? document;
    const chipSelector = '[data-testid*="attachment"],[data-testid*="chip"],[data-testid*="upload"],[aria-label*="Remove"],[aria-label*="remove"]';
    const chips = Array.from(chipContainer.querySelectorAll(chipSelector))
      .slice(0, 20)
      .map((node) => ({
        text: (node.textContent || '').trim(),
        aria: node.getAttribute?.('aria-label') ?? '',
        title: node.getAttribute?.('title') ?? '',
        testid: node.getAttribute?.('data-testid') ?? '',
      }));
    const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
    const uploading = uploadingSelectors.some((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((node) => {
        const ariaBusy = node.getAttribute?.('aria-busy');
        const dataState = node.getAttribute?.('data-state');
        if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
          return true;
        }
        const text = node.textContent?.toLowerCase?.() ?? '';
        return /\\buploading\\b/.test(text) || /\\bprocessing\\b/.test(text);
      });
    });
    const input = document.querySelector('input[type="file"][data-oracle-upload-idx="${idx}"]');
    const inputNames =
      input instanceof HTMLInputElement
        ? Array.from(input.files || []).map((f) => f?.name ?? '').filter(Boolean)
        : [];
    const composerText = (chipContainer.innerText || '').toLowerCase();
    return {
      chipCount: chipContainer.querySelectorAll(chipSelector).length,
      chips,
      inputNames,
      composerText,
      uploading,
    };
  })()`;

  let confirmedAttachment = false;
  let uploadEvidenceConfirmed = false;
  let exactInputNameConfirmed = false;
  let lastInputNames: string[] = [];
  let lastInputValue = "";
  type ComposerSnapshot = {
    chipCount: number;
    chips: Array<Record<string, string>>;
    inputNames: string[];
    composerText: string;
    uploading: boolean;
  };
  let finalSnapshot: ComposerSnapshot | null = null;
  const readComposerSnapshot = async (idx: number): Promise<ComposerSnapshot | undefined> => {
    const snapshot = await runtime
      .evaluate({ expression: composerSnapshotFor(idx), returnByValue: true })
      .then(
        (res) =>
          res?.result?.value as
            | {
                chipCount?: number;
                chips?: Array<Record<string, string>>;
                inputNames?: string[];
                composerText?: string;
                uploading?: boolean;
              }
            | undefined,
      )
      .catch(() => undefined);
    if (!snapshot) return undefined;
    return {
      chipCount: Number(snapshot.chipCount ?? 0),
      chips: Array.isArray(snapshot.chips) ? snapshot.chips : [],
      inputNames: Array.isArray(snapshot.inputNames) ? snapshot.inputNames : [],
      composerText: typeof snapshot.composerText === "string" ? snapshot.composerText : "",
      uploading: Boolean(snapshot.uploading),
    };
  };
  const resolveInputNameCandidates = () => {
    const snapshot = finalSnapshot as { inputNames?: string[] } | null;
    const snapshotNames = snapshot?.inputNames;
    if (Array.isArray(snapshotNames) && snapshotNames.length > 0) {
      return snapshotNames;
    }
    return lastInputNames;
  };
  if (!inputConfirmed) {
    for (let orderIndex = 0; orderIndex < candidateOrder.length; orderIndex += 1) {
      const idx = candidateOrder[orderIndex];
      const queuedSignals = await readAttachmentSignals(expectedName);
      if (
        queuedSignals.ui ||
        isExpectedSatisfied(queuedSignals) ||
        hasChipDelta(queuedSignals) ||
        hasUploadDelta(queuedSignals)
      ) {
        confirmedAttachment = true;
        break;
      }
      if (queuedSignals.input || hasInputDelta(queuedSignals)) {
        inputConfirmed = true;
        break;
      }
      const resultNode = await dom.querySelector({
        nodeId: documentNode.root.nodeId,
        selector: `input[type="file"][data-oracle-upload-idx="${idx}"]`,
      });
      if (!resultNode?.nodeId) {
        continue;
      }
      const baselineInputSnapshot = await readInputSnapshot(idx);

      const gatherSignals = async (waitMs = attachmentUiSignalWaitMs) => {
        const signalResult = await waitForAttachmentUiSignal(waitMs);
        const postInputSnapshot = await readInputSnapshot(idx);
        const postInputSignals = inputSignalsFor(baselineInputSnapshot, postInputSnapshot);
        const snapshot = await readComposerSnapshot(idx);
        if (snapshot) {
          finalSnapshot = snapshot;
        }
        lastInputNames = postInputSnapshot.names;
        lastInputValue = postInputSnapshot.value;
        return { signalResult, postInputSignals };
      };

      const evaluateSignals = async (
        signalResult: Awaited<ReturnType<typeof waitForAttachmentUiSignal>>,
        postInputSignals: ReturnType<typeof inputSignalsFor>,
        immediateInputMatch: boolean,
      ) => {
        const expectedSatisfied =
          Boolean(signalResult?.expectedSatisfied) ||
          (signalResult?.signals ? isExpectedSatisfied(signalResult.signals) : false);
        const inputNameCandidates = resolveInputNameCandidates();
        const inputHasFile =
          inputNameCandidates.some((name) => matchesExpectedName(name)) ||
          (lastInputValue && matchesExpectedName(lastInputValue));
        if (inputHasFile) {
          exactInputNameConfirmed = true;
        }
        const inputEvidence =
          immediateInputMatch ||
          postInputSignals.touched ||
          Boolean(signalResult?.signals?.input) ||
          Boolean(signalResult?.inputDelta) ||
          inputHasFile;
        const uiDirect = Boolean(signalResult?.signals?.ui) || expectedSatisfied;
        const uiDelta = Boolean(signalResult?.chipDelta) || Boolean(signalResult?.uploadDelta);
        if (uiDirect || (uiDelta && inputEvidence)) {
          return { status: "ui" as const };
        }
        const postSignals = await readAttachmentSignals(expectedName);
        if (
          postSignals.ui ||
          isExpectedSatisfied(postSignals) ||
          ((hasChipDelta(postSignals) || hasUploadDelta(postSignals)) && inputEvidence)
        ) {
          return { status: "ui" as const };
        }
        const inputSignal =
          immediateInputMatch ||
          postInputSignals.touched ||
          Boolean(signalResult?.signals?.input) ||
          Boolean(signalResult?.inputDelta) ||
          inputHasFile ||
          postSignals.input ||
          hasInputDelta(postSignals);
        if (inputSignal) {
          return { status: "input" as const };
        }
        return { status: "none" as const };
      };

      const runInputAttempt = async (mode: "set" | "transfer") => {
        let immediateInputSnapshot = await readInputSnapshot(idx);
        let hasExpectedFile = snapshotMatchesExpected(immediateInputSnapshot);
        let attemptIssued = false;
        let evidenceId: string | undefined;
        if (!hasExpectedFile) {
          await assertNavigation();
          evidenceId = await beginAttachmentEvidence(runtime, expectedName);
          if (mode === "set") {
            await withGuardedFileInput(
              runtime,
              `input[type="file"][data-oracle-upload-idx="${idx}"]`,
              navigationUrl,
              () => dom.setFileInputFiles({ nodeId: resultNode.nodeId, files: [attachment.path] }),
            );
            attemptIssued = true;
          } else {
            const selector = `input[type="file"][data-oracle-upload-idx="${idx}"]`;
            try {
              await transferAttachmentViaDataTransfer(runtime, attachment, selector, navigationUrl);
              attemptIssued = true;
            } catch (error) {
              if (error instanceof BrowserAutomationError) throw error;
              logger(
                `Attachment data transfer failed: ${(error as Error)?.message ?? String(error)}`,
              );
            }
          }
          immediateInputSnapshot = await readInputSnapshot(idx);
          hasExpectedFile = snapshotMatchesExpected(immediateInputSnapshot);
        }
        const immediateSignals = inputSignalsFor(baselineInputSnapshot, immediateInputSnapshot);
        if (hasExpectedFile || immediateSignals.nameMatch) {
          exactInputNameConfirmed = true;
        }
        lastInputNames = immediateInputSnapshot.names;
        lastInputValue = immediateInputSnapshot.value;
        const immediateInputMatch = immediateSignals.touched || hasExpectedFile;
        if (immediateInputMatch) {
          inputConfirmed = true;
        }

        const signalState = await gatherSignals();
        if (attemptIssued && evidenceId) {
          uploadEvidenceConfirmed = await confirmAttachmentEvidence(runtime, evidenceId);
        }
        const evaluation = uploadEvidenceConfirmed
          ? { status: "ui" as const }
          : await evaluateSignals(
              signalState.signalResult,
              signalState.postInputSignals,
              immediateInputMatch,
            );
        return { evaluation, signalState, immediateInputMatch };
      };

      const dispatchInputEvents = async () => {
        await dispatchGuardedFileInputEvents(
          runtime,
          `input[type="file"][data-oracle-upload-idx="${idx}"]`,
          navigationUrl,
        );
      };

      let result = await runInputAttempt("set");
      if (result.evaluation.status === "ui") {
        confirmedAttachment = true;
        break;
      }
      if (result.evaluation.status === "input") {
        await dispatchInputEvents();
        await delay(150);
        const forcedState = await gatherSignals(1_500);
        const forcedEvaluation = await evaluateSignals(
          forcedState.signalResult,
          forcedState.postInputSignals,
          result.immediateInputMatch,
        );
        if (forcedEvaluation.status === "ui") {
          confirmedAttachment = true;
          break;
        }
        if (forcedEvaluation.status === "input") {
          logger("Attachment input set; proceeding without UI confirmation.");
          inputConfirmed = true;
          break;
        }
        logger("Attachment input set; retrying with data transfer to trigger ChatGPT upload.");
        await assertNavigation();
        await clearGuardedFileInput(
          runtime,
          `input[type="file"][data-oracle-upload-idx="${idx}"]`,
          navigationUrl,
        );
        await delay(150);
        result = await runInputAttempt("transfer");
        if (result.evaluation.status === "ui") {
          confirmedAttachment = true;
          break;
        }
        if (result.evaluation.status === "input") {
          logger("Attachment input set; proceeding without UI confirmation.");
          inputConfirmed = true;
          break;
        }
      }

      const lateSignals = await readAttachmentSignals(expectedName);
      if (
        lateSignals.ui ||
        isExpectedSatisfied(lateSignals) ||
        hasChipDelta(lateSignals) ||
        hasUploadDelta(lateSignals)
      ) {
        confirmedAttachment = true;
        break;
      }
      if (lateSignals.input || hasInputDelta(lateSignals)) {
        logger("Attachment input set; proceeding without UI confirmation.");
        inputConfirmed = true;
        break;
      }

      logger("Attachment not acknowledged after file input set; retrying with data transfer.");
      result = await runInputAttempt("transfer");
      if (result.evaluation.status === "ui") {
        confirmedAttachment = true;
        break;
      }
      if (result.evaluation.status === "input") {
        logger("Attachment input set; proceeding without UI confirmation.");
        inputConfirmed = true;
        break;
      }
      if (orderIndex < candidateOrder.length - 1) {
        await assertNavigation();
        await clearGuardedFileInput(
          runtime,
          `input[type="file"][data-oracle-upload-idx="${idx}"]`,
          navigationUrl,
        );
        await delay(150);
      }
    }
  }
  if (uploadEvidenceConfirmed) {
    logger("Attachment queued (per-file composer evidence confirmed)");
    return true;
  }
  if (confirmedAttachment) {
    const inputNameCandidates = resolveInputNameCandidates();
    const inputHasFile =
      exactInputNameConfirmed ||
      inputNameCandidates.some((name) => matchesExpectedName(name)) ||
      (lastInputValue && matchesExpectedName(lastInputValue));
    // Image previews may expose a new composer-local chip without rendering the filename.
    // Exact current-input evidence plus the UI delta above is already two-source confirmation;
    // requiring the literal filename again would reject a successfully queued image.
    if (!inputHasFile) {
      await waitForAttachmentVisible(runtime, expectedName, attachmentUiTimeoutMs, logger);
    }
    logger(
      inputHasFile
        ? "Attachment queued (UI anchored, file input confirmed)"
        : "Attachment queued (UI anchored)",
    );
    return true;
  }

  const inputNameCandidates = resolveInputNameCandidates();
  const inputHasFile =
    exactInputNameConfirmed ||
    inputNameCandidates.some((name) => matchesExpectedName(name)) ||
    (lastInputValue && matchesExpectedName(lastInputValue));
  if (await waitForAttachmentAnchored(runtime, expectedName, attachmentUiTimeoutMs)) {
    if (!inputHasFile) {
      await waitForAttachmentVisible(runtime, expectedName, attachmentUiTimeoutMs, logger);
    }
    logger(
      inputHasFile
        ? "Attachment queued (UI anchored, file input confirmed)"
        : "Attachment queued (UI anchored)",
    );
    return true;
  }

  if (inputConfirmed || inputHasFile) {
    logger(
      "Attachment input accepted the file but UI did not acknowledge it; continuing with input confirmation only.",
    );
    return true;
  }

  await logDomFailure(runtime, logger, "file-upload-missing");
  throw new Error("Attachment did not register with the ChatGPT composer in time.");
}

export async function clearComposerAttachments(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  logger?: BrowserLogger,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const expression = `(() => {
    ${buildAttachmentEvidenceExpression([], "clear")};
    const scope = ${buildActiveComposerRootExpression()};
    const removeSelectors = [
      '[aria-label="Remove file"]',
      'button[aria-label="Remove file"]',
      '[aria-label*="Remove file"]',
      '[aria-label*="remove file"]',
      '[data-testid*="remove-attachment"]',
      '[data-testid*="attachment-remove"]',
      'button[aria-label$=" を削除"]',
    ];
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    // Current Japanese cards have no test ID. Accept their removal button only
    // with the same card scoping the receipt scanner uses, so unrelated
    // "... を削除" controls (history, drafts) are never clicked.
    const isRemoveControl = (el) => {
      if (!el.matches('button[aria-label$=" を削除"]')) return true;
      const label = el.getAttribute('aria-label') ?? '';
      return (
        /^.+ を削除$/.test(label) &&
        Boolean(el.closest('[class~="group/composer-attachment"]') && el.closest('[data-composer-attachments]'))
      );
    };
    const removeButtons = scope
      ? Array.from(scope.querySelectorAll(removeSelectors.join(','))).filter(visible).filter(isRemoveControl)
      : [];
    for (const button of removeButtons.slice(0, 20)) {
      try {
        if (button instanceof HTMLButtonElement) {
          // Ensure remove buttons never submit the composer form.
          button.type = 'button';
        }
        button.click();
      } catch {}
    }
    const chipCount = removeButtons.length;
    const inputs = scope ? Array.from(scope.querySelectorAll('input[type="file"]')) : [];
    let inputCount = 0;
    for (const input of inputs) {
      if (!(input instanceof HTMLInputElement)) continue;
      inputCount += Array.from(input.files || []).length;
      try { input.value = ''; } catch {}
    }
    const hadAttachments = chipCount > 0 || inputCount > 0 || removeButtons.length > 0;
    return { removeClicks: removeButtons.length, chipCount, inputCount, hadAttachments };
  })()`;

  let sawAttachments = false;
  let lastState: { chipCount?: number; inputCount?: number } | null = null;
  while (Date.now() < deadline) {
    const response = await Runtime.evaluate({ expression, returnByValue: true });
    const value = response.result?.value as
      | { removeClicks?: number; chipCount?: number; inputCount?: number; hadAttachments?: boolean }
      | undefined;
    if (value?.hadAttachments) {
      sawAttachments = true;
    }
    const chipCount = typeof value?.chipCount === "number" ? value.chipCount : 0;
    const inputCount = typeof value?.inputCount === "number" ? value.inputCount : 0;
    lastState = { chipCount, inputCount };
    if (chipCount === 0 && inputCount === 0) {
      return;
    }
    await delay(250);
  }
  if (sawAttachments) {
    logger?.(
      `Attachment cleanup timed out; still saw ${lastState?.chipCount ?? 0} chips and ${lastState?.inputCount ?? 0} inputs.`,
    );
    throw new Error(
      "Existing attachments still present in composer; aborting to avoid duplicate uploads.",
    );
  }
}

export async function waitForAttachmentCompletion(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  expectedNames: string[] = [],
  logger?: BrowserLogger,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const expectedNormalized = expectedNames.map((name) => name.toLowerCase());
  const expectedInputBasenames = expectedNormalized
    .map((name) => name.split("/").pop()?.split("\\").pop() ?? name)
    .map((name) => name.toLowerCase().replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const expectedInputSignature = expectedInputBasenames.slice().sort().join("\0");
  let inputMatchSince: number | null = null;
  let inputOnlyReadySince: number | null = null;
  let inputOnlySignature = "";
  let sawInputMatch = false;
  let attachmentMatchSince: number | null = null;
  let lastVerboseLog = 0;
  const expression = `(() => {
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const attachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) {
              return current;
            }
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const composerRoot = locateComposerRoot();
    const composerScope = (() => {
      if (!composerRoot) return document;
      const parent = composerRoot.parentElement;
      const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
      return parentHasSend ? parent : composerRoot;
    })();
    let button = null;
    for (const selector of sendSelectors) {
      button = document.querySelector(selector);
      if (button) break;
    }
    const disabled = button
      ? button.hasAttribute('disabled') ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true' ||
        window.getComputedStyle(button).pointerEvents === 'none'
      : null;
    const uploading = ${buildAttachmentProgressExpression("composerRoot")};
    const attachmentChipSelectors = [
      '[data-testid*="chip"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[data-testid*="file"]',
      '[aria-label*="Remove"]',
      'button[aria-label*="Remove"]',
    ];
    const attachedNames = [];
    for (const selector of attachmentChipSelectors) {
      for (const node of Array.from(composerScope.querySelectorAll(selector))) {
        if (!node) continue;
        const text = node.textContent ?? '';
        const aria = node.getAttribute?.('aria-label') ?? '';
        const title = node.getAttribute?.('title') ?? '';
        const parentText = node.parentElement?.parentElement?.innerText ?? '';
        for (const value of [text, aria, title, parentText]) {
          const normalized = value?.toLowerCase?.();
          if (normalized) attachedNames.push(normalized);
        }
      }
    }
    const cardTexts = Array.from(composerScope.querySelectorAll('[aria-label*="Remove"]')).map((btn) =>
      btn?.parentElement?.parentElement?.innerText?.toLowerCase?.() ?? '',
    );
    attachedNames.push(...cardTexts.filter(Boolean));

    const inputNames = [];
    const inputScope = composerScope ? Array.from(composerScope.querySelectorAll('input[type="file"]')) : [];
    const inputNodes = [];
    const inputSeen = new Set();
    for (const el of [...inputScope, ...Array.from(document.querySelectorAll('input[type="file"]'))]) {
      if (!inputSeen.has(el)) {
        inputSeen.add(el);
        inputNodes.push(el);
      }
    }
    for (const input of inputNodes) {
      if (!(input instanceof HTMLInputElement) || !input.files?.length) continue;
      for (const file of Array.from(input.files)) {
        if (file?.name) inputNames.push(file.name.toLowerCase());
      }
    }
    const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
    const fileCountSelectors = [
      'button',
      '[role="button"]',
      '[data-testid*="file"]',
      '[data-testid*="upload"]',
      '[data-testid*="attachment"]',
      '[data-testid*="chip"]',
      '[aria-label*="file"]',
      '[title*="file"]',
      '[aria-label*="attachment"]',
      '[title*="attachment"]',
    ].join(',');
    const collectFileCount = (nodes) => {
      let count = 0;
      for (const node of nodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches('textarea,input,[contenteditable="true"]')) continue;
        const dataTestId = node.getAttribute?.('data-testid') ?? '';
        const aria = node.getAttribute?.('aria-label') ?? '';
        const title = node.getAttribute?.('title') ?? '';
        const tooltip =
          node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
        const text = node.textContent ?? '';
        const parent = node.parentElement;
        const parentText = parent?.textContent ?? '';
        const parentAria = parent?.getAttribute?.('aria-label') ?? '';
        const parentTitle = parent?.getAttribute?.('title') ?? '';
        const parentTooltip =
          parent?.getAttribute?.('data-tooltip') ?? parent?.getAttribute?.('data-tooltip-content') ?? '';
        const parentTestId = parent?.getAttribute?.('data-testid') ?? '';
        const candidates = [
          text,
          aria,
          title,
          tooltip,
          dataTestId,
          parentText,
          parentAria,
          parentTitle,
          parentTooltip,
          parentTestId,
        ];
        let hasFileHint = false;
        for (const raw of candidates) {
          if (!raw) continue;
          const lowered = String(raw).toLowerCase();
          if (lowered.includes('file') || lowered.includes('attachment')) {
            hasFileHint = true;
            break;
          }
        }
        if (!hasFileHint) continue;
        for (const raw of candidates) {
          if (!raw) continue;
          const match = String(raw).toLowerCase().match(countRegex);
          if (match) {
            const parsed = Number(match[1]);
            if (Number.isFinite(parsed)) {
              count = Math.max(count, parsed);
            }
          }
        }
      }
      return count;
    };
    const fileCountScope =
      composerScope && composerScope !== document && composerScope !== document.body
        ? composerScope
        : null;
    const localFileCountNodes = fileCountScope
      ? Array.from(fileCountScope.querySelectorAll(fileCountSelectors))
      : [];
    const fileCount = collectFileCount(localFileCountNodes);
    const confirmed = ${buildAttachmentEvidenceExpression(expectedNormalized)};
    const filesAttached = attachedNames.length > 0;
    return {
      state: button ? (disabled ? 'disabled' : 'ready') : 'missing',
      uploading,
      filesAttached,
      attachedNames,
      inputNames,
      fileCount,
      confirmedNames: ${JSON.stringify(expectedNormalized)}.filter((_, index) => confirmed[index]),
    };
  })()`;
  while (Date.now() < deadline) {
    const response = await Runtime.evaluate({ expression, returnByValue: true });
    const { result } = response;
    const value = result?.value as
      | {
          state?: string;
          uploading?: boolean;
          filesAttached?: boolean;
          attachedNames?: string[];
          inputNames?: string[];
          fileCount?: number;
          confirmedNames?: string[];
        }
      | undefined;
    if (!value && logger?.verbose) {
      const exception = (
        response as { exceptionDetails?: { text?: string; exception?: { description?: string } } }
      )?.exceptionDetails;
      if (exception) {
        const details = [exception.text, exception.exception?.description]
          .filter((part) => Boolean(part))
          .join(" - ");
        logger(`Attachment wait eval failed: ${details || "unknown error"}`);
      }
    }
    if (value) {
      if (logger?.verbose) {
        const now = Date.now();
        if (now - lastVerboseLog > 3000) {
          lastVerboseLog = now;
          logger(
            `Attachment wait state: ${JSON.stringify({
              state: value.state,
              uploading: value.uploading,
              filesAttached: value.filesAttached,
              attachedNames: (value.attachedNames ?? []).slice(0, 3),
              inputNames: (value.inputNames ?? []).slice(0, 3),
              fileCount: value.fileCount ?? 0,
            })}`,
          );
        }
      }
      if (value.uploading) {
        attachmentMatchSince = null;
        inputMatchSince = null;
        inputOnlyReadySince = null;
        inputOnlySignature = "";
        await delay(250);
        continue;
      }
      const attachedNames = (value.attachedNames ?? [])
        .map((name) => name.toLowerCase().replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const inputNames = (value.inputNames ?? [])
        .map((name) => name.toLowerCase().replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const fileCount = typeof value.fileCount === "number" ? value.fileCount : 0;
      const matchesExpected = (expected: string): boolean => {
        if (value.confirmedNames?.includes(expected)) return true;
        const baseName = expected.split("/").pop()?.split("\\").pop() ?? expected;
        const normalizedExpected = baseName.toLowerCase().replace(/\s+/g, " ").trim();
        const expectedNoExt = normalizedExpected.replace(/\.[a-z0-9]{1,10}$/i, "");
        const namePattern = buildAttachmentNamePattern(normalizedExpected, true);
        return attachedNames.some((raw) => {
          if (namePattern?.test(raw)) return true;
          if (raw.includes("…") || raw.includes("...")) {
            const marker = raw.includes("…") ? "…" : "...";
            const [prefixRaw, suffixRaw] = raw.split(marker);
            const prefix = prefixRaw.trim();
            const suffix = suffixRaw.trim();
            const target = expectedNoExt.length >= 6 ? expectedNoExt : normalizedExpected;
            const matchesPrefix = !prefix || target.includes(prefix);
            const matchesSuffix = !suffix || target.includes(suffix);
            return matchesPrefix && matchesSuffix;
          }
          return false;
        });
      };
      const missing = expectedNormalized.filter((expected) => !matchesExpected(expected));
      if (missing.length === 0) {
        const stableThresholdMs = 1500;
        if (attachmentMatchSince === null) {
          attachmentMatchSince = Date.now();
        }
        const stable = Date.now() - attachmentMatchSince > stableThresholdMs;
        if (stable && value.state === "ready") {
          return;
        }
        // Don't treat disabled button as complete - wait for it to become 'ready'.
        // The spinner detection is unreliable, so a disabled button likely means upload is in progress.
        if (value.state === "missing" && value.filesAttached) {
          return;
        }
        // If files are attached but button isn't ready yet, give it more time but don't fail immediately.
        if (value.filesAttached) {
          await delay(500);
          continue;
        }
      } else {
        attachmentMatchSince = null;
      }

      const inputOnlySignatureNow = inputNames.slice().sort().join("\0");
      const inputOnlyNamesSatisfied =
        expectedInputBasenames.length > 0 && inputOnlySignatureNow === expectedInputSignature;
      const inputOnlyReady =
        inputOnlyNamesSatisfied &&
        value.state === "ready" &&
        value.uploading === false &&
        !value.filesAttached &&
        fileCount === 0;
      if (inputOnlyReady) {
        if (inputOnlyReadySince === null || inputOnlySignature !== inputOnlySignatureNow) {
          inputOnlyReadySince = Date.now();
          inputOnlySignature = inputOnlySignatureNow;
        }
        if (Date.now() - inputOnlyReadySince > 1500) {
          return;
        }
      } else {
        inputOnlyReadySince = null;
        inputOnlySignature = "";
      }

      // Fallback: if the file input has the expected names, allow progress once that condition is stable.
      // Some ChatGPT surfaces only render the filename after sending the message.
      // Don't include 'disabled' - a disabled button likely means upload is still in progress.
      const inputStateOk = value.state === "ready" || value.state === "missing";
      const inputSeenNow = inputOnlyNamesSatisfied;
      const inputEvidenceOk = inputSeenNow;
      const stableThresholdMs = 1500;
      if (inputSeenNow && inputStateOk && inputEvidenceOk) {
        if (inputMatchSince === null) {
          inputMatchSince = Date.now();
        }
        sawInputMatch = true;
      }
      if (
        inputMatchSince !== null &&
        inputStateOk &&
        inputEvidenceOk &&
        Date.now() - inputMatchSince > stableThresholdMs
      ) {
        return;
      }
      if (!inputSeenNow && !sawInputMatch) {
        inputMatchSince = null;
      }
    }
    await delay(250);
  }
  logger?.("Attachment upload timed out while waiting for ChatGPT composer to become ready.");
  await logDomFailure(Runtime, logger ?? (() => {}), "file-upload-timeout");
  throw new Error("Attachments did not finish uploading before timeout.");
}

export async function waitForUserTurnAttachments(
  Runtime: ChromeClient["Runtime"],
  expectedNames: string[],
  timeoutMs: number,
  logger?: BrowserLogger,
  options?: {
    minTurnIndex?: number;
    expectedPrompt?: string;
    expectedConversationId?: string;
  },
): Promise<boolean> {
  if (!expectedNames || expectedNames.length === 0) {
    return true;
  }

  const expectedNormalized = expectedNames.map((name) => name.toLowerCase());
  const minTurnIndex =
    typeof options?.minTurnIndex === "number" && Number.isFinite(options.minTurnIndex)
      ? Math.max(0, Math.floor(options.minTurnIndex))
      : null;
  const expectedPrompt = options?.expectedPrompt ?? "";
  const expectedConversationId =
    typeof options?.expectedConversationId === "string" &&
    options.expectedConversationId.trim().length > 0
      ? options.expectedConversationId.trim()
      : null;
  const expression = buildUserTurnAttachmentExpression({
    minTurnIndex,
    expectedPrompt,
    expectedConversationId,
  });

  const deadline = Date.now() + timeoutMs;
  let sawAttachmentUi = false;
  let sawMatchingPrompt = false;
  while (Date.now() < deadline) {
    const { result } = await Runtime.evaluate({ expression, returnByValue: true });
    const value = result?.value as
      | {
          ok?: boolean;
          text?: string;
          attrs?: string[];
          fileCount?: number;
          hasAttachmentUi?: boolean;
          attachmentUiCount?: number;
          promptMatches?: boolean;
          turnIndex?: number;
          conversationMismatch?: boolean;
        }
      | undefined;
    if (!value?.ok) {
      if (value?.conversationMismatch && logger?.verbose) {
        logger("User-turn attachment verification ignored mismatched conversation.");
      }
      await delay(200);
      continue;
    }
    if (value.hasAttachmentUi) {
      sawAttachmentUi = true;
    }
    const haystack = [value.text ?? "", ...(value.attrs ?? [])].join("\n");
    const fileCount = typeof value.fileCount === "number" ? value.fileCount : 0;
    const attachmentUiCount =
      typeof value.attachmentUiCount === "number" ? value.attachmentUiCount : 0;
    const promptMatches = !expectedPrompt || value.promptMatches === true;
    if (promptMatches && value.hasAttachmentUi) sawMatchingPrompt = true;
    const fileCountSatisfied =
      fileCount >= expectedNormalized.length && expectedNormalized.length > 0;
    const attachmentUiSatisfied =
      attachmentUiCount >= expectedNormalized.length && expectedNormalized.length > 0;
    const missing = expectedNormalized.filter((expected) => {
      return !buildAttachmentNamePattern(expected, true)?.test(haystack);
    });
    if (promptMatches && (missing.length === 0 || fileCountSatisfied || attachmentUiSatisfied)) {
      return true;
    }
    await delay(250);
  }

  if (!sawAttachmentUi) {
    logger?.("Sent user message did not expose attachment UI; skipping attachment verification.");
    return false;
  }

  if (expectedPrompt && !sawMatchingPrompt) {
    throw new Error("Could not match the sent prompt to the user message with attachments.");
  }
  logger?.("Sent user message did not show expected attachment names in time.");
  await logDomFailure(Runtime, logger ?? (() => {}), "attachment-missing-user-turn");
  throw new Error("Attachment was not present on the sent user message.");
}

function promptTokenText(token: Token): string {
  if (token.type === "image") return "";
  if (
    token.type === "checkbox" ||
    token.type === "hr" ||
    token.type === "br" ||
    token.type === "def"
  )
    return " ";
  if (token.type === "table") {
    const cells: Tokens.TableCell[] = [token.header, ...token.rows].flat();
    return cells.map((cell) => cell.tokens.map(promptTokenText).join("")).join(" ");
  }
  if (token.type === "list") return token.items.map(promptTokenText).join(" ");
  if ("tokens" in token && token.tokens) {
    const block = token.type === "blockquote" || token.type === "list_item";
    return token.tokens.map(promptTokenText).join(block ? " " : "");
  }
  if (token.type === "text") {
    return token.text.replace(
      /&([a-zA-Z][a-zA-Z0-9]+);/g,
      (source: string, name: string) => decodeNamedCharacterReference(name) || source,
    );
  }
  return "text" in token ? token.text : token.raw;
}

const USER_TURN_PREFIX_LENGTH = 80;

function userTurnPromptPrefixes(prompt: string): string[] {
  const prefix = (text: string) =>
    text.toLowerCase().replace(/\s+/g, " ").trim().slice(0, USER_TURN_PREFIX_LENGTH);
  const raw = prefix(prompt);
  if (!raw) return [];
  // Reference links can be defined anywhere in the submitted prompt.
  try {
    const rendered = prefix(Lexer.lex(prompt).map(promptTokenText).join(" "));
    return rendered && rendered !== raw ? [raw, rendered] : [raw];
  } catch {
    // A parser failure after Send must still require the literal prompt.
    return [raw];
  }
}

function buildUserTurnAttachmentExpression(options: {
  minTurnIndex: number | null;
  expectedPrompt: string;
  expectedConversationId: string | null;
}): string {
  const minTurnLiteral = options.minTurnIndex === null ? "null" : String(options.minTurnIndex);
  const expectedPromptLiteral = JSON.stringify(userTurnPromptPrefixes(options.expectedPrompt));
  const expectedConversationLiteral = options.expectedConversationId
    ? JSON.stringify(options.expectedConversationId)
    : "null";
  return `(() => {
    const MIN_TURN_INDEX = ${minTurnLiteral};
    const EXPECTED_PROMPT_PREFIXES = ${expectedPromptLiteral};
    const EXPECTED_CONVERSATION_ID = ${expectedConversationLiteral};
    const currentHref = typeof location === 'object' && location.href ? location.href : '';
    const currentConversationId = currentHref.match(/\\/c\\/([a-zA-Z0-9-]+)/)?.[1] ?? null;
    if (
      EXPECTED_CONVERSATION_ID &&
      currentConversationId &&
      currentConversationId !== EXPECTED_CONVERSATION_ID
    ) {
      return { ok: false, conversationMismatch: true };
    }
    const turns = ${buildConversationTurnListExpression()};
    const userSelector = ':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"])';
    const userTurns = turns.map((node, index) => ({ node, index })).filter(({ node }) => {
      const attr = (node.getAttribute('data-message-author-role') || (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
      if (attr === 'user') return true;
      return Boolean(node.querySelector(userSelector));
    });
    const eligibleTurns =
      MIN_TURN_INDEX === null ? userTurns : userTurns.filter(({ index }) => index >= MIN_TURN_INDEX);
    const lastUser = eligibleTurns[eligibleTurns.length - 1];
    if (!lastUser) return { ok: false };
    const normalize = value => (value || '').toLowerCase().replace(/\\s+/g, ' ').trim();
    const bubble = lastUser.node.querySelector?.('[data-user-message-bubble="true"],.user-message-bubble-color');
    const cardSelector = [
      '.border-token-border-default.border.rounded-xl:has(.truncate.font-semibold)',
      'a[download]',
      '[data-testid*="chip"]',
      '[data-testid="attachment"]',
      '[data-testid="file-attachment"]',
      '[data-testid*="attachment-tile"]',
      '[data-testid*="attachment-item"]',
    ].join(',');
    const tileSelector = cardSelector + ',[data-testid*="attachment"],[data-testid*="upload"]';
    const attachmentSelectors = [
      tileSelector,
      '[aria-label*="file" i]',
      '[aria-label*="attachment" i]',
      '[title*="file" i]',
      '[title*="attachment" i]',
    ];
    // A filename or a file count in the prompt cannot verify an upload.
    const selector = attachmentSelectors.join(',');
    const outsidePrompt = node => {
      if (bubble && node.contains(bubble)) return false;
      if (node.closest(tileSelector)) return true;
      if (bubble) return !bubble.contains(node);
      if (/^(?:download|open) (?:attachment|file)\\b/i.test(node.getAttribute?.('aria-label') ?? '')) return true;
      return !node.closest?.('a[href]:not([download]), .markdown, pre, code, blockquote');
    };
    const buttonSelector = 'button,[role="button"]';
    const labels = ['aria-label', 'title', 'data-tooltip', 'data-tooltip-content'];
    const readLabels = node => labels.map(name => normalize(node.getAttribute?.(name))).filter(Boolean);
    const readCount = node => {
      if (node.closest(cardSelector)) return undefined;
      const values = [normalize(node.innerText), ...readLabels(node)];
      for (const value of values) {
        if (/\\.\\w+\\b/.test(value)) continue;
        const count = value.match(/\\b(\\d+) (?:files?|attachments?)\\b/);
        if (count) return Number(count[1]);
      }
      return undefined;
    };
    const candidates = Array.from(lastUser.node.querySelectorAll(selector + ',' + buttonSelector + ',span,div')).filter(node => {
      if (!outsidePrompt(node)) return false;
      if (node.matches(selector)) return true;
      const countButton = node.matches(buttonSelector);
      const countLabel = bubble && !node.childElementCount && !node.closest?.(buttonSelector);
      return (countButton || countLabel) && readCount(node) !== undefined;
    });
    // A summary can live inside a tile group. Read it before grouping the controls.
    const counts = new Map(candidates.map(node => [node, readCount(node)]));
    const fileCount = candidates.reduce((max, node) => Math.max(max, counts.get(node) ?? 0), 0);
    const outermost = nodes => {
      const selected = new Set(nodes);
      return nodes.filter(node => {
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          if (selected.has(parent)) return false;
        }
        return true;
      });
    };
    const controls = outermost(candidates);
    // Count distinct tiles in a group, never the group plus its children.
    const attachmentUiCount = controls.reduce((total, control) => {
      if (counts.get(control) !== undefined) return total;
      if (control.matches(cardSelector)) return total + 1;
      const children = candidates.filter(node => node !== control && control.contains(node));
      const items = children.filter(node =>
        counts.get(node) === undefined && node.matches(tileSelector + ',' + buttonSelector));
      if (items.length) return total + outermost(items).length;
      const summary = children.some(node => counts.get(node) !== undefined);
      return summary ? total : total + 1;
    }, 0);
    const hasAttachmentUi = controls.length > 0;
    // Older layouts put the tiles beside the prompt without a separate bubble.
    const excluded = [...controls, ...lastUser.node.querySelectorAll(':is(h1,h2,h3,h4,h5,h6,[role="heading"]).sr-only')];
    const readPrompt = node => {
      if (excluded.includes(node)) return ' ';
      if (!excluded.some(child => node === lastUser.node || node.contains?.(child))) {
        return node.innerText ?? node.textContent ?? '';
      }
      return Array.from(node.childNodes ?? [], child => {
        if (child.nodeType === 8) return '';
        const display = child.nodeType === 1 ? getComputedStyle(child).display : 'inline';
        if (display === 'none') return '';
        const content = readPrompt(child);
        const inline = display.startsWith('inline') || display === 'contents';
        return inline && child.tagName !== 'BR' ? content : ' ' + content + ' ';
      }).join('');
    };
    const message = bubble ?? lastUser.node.querySelector?.(userSelector) ?? lastUser.node;
    const promptText = normalize(readPrompt(message));
    const matchesPrompt = value => EXPECTED_PROMPT_PREFIXES.includes(value.slice(0, ${USER_TURN_PREFIX_LENGTH}));
    const promptMatches = EXPECTED_PROMPT_PREFIXES.length === 0 || matchesPrompt(promptText) ||
      (!bubble && promptText.startsWith('you said: ') && matchesPrompt(promptText.slice('you said: '.length)));
    const text = controls.map(node => normalize(node.innerText)).join(' ');
    const labelSelector = labels.map(name => '[' + name + ']').join(',');
    const attrs = Array.from(lastUser.node.querySelectorAll(labelSelector))
      .filter(outsidePrompt)
      .flatMap(readLabels);
    return {
      ok: true,
      text,
      attrs,
      fileCount,
      hasAttachmentUi,
      attachmentUiCount,
      promptMatches,
      turnIndex: lastUser.index,
    };
  })()`;
}

export function buildUserTurnAttachmentExpressionForTest(options?: {
  minTurnIndex?: number | null;
  expectedPromptPrefix?: string;
  expectedConversationId?: string | null;
}): string {
  return buildUserTurnAttachmentExpression({
    minTurnIndex:
      typeof options?.minTurnIndex === "number" && Number.isFinite(options.minTurnIndex)
        ? Math.max(0, Math.floor(options.minTurnIndex))
        : null,
    expectedPrompt: options?.expectedPromptPrefix ?? "",
    expectedConversationId:
      typeof options?.expectedConversationId === "string" &&
      options.expectedConversationId.trim().length > 0
        ? options.expectedConversationId.trim()
        : null,
  });
}

export interface AttachmentVisibleOptions {
  /**
   * Count a file input that still holds the file (default true). ChatGPT's change handler empties
   * the input whenever it runs, whether it keeps the file or not, so after Oracle filled that
   * input itself the FileList shows only that the handler has not run; such callers pass false.
   */
  countFileInput?: boolean;
}

export async function waitForAttachmentVisible(
  Runtime: ChromeClient["Runtime"],
  expectedName: string,
  timeoutMs: number,
  logger?: BrowserLogger,
  evidenceId?: string,
  options: AttachmentVisibleOptions = {},
): Promise<void> {
  // Attachments can take a few seconds to render in the composer (headless/remote Chrome is slower),
  // so respect the caller-provided timeout instead of capping at 2s.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isAttachmentVisible(Runtime, expectedName, evidenceId, options)) {
      return;
    }
    await delay(200);
  }
  logger?.("Attachment not visible in composer; giving up.");
  await logDomFailure(Runtime, logger ?? (() => {}), "attachment-visible");
  throw new Error("Attachment did not appear in ChatGPT composer.");
}

/** One read of whether the composer shows `expectedName` as attached. Never waits or logs. */
export async function isAttachmentVisible(
  Runtime: ChromeClient["Runtime"],
  expectedName: string,
  evidenceId?: string,
  { countFileInput = true }: AttachmentVisibleOptions = {},
): Promise<boolean> {
  if (evidenceId) await confirmAttachmentEvidence(Runtime, evidenceId);
  const { result } = await Runtime.evaluate({
    expression: buildAttachmentVisibleExpression(expectedName, countFileInput),
    returnByValue: true,
  });
  return Boolean((result?.value as { found?: boolean } | undefined)?.found);
}

function buildAttachmentVisibleExpression(expectedName: string, countFileInput: boolean): string {
  return `(() => {
    const countFileInput = ${JSON.stringify(countFileInput)};
    if ((${buildAttachmentEvidenceExpression([expectedName])})[0]) return { found: true, source: 'upload-evidence' };
    const namePattern = new RegExp(${JSON.stringify(buildAttachmentNamePattern(expectedName, true)?.source ?? "(?!)")}, 'iu');
    const matchesExpectedFileName = (value) => {
      return namePattern.test(String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim());
    };
    const matchNode = (node) => {
      if (!node) return false;
      if (node.tagName === 'INPUT' && node.type === 'file') return false;
      const text = (node.textContent || '').toLowerCase();
      const aria = node.getAttribute?.('aria-label')?.toLowerCase?.() ?? '';
      const title = node.getAttribute?.('title')?.toLowerCase?.() ?? '';
      const testId = node.getAttribute?.('data-testid')?.toLowerCase?.() ?? '';
      const alt = node.getAttribute?.('alt')?.toLowerCase?.() ?? '';
      const candidates = [text, aria, title, testId, alt].filter(Boolean);
      return candidates.some(matchesExpectedFileName);
    };

    const inputs = countFileInput ? Array.from(document.querySelectorAll('input[type="file"]')) : [];
    for (const input of inputs) {
      if (!(input instanceof HTMLInputElement)) continue;
      const files = Array.from(input.files || []);
      if (files.some((file) => matchesExpectedFileName(file?.name))) {
        return { found: true, source: 'file-input' };
      }
    }

    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const attachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="chip"]',
      '[data-testid*="upload"]',
      '[data-testid*="file"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) return current;
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const composerRoot = locateComposerRoot() ?? document.body;

    const attachmentMatch = ['[data-testid*="attachment"]','[data-testid*="chip"]','[data-testid*="upload"]','[data-testid*="file"]','[aria-label*="Remove" i]'].some((selector) =>
      Array.from(composerRoot.querySelectorAll(selector)).some(matchNode),
    );
    if (attachmentMatch) {
      return { found: true, source: 'attachments' };
    }

    const cardTexts = Array.from(composerRoot.querySelectorAll('[aria-label*="Remove"]')).map((btn) =>
      btn?.parentElement?.parentElement?.innerText?.toLowerCase?.() ?? '',
    );
    if (cardTexts.some(matchesExpectedFileName)) {
      return { found: true, source: 'attachment-cards' };
    }

    return { found: false };
  })()`;
}

async function waitForAttachmentAnchored(
  Runtime: ChromeClient["Runtime"],
  expectedName: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const expression = `(() => {
    const normalized = ${JSON.stringify(expectedName.toLowerCase())};
    const normalizedNoExt = normalized.replace(/\\.[a-z0-9]{1,10}$/i, '');
    const namePattern = new RegExp(${JSON.stringify(buildAttachmentNamePattern(expectedName, true)?.source ?? "(?!)")}, 'iu');
    const matchesExpected = (value) => {
      const text = String(value ?? '').toLowerCase().replace(/\\s+/g, ' ').trim();
      if (!text) return false;
      if (namePattern.test(text)) return true;
      if (text.includes('…') || text.includes('...')) {
        const marker = text.includes('…') ? '…' : '...';
        const [prefixRaw, suffixRaw] = text.split(marker);
        const prefix = (prefixRaw ?? '').toLowerCase();
        const suffix = (suffixRaw ?? '').toLowerCase();
        const target = normalizedNoExt.length >= 6 ? normalizedNoExt : normalized;
        const matchesPrefix = !prefix || target.includes(prefix);
        const matchesSuffix = !suffix || target.includes(suffix);
        return matchesPrefix && matchesSuffix;
      }
      return false;
    };

    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    for (const input of inputs) {
      if (!(input instanceof HTMLInputElement)) continue;
      for (const file of Array.from(input.files || [])) {
        if (file?.name && matchesExpected(file.name)) {
          return { found: true, text: 'file-input' };
        }
      }
    }

    const selectors = [
      '[data-testid*="attachment"]',
      '[data-testid*="chip"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      'button[aria-label*="Remove"]',
      '[aria-label*="remove"]',
      'button[aria-label*="remove"]',
    ];
    for (const selector of selectors) {
      for (const node of Array.from(document.querySelectorAll(selector))) {
        if (node?.tagName === 'INPUT' && node?.type === 'file') continue;
        const text = node?.textContent || '';
        const aria = node?.getAttribute?.('aria-label') || '';
        const title = node?.getAttribute?.('title') || '';
        if ([text, aria, title].some(matchesExpected)) {
          return { found: true, text: (text || aria || title).toLowerCase() };
        }
      }
    }
    const cards = Array.from(document.querySelectorAll('[aria-label*="Remove"]')).map((btn) =>
      btn?.parentElement?.parentElement?.innerText?.toLowerCase?.() ?? '',
    );
    if (cards.some(matchesExpected)) {
      return { found: true, text: cards.find(matchesExpected) };
    }
    return { found: false };
  })()`;

  while (Date.now() < deadline) {
    const { result } = await Runtime.evaluate({ expression, returnByValue: true });
    if (result?.value?.found) {
      return true;
    }
    await delay(200);
  }
  return false;
}
