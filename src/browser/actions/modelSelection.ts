import { namedEffortSuffix, pickerEffortLabels } from "./pickerEffortLabels.js";
import type { ChromeClient, BrowserLogger, BrowserModelStrategy } from "../types.js";
import type { BrowserModelSelectionEvidence } from "../../sessionStore.js";
import {
  COMPOSER_MODEL_SIGNAL_SELECTOR,
  MENU_CONTAINER_SELECTOR,
  MENU_ITEM_SELECTOR,
  MODEL_BUTTON_SELECTOR,
} from "../constants.js";
import { logDomFailure } from "../domDebug.js";
import { buildClickDispatcher } from "./domEvents.js";
import { throwIfThrottled } from "../chatgptThrottle.js";
import { delay } from "../utils.js";

const LEGACY_PRO_VERSION_WORD_TOKENS = ["5 4", "5 2", "5 1", "5 0", "gpt 5 pro"] as const;
const LEGACY_PRO_VERSION_COMPACT_TOKENS = ["gpt54", "gpt52", "gpt51", "gpt50"] as const;

type ModelSelectionResult =
  | { status: "already-selected"; label?: string | null }
  | { status: "switched"; label?: string | null }
  | {
      status: "option-not-found";
      hint?: { temporaryChat?: boolean; availableOptions?: string[] };
    }
  | { status: "button-missing" }
  | undefined;

// The model/effort picker is a composer pill that React mounts a beat after the page
// becomes interactive (~1-4s on a cold profile, e.g. cookie-sync's throwaway Chrome).
// Re-evaluate while it is still missing, up to a bounded deadline, so selection does not
// give up before the pill renders. Only "button-missing" waits; a genuine
// "option-not-found" surfaces immediately.
const MODEL_BUTTON_WAIT_MS = 8000;
const MODEL_BUTTON_POLL_MS = 250;

export async function ensureModelSelection(
  Runtime: ChromeClient["Runtime"],
  desiredModel: string,
  logger: BrowserLogger,
  strategy: BrowserModelStrategy = "select",
  options: {
    buttonWaitMs?: number;
    buttonPollMs?: number;
    implicitDefault?: boolean;
    observeOnly?: boolean;
  } = {},
): Promise<BrowserModelSelectionEvidence> {
  const buttonWaitMs = options.buttonWaitMs ?? MODEL_BUTTON_WAIT_MS;
  const buttonPollMs = options.buttonPollMs ?? MODEL_BUTTON_POLL_MS;
  const probeDeadline = Date.now() + Math.max(0, buttonWaitMs);
  let deadline: number | undefined;

  let result: ModelSelectionResult;
  let announcedWait = false;
  for (;;) {
    if (
      options.implicitDefault &&
      !options.observeOnly &&
      (strategy === "select" || strategy === "strict")
    ) {
      // Wait for observable selection before a default-driven switch, just as selection waits for the picker.
      const observed = await Runtime.evaluate({
        expression: buildModelSelectionExpression(desiredModel, "current"),
        awaitPromise: true,
        returnByValue: true,
      }).catch(() => null);
      const label = (observed?.result?.value as { label?: unknown } | undefined)?.label;
      if ((typeof label !== "string" || !label.trim()) && Date.now() < probeDeadline) {
        await delay(buttonPollMs);
        continue;
      }
      if (typeof label === "string" && isNewerModelLabel(label, desiredModel)) {
        logger(
          `[browser] Model selection warning: no model was specified, so Oracle's default will switch ChatGPT from "${label}" to "${desiredModel}" before submission. Pass --model explicitly or --browser-model-strategy current to keep the selected model.`,
        );
      }
    }
    deadline ??= Date.now() + Math.max(0, buttonWaitMs);
    const outcome = await Runtime.evaluate({
      expression: buildModelSelectionExpression(
        desiredModel,
        options.observeOnly ? "current" : strategy,
        strategy === "strict" && options.observeOnly,
      ),
      awaitPromise: true,
      returnByValue: true,
    });
    result = outcome.result?.value as ModelSelectionResult;
    if (result?.status !== "button-missing" || Date.now() >= deadline) {
      break;
    }
    if (!announcedWait) {
      announcedWait = true;
      logger(
        `Model picker button not mounted yet; waiting up to ${Math.round(buttonWaitMs / 1000)}s for the composer pill to render.`,
      );
    }
    await delay(buttonPollMs);
  }

  switch (result?.status) {
    case "already-selected":
    case "switched": {
      const observedLabel = result.label?.trim() || null;
      if (strategy === "strict" && observedLabel === null) {
        throw new Error(
          `Model picker could not confirm "${desiredModel}" because its label is unavailable; refusing to submit with --browser-model-strategy strict.`,
        );
      }
      if (strategy !== "current" && observedLabel !== null) {
        assertResolvedModelSelection(desiredModel, observedLabel);
        if (strategy === "strict" && options.observeOnly) {
          const requestedIdentity = strictModelIdentity(desiredModel);
          if (
            requestedIdentity === null ||
            requestedIdentity !== strictModelIdentity(observedLabel)
          ) {
            throw new Error(
              `Current model "${observedLabel}" does not match "${desiredModel}"; refusing to submit with --browser-model-strategy strict.`,
            );
          }
        }
      }
      logger(`Model picker: ${observedLabel ?? "current model (label unavailable)"}`);
      return {
        requestedModel: desiredModel,
        // A picker target is intent, not observed UI evidence. Keep it separate from the
        // resolved label so display code cannot turn a fallback into a claimed selection.
        resolvedLabel: observedLabel,
        strategy,
        status: result.status,
        verified: strategy !== "current" && observedLabel !== null,
        source: "chatgpt-model-picker",
        capturedAt: new Date().toISOString(),
      };
    }
    case "option-not-found": {
      await logDomFailure(Runtime, logger, "model-switcher-option");
      // Check for a rate-limit notice before blaming the model name. The notice
      // is a plain dialog, so its "Got it" button reads as an available option to
      // the menu scrape — which turns "wait a few minutes" into "your model does
      // not exist", and sends the reader after the wrong bug.
      await throwIfThrottled(Runtime, { stage: "model-selection" }, logger);
      const isTemporary = result.hint?.temporaryChat ?? false;
      const available = (result.hint?.availableOptions ?? []).filter(Boolean);
      const availableHint = available.length > 0 ? ` Available: ${available.join(", ")}.` : "";
      const tempHint =
        isTemporary && /\bpro\b/i.test(desiredModel)
          ? " You are in Temporary Chat mode; model labels may differ there. If the current Temporary Chat already shows the desired Pro mode, retry with --browser-model-strategy current; otherwise choose an available model or turn Temporary Chat off."
          : "";
      throw new Error(
        `Unable to find model option matching "${desiredModel}" in the model switcher.${availableHint}${tempHint}`,
      );
    }
    default: {
      await logDomFailure(Runtime, logger, "model-switcher-button");
      await throwIfThrottled(Runtime, { stage: "model-selection" }, logger);
      throw new Error(
        "Unable to locate the ChatGPT model selector button. If the desired model is already selected in the browser, retry with --browser-model-strategy current; otherwise retry with --browser-model-strategy ignore to skip model selection.",
      );
    }
  }
}

// A read-only resume has no matching picker action to establish identity. Keep
// the version and variant, while allowing brand prefixes and reordered labels.
// Effort suffixes are verified separately from the selected model.
function strictModelIdentity(label: string): string | null {
  label = label.normalize("NFC").trim().replace(/\s+/g, " ");
  const normalized = /^(?:latest|最新|최신)$/i.test(label.trim())
    ? "6"
    : normalizeResolvedModelLabel(
        (/\b6(?:[. -]\d+)?[ -](?:astra|sol|terra|luna)\b/i.test(label)
          ? label.replace(namedEffortSuffix, "")
          : label
        ).toLowerCase(),
      )
        .replace(/(\b6(?: \d+)? (?:astra|sol|terra|luna)) (?:instant|pro)$/, "$1")
        .replace(/\s+(?:extra high|light|standard|medium|extended|high|heavy|max)$/, "")
        .replace(/\b(?:chatgpt|gpt)\b/g, "")
        .trim();
  if (!normalized) return null;
  const version = normalized.match(/\b\d+(?: \d+)*\b/)?.[0] ?? "";
  const variants = normalized.replace(version, "").trim().split(/\s+/).filter(Boolean).sort();
  return `${version}|${variants.join(" ")}`;
}

function isNewerModelLabel(current: string, target: string): boolean {
  const latest = /^(?:Latest|最新|최신)$/i;
  if (latest.test(current.trim())) {
    return !latest.test(target.trim()) && target.trim().toLowerCase() !== "gpt-6";
  }
  const version = (label: string): [number, number] | null => {
    const match = label.match(/(?:^|gpt[- ]*|thinking\s+)(\d+)(?:\.(\d+))?/i);
    return match ? [Number(match[1]), Number(match[2] ?? 0)] : null;
  };
  const from = version(current);
  const to = version(target);
  return Boolean(from && to && (from[0] > to[0] || (from[0] === to[0] && from[1] > to[1])));
}

export function requiresModelRow(target: string): boolean {
  return /^(?:latest|gpt 6(?: (?:[123] )?(?:astra|sol|terra|luna))?)$/.test(
    normalizeResolvedModelLabel(target.toLowerCase()),
  );
}

function assertResolvedModelSelection(desiredModel: string, resolvedLabel: string): void {
  const desired = desiredModel.toLowerCase();
  const resolved = resolvedLabel.toLowerCase();
  const normalizedDesired = normalizeResolvedModelLabel(desired);
  const normalizedResolved = normalizeResolvedModelLabel(resolved);
  if (/^gpt[ -]6(?:[. -]\d+)?[ -](?:astra|sol|terra|luna)$/i.test(desiredModel)) {
    if (strictModelIdentity(desiredModel) !== strictModelIdentity(resolvedLabel)) {
      throw new Error(
        `Model picker selected "${resolvedLabel}" while "${desiredModel}" requires the exact model and version.`,
      );
    }
    return;
  }
  if (desired === "gpt-6" || desired === "latest") {
    // The advanced radio is localized or named GPT-6. Only the documented exact
    // labels are evidence of GPT-6 Astra; a generic picker result cannot verify the model.
    if (
      resolvedLabel.normalize("NFC").trim() === "GPT-6" ||
      resolvedLabel.normalize("NFC").trim() === "Latest" ||
      resolvedLabel.normalize("NFC").trim() === "最新" ||
      resolvedLabel.normalize("NFC").trim() === "최신"
    ) {
      return;
    }
    throw new Error(
      `Model picker selected "${resolvedLabel}" while "${desiredModel}" requires GPT-6 Astra.`,
    );
  }
  const wantsGpt56Sol =
    /(?:^| )5 6(?: |$)/.test(normalizedDesired) && normalizedDesired.split(" ").includes("sol");
  if (wantsGpt56Sol) {
    const resolvedTokens = normalizedResolved.split(" ");
    if (
      !/(?:^| )5 6(?: |$)/.test(normalizedResolved) ||
      !resolvedTokens.includes("sol") ||
      resolvedTokens.includes("pro")
    ) {
      throw new Error(
        `Model picker selected "${resolvedLabel}" while "${desiredModel}" requires GPT-5.6 Sol.`,
      );
    }
    return;
  }
  const wantsGpt55Pro =
    desired === "pro" ||
    desired === "chatgpt pro" ||
    desired === "gpt-5.5-pro" ||
    desired.includes("5.5 pro") ||
    desired.includes("5-5 pro") ||
    (desired.includes("pro") && desired.includes("extended"));
  if (!wantsGpt55Pro || !resolved) {
    return;
  }
  if (
    !hasCurrentProSignal(resolved) ||
    /(?:^| )(?:6|5 (?!5(?: |$))\d+)(?: |$)/.test(normalizedResolved) ||
    hasLegacyProVersionLabel(resolved) ||
    resolved.includes("thinking")
  ) {
    throw new Error(
      `Model picker selected "${resolvedLabel}" while "${desiredModel}" requires GPT-5.5 Pro. Use model "gpt-5.5" with browser thinking time for the Thinking variant.`,
    );
  }
}

function normalizeResolvedModelLabel(value: string): string {
  return value
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasCurrentProSignal(resolved: string): boolean {
  return normalizeResolvedModelLabel(resolved).split(" ").includes("pro");
}

function hasLegacyProVersionLabel(resolved: string): boolean {
  const normalized = normalizeResolvedModelLabel(resolved);
  return (
    LEGACY_PRO_VERSION_WORD_TOKENS.some((token) => normalized.includes(token)) ||
    LEGACY_PRO_VERSION_COMPACT_TOKENS.some((token) => resolved.includes(token))
  );
}

export function assertResolvedModelSelectionForTest(
  desiredModel: string,
  resolvedLabel: string,
): void {
  assertResolvedModelSelection(desiredModel, resolvedLabel);
}

/**
 * Builds the DOM expression that runs inside the ChatGPT tab to select a model.
 * The string is evaluated inside Chrome, so keep it self-contained and well-commented.
 */
function buildModelSelectionExpression(
  targetModel: string,
  strategy: BrowserModelStrategy,
  strictFollowup = false,
): string {
  const matchers = buildModelMatchersLiteral(targetModel);
  const composerSignalMatchers = buildComposerSignalMatchers(targetModel);
  const labelLiteral = JSON.stringify(matchers.labelTokens);
  const idLiteral = JSON.stringify(matchers.testIdTokens);
  const primaryLabelLiteral = JSON.stringify(targetModel);
  const strategyLiteral = JSON.stringify(strategy);
  const composerSignalSelectorLiteral = JSON.stringify(COMPOSER_MODEL_SIGNAL_SELECTOR);
  const composerIncludesLiteral = JSON.stringify(composerSignalMatchers.includesAny);
  const composerExcludesLiteral = JSON.stringify(composerSignalMatchers.excludesAny);
  const composerAllowBlankLiteral = JSON.stringify(composerSignalMatchers.allowBlank);
  const menuContainerLiteral = JSON.stringify(
    `${MENU_CONTAINER_SELECTOR}, [role="listbox"], [role="dialog"]`,
  );
  const menuItemLiteral = JSON.stringify(
    `${MENU_ITEM_SELECTOR}, [role="option"], [role="radio"], [role="combobox"]`,
  );
  return `(() => {
    ${buildClickDispatcher()}
    // Capture the selectors and matcher literals up front so the browser expression stays pure.
    const BUTTON_SELECTOR = '${MODEL_BUTTON_SELECTOR}';
    const COMPOSER_MODEL_SIGNAL_SELECTOR = ${composerSignalSelectorLiteral};
    const LABEL_TOKENS = ${labelLiteral};
    const TEST_IDS = ${idLiteral};
    const PRIMARY_LABEL = ${primaryLabelLiteral};
    const MODEL_STRATEGY = ${strategyLiteral};
    const COMPOSER_SIGNAL_INCLUDES = ${composerIncludesLiteral};
    const COMPOSER_SIGNAL_EXCLUDES = ${composerExcludesLiteral};
    const COMPOSER_SIGNAL_ALLOW_BLANK = ${composerAllowBlankLiteral};
    const INITIAL_WAIT_MS = 150;
    const REOPEN_INTERVAL_MS = 400;
    const MAX_WAIT_MS = 20000;
    const SETTLE_WAIT_MS = 1500;
    const normalizeText = (value) => {
      if (!value) {
        return '';
      }
      return value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\\s+/g, ' ')
        .trim();
    };
    const hasToken = (value, token) => normalizeText(value).split(' ').includes(token);
    // Normalize every candidate token to keep fuzzy matching deterministic.
    const normalizedTarget = normalizeText(PRIMARY_LABEL);
    const namedGpt6Matches = (value) => namedGpt6Identity(value) === namedGpt6Identity(PRIMARY_LABEL);
    // GPT-6 (formerly "Latest") is a radio whose composer pill reads "6 Pro" / "6 High"…,
    // while GPT-5.6 Sol's reads "5.6 Pro". Declared up front: getResolvedLabel
    // runs on the picker-less path before the selection helpers below are initialized.
    const targetIsGpt6 = normalizedTarget === 'gpt 6' || normalizedTarget === 'latest';
    const requireModelRow = ${requiresModelRow(targetModel)};
    const targetIsNamedGpt6 = requireModelRow && !targetIsGpt6;
    const observeModelRow = ${strictFollowup} && requireModelRow;
    // Prefer GPT-6 and retain the legacy localized Latest labels (for example, Japanese "最新").
    // Keep this allow-list exact so GPT-5.6 Sol or an arbitrary localized menu
    // row can never satisfy a Latest request.
    const isGpt6ModelLabel = (value) => {
      const label = String(value ?? '').normalize('NFC').trim();
      return label === 'GPT-6' || label === 'Latest' || label === '最新' || label === '최신';
    };
    const normalizedTokens = Array.from(new Set([normalizedTarget, ...LABEL_TOKENS]))
      .map((token) => normalizeText(token))
      .filter(Boolean);
    const targetWords = normalizedTarget.split(' ').filter(Boolean);
    const desiredVersion = normalizedTarget.includes('5 6')
      ? '5-6'
      : normalizedTarget.includes('5 5')
        ? '5-5'
        : normalizedTarget.includes('5 4')
          ? '5-4'
        : normalizedTarget.includes('5 3')
          ? '5-3'
        : normalizedTarget.includes('5 2')
        ? '5-2'
        : normalizedTarget.includes('5 1')
          ? '5-1'
          : normalizedTarget.includes('5 0')
            ? '5-0'
          : null;
    const desiredModelVariant = normalizedTarget.includes(' sol') ? 'sol' : null;
    const wantsPro = normalizedTarget.includes(' pro') || normalizedTarget.endsWith(' pro') || normalizedTokens.includes('pro');
    const wantsInstant = normalizedTarget.includes('instant');
    const wantsThinking = normalizedTarget.includes('thinking');
    const targetUsesCurrentGpt55Alias =
      desiredVersion === '5-5' || normalizedTarget === 'pro' || normalizedTarget === 'chatgpt pro';
    const labelHasProWord = (label) => label === 'pro' || label.startsWith('pro ') || label.includes(' pro ') || label.endsWith(' pro');
    const legacyProVersionTokens = ['5 4', '5 2', '5 1', '5 0', 'gpt54', 'gpt52', 'gpt51', 'gpt50', 'gpt 5 pro'];
    const labelHasLegacyProVersion = (value) => {
      const label = normalizeText(value);
      return (targetUsesCurrentGpt55Alias && /(?:^| )(?:6|5 (?!5(?: |$))[0-9]+)(?: |$)/.test(label)) ||
        legacyProVersionTokens.some((token) => label.includes(token));
    };
    const isTargetGpt55VisibleAlias = (value) => {
      if (!targetUsesCurrentGpt55Alias) return false;
      const label = normalizeText(value);
      if (wantsPro) {
        // ChatGPT UI as of 2026-05: the picker shows just "Pro" (no longer "Pro Extended").
        // "Extended" is now a thinking-effort sub-setting, not part of the model label.
        // Accept bare "pro", legacy "pro extended", and reversed "extended pro" (composer pill).
        return (label === 'pro' || label === 'pro extended' || label === 'extended pro') && !label.includes('thinking');
      }
      if (wantsThinking) {
        // ChatGPT UI as of 2026-05: the picker shows "Thinking" or "Thinking · Extended"
        // (normalized to "thinking extended"). Accept both old "thinking heavy" and new labels.
        return (label === 'thinking' || label === 'thinking extended' || label === 'thinking heavy') && !label.includes('pro');
      }
      return false;
    };
    const hasProComposerPill = () => Boolean(
      Array.from(document.querySelectorAll('button.__composer-pill, button[aria-label]'))
        .filter((node) => {
          const label = normalizeText(node.getAttribute?.('aria-label') ?? '');
          return node.matches?.('button.__composer-pill') || label.includes('click to remove');
        })
        .some((node) => {
          const label = normalizeText(
            (node.getAttribute?.('aria-label') ?? '') + ' ' + (node.textContent ?? '')
          );
          return hasToken(label, 'pro') && !hasToken(label, 'thinking');
        })
    );

    const isVisibleElement = (node) => {
      if (typeof HTMLElement === 'undefined') return false;
      if (!(node instanceof HTMLElement)) return false;
      try {
        const rect = node.getBoundingClientRect?.();
        const style = window.getComputedStyle?.(node);
        if (!rect) return true;
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style?.display !== 'none' &&
          style?.visibility !== 'hidden'
        );
      } catch {
        // DOM test doubles and older Chromium nodes can omit one of these APIs.
        // Treat them as visible; real hidden picker rows still report a zero rect
        // or display:none and are filtered above.
        return true;
      }
    };
    const looksLikeModelPill = (node) => {
      if (!(node instanceof HTMLElement) || !node.matches('button.__composer-pill')) return false;
      if (!isVisibleElement(node)) return false;
      const label = normalizeText(
        (node.textContent ?? '') + ' ' + (node.getAttribute('aria-label') ?? '') + ' ' + (node.getAttribute('title') ?? '')
      );
      if (!label) return false;
      if (label.includes('click to remove')) return false;
      const modelTokens = [
        'chatgpt',
        'gpt',
        'instant',
        'thinking',
        'pro',
        'extended',
        'standard',
        'medium',
        'high',
        'heavy',
        'light',
      ];
      return modelTokens.some((token) => hasToken(label, token));
    };
    const findModelButton = () => {
      const explicit = document.querySelector(BUTTON_SELECTOR);
      if (explicit) {
        if (typeof HTMLElement === 'undefined' || isVisibleElement(explicit)) return explicit;
        return Array.from(document.querySelectorAll(BUTTON_SELECTOR)).find(isVisibleElement) ?? null;
      }
      return Array.from(document.querySelectorAll('button.__composer-pill')).find(looksLikeModelPill) ?? null;
    };

    const closeMenu = () => {
      const dialogCloseButton = document.querySelector(
        '[role="dialog"] [data-testid="close-button"]',
      );
      if (dialogCloseButton) {
        try {
          if (dispatchClickSequence(dialogCloseButton)) return;
        } catch {}
      }
      const button = findModelButton();
      if (!button) return;
      try {
        if (dispatchClickSequence(button)) {
          lastPointerClick = performance.now();
          return;
        }
      } catch {}
      try {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            which: 27,
            bubbles: true,
          }),
        );
      } catch {}
    };

    // The current composer trigger contains aria-hidden measurement text ("Thinking effort")
    // before its visible label. Reading textContent would turn a visible "6 Pro"/"Pro" into
    // "Thinking effortThinking effortPro" and obscure the actual selection.
    const getButtonLabel = () => {
      const button = findModelButton();
      return (button?.innerText ?? button?.textContent ?? '').trim();
    };
    // With the picker closed the only evidence for GPT-6 is the composer pill, so its
    // target must be decided on it: the blank composer signal would otherwise pass as
    // "already selected" while GPT-5.6 Sol is active. Defined here, before getResolvedLabel, because
    // the "current" strategy resolves the label before the selection helpers further down exist.
    ${pickerEffortLabels}
    const gpt6ButtonSelected = (value = getButtonLabel()) => {
      const label = normalizeAstraLabel(value).replace(/^(?:chatgpt|gpt)[ -]+/, '');
      return label === '6' || isGpt6EffortBadge(label);
    };
    const getComposerModelLabel = () =>
      (document.querySelector(COMPOSER_MODEL_SIGNAL_SELECTOR)?.textContent ?? '').trim();
    const readComposerModelSignal = () => normalizeText(getComposerModelLabel());
    const isEffortOnlyLabel = (label) =>
      label === 'medium' ||
      label === 'high' ||
      label === 'extra high' ||
      label === 'extended' ||
      label === 'standard' ||
      label === 'heavy' ||
      label === 'light';
    const formatModelOptionLabel = (label) => {
      const normalized = normalizeText(label ?? '');
      if (normalized === '5 6' || normalized === 'gpt 5 6') return 'GPT-5.6';
      if (normalized === '5 5' || normalized === 'gpt 5 5') return 'GPT-5.5';
      if (normalized === '5 4' || normalized === 'gpt 5 4') return 'GPT-5.4';
      if (normalized === '5 3' || normalized === 'gpt 5 3') return 'GPT-5.3';
      if (normalized === '5 2' || normalized === 'gpt 5 2') return 'GPT-5.2';
      if (normalized === '5 1' || normalized === 'gpt 5 1') return 'GPT-5.1';
      if (normalized === '5 0' || normalized === 'gpt 5 0') return 'GPT-5.0';
      return label || '';
    };
    const withProPillSignal = (label) => {
      const resolved = label || '';
      if (!wantsPro || !hasProComposerPill()) return resolved;
      const normalized = normalizeText(resolved);
      if (!normalized) return resolved;
      if (normalized.includes('thinking')) return 'Pro';
      if (normalized.includes('pro')) return resolved;
      return resolved + ' + Pro';
    };
    const isThinkingEffortLabel = (label) =>
      label === 'extended' ||
      label === 'standard' ||
      label === 'heavy' ||
      label === 'light' ||
      label === 'medium' ||
      label === 'high' ||
      label === 'extra high';
    const isNonProIntelligenceThinkingLabel = (label) =>
      label === 'medium' || label === 'high' || label === 'extra high';
    const scoreNonProGpt55ThinkingLabel = (label) => {
      if (label === 'extra high') return 1400;
      if (label === 'high') return 1200;
      return 1000;
    };
    const versionFromLabel = (label) => {
      const match = normalizeText(label).match(/(?:^| )(?:gpt )?(\\d+) (\\d+)(?: |$)/);
      return match ? match[1] + '-' + match[2] : null;
    };
    const versionFromTestId = (testid) => {
      const normalized = normalizeText(testid);
      if (normalized.includes('5 6') || normalized.includes('gpt56')) return '5-6';
      if (normalized.includes('5 5') || normalized.includes('gpt55')) return '5-5';
      if (normalized.includes('5 4') || normalized.includes('gpt54')) return '5-4';
      if (normalized.includes('5 3') || normalized.includes('gpt53')) return '5-3';
      if (normalized.includes('5 2') || normalized.includes('gpt52')) return '5-2';
      if (normalized.includes('5 1') || normalized.includes('gpt51')) return '5-1';
      if (normalized.includes('5 0') || normalized.includes('gpt50')) return '5-0';
      return null;
    };
    const getConfigurationDialog = () => document.querySelector('[role="dialog"]');
    const getConfiguredVersionLabel = () =>
      (getConfigurationDialog()
        ?.querySelector?.('[role="combobox"][aria-labelledby="model-selection-label"]')
        ?.textContent ?? '').trim();
    const getConfiguredVariantLabel = () => {
      const label =
        (getConfigurationDialog()
          ?.querySelector?.('[aria-label="Model options"] [role="radio"][aria-checked="true"]')
          ?.textContent ?? '').trim();
      const normalized = normalizeText(label);
      if (normalized.startsWith('instant')) return 'Instant';
      if (normalized.startsWith('thinking')) return 'Thinking';
      if (normalized.startsWith('pro')) return 'Pro';
      return label;
    };
    const configuredSelectionMatchesTarget = () => {
      const configuredVersionLabel = normalizeText(getConfiguredVersionLabel());
      const configuredVersion = versionFromLabel(configuredVersionLabel);
      if (!configuredVersion || configuredVersion !== desiredVersion) return false;
      const configuredVariant = normalizeText(getConfiguredVariantLabel());
      if (
        desiredModelVariant &&
        !configuredVersionLabel.includes(desiredModelVariant) &&
        !configuredVariant.includes(desiredModelVariant)
      ) return false;
      if (wantsPro) return labelHasProWord(configuredVariant);
      if (wantsInstant) return configuredVariant.includes('instant');
      if (wantsThinking) {
        return configuredVariant.includes('thinking') && !labelHasProWord(configuredVariant);
      }
      return true;
    };

    // ---------- Unified Intelligence picker: Advanced -> Model submenu ----------
    // The slider picker exposes only the current effort in the composer pill. Its
    // model versions live behind Advanced -> Model, next to an identically-shaped
    // Effort submenu. Identify the Model opener positively so a Pro effort label can
    // never be mistaken for a model target.
    const ADVANCED_VIEW_SELECTOR = '[data-testid="composer-model-picker-slider-advanced-view"]';
    const INTELLIGENCE_PICKER_SELECTOR = '[data-testid="composer-intelligence-picker-content"]';
    const SUBMENU_OPENER_SELECTOR = '[role="menuitem"][aria-haspopup="menu"]';
    const ADVANCED_WORDS = ['advanced', 'erweitert', '高级', '詳細設定', '詳細表示', '고급', 'avanzado', 'avancado', 'avance'];
    const MODEL_WORDS = ['model', 'modell', '模型', 'モデル', '모델', 'modelo', 'modello', 'modele'];
    const EFFORT_WORDS = [
      'effort', 'aufwand', '强度', '努力', '推論レベル', '思考量', '추론 수준',
      'esfuerzo', 'esforco', 'sforzo', 'inspanning', 'wysilek',
    ];
    const pickerNodeLabel = (node) => {
      const value =
        (node?.getAttribute?.('aria-label') ?? '') + ' ' + (node?.textContent ?? '');
      try {
        return value
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .normalize('NFC')
          .replace(/\\s+/g, ' ')
          .trim();
      } catch {
        return value.toLowerCase().replace(/\\s+/g, ' ').trim();
      }
    };
    const containsPickerWord = (label, words) =>
      words.some((word) => label.includes(word));
    const isSubmenuOpener = (node) =>
      node?.getAttribute?.('role') === 'menuitem' &&
      node?.getAttribute?.('aria-haspopup') === 'menu';
    const isUnifiedPickerMenu = (menu) =>
      Boolean(
        menu?.getAttribute?.('data-testid') === 'composer-intelligence-picker-content' ||
          menu?.querySelector?.(INTELLIGENCE_PICKER_SELECTOR) ||
          menu?.querySelector?.(ADVANCED_VIEW_SELECTOR) ||
          (menu?.querySelector?.('[data-model-picker-view]') &&
            ((findModelButton()?.id && menu.getAttribute?.('aria-labelledby') === findModelButton().id) ||
              (menu.id && menu.id === findModelButton()?.getAttribute?.('aria-controls')))),
      );
    const findUnifiedPickerMenu = () =>
      Array.from(document.querySelectorAll(${menuContainerLiteral})).find(isUnifiedPickerMenu) ??
      null;
    const findAdvancedToggle = (menu) => {
      const semanticToggle = menu?.querySelector?.('[data-model-picker-view-toggle]');
      if (semanticToggle && isVisibleElement(semanticToggle)) return semanticToggle;
      for (const item of (menu || document).querySelectorAll('[role="menuitem"]')) {
        if (!isVisibleElement(item)) continue;
        if (containsPickerWord(pickerNodeLabel(item), ADVANCED_WORDS)) return item;
      }
      return null;
    };
    const findModelSubmenuOpener = (menu) => {
      const scope = menu?.querySelector?.(ADVANCED_VIEW_SELECTOR) || menu || document;
      for (const item of scope.querySelectorAll(SUBMENU_OPENER_SELECTOR)) {
        if (!isVisibleElement(item) || !isSubmenuOpener(item)) continue;
        const label = pickerNodeLabel(item);
        if (
          containsPickerWord(label, MODEL_WORDS) &&
          !containsPickerWord(label, EFFORT_WORDS)
        ) {
          return item;
        }
      }
      return null;
    };
    const initialButtonLabel = getButtonLabel();
    let clickedTargetOption = false;
    let simpleBadge = '';
    const readSimpleBadge = menu => {
      const toggle = menu?.querySelector?.('[data-model-picker-view="simple"] [data-model-picker-view-toggle]');
      const label = (toggle?.innerText ?? toggle?.textContent ?? '').trim();
      if (toggle && isVisibleElement(toggle) && /^[0-9]/.test(label)) {
        simpleBadge = label;
      }
    };
    const isOlderModels = item => isSubmenuOpener(item) &&
      (normalizeText(item.getAttribute('aria-label') || item.textContent) === 'older models' ||
        ['以前のモデル', '旧モデル', '이전 모델'].includes(normalizeAstraLabel(item.getAttribute('aria-label') || item.textContent)) ||
        item.closest?.('[data-model-picker-view="models"]') != null);
    const modelRootSelector = '[role="menu"], [role="listbox"], [role="dialog"]';
    const modelRowSelector = '[role="menuitemradio"], [role="option"], [role="radio"]';
    const rowState = row => {
      const checked = row.getAttribute('aria-checked');
      const selected = row.getAttribute('aria-selected');
      if (checked !== null && selected !== null && checked !== selected) return 'conflict';
      return checked ?? selected;
    };
    let legacyTrigger = null;
    let priorMenus = null;
    let openedMenu = null;
    const findVersionMenu = () => {
      const menu = findUnifiedPickerMenu();
      if (menu || !requireModelRow) return menu;
      const trigger = findModelButton();
      const roots = Array.from(document.querySelectorAll(modelRootSelector));
      const linked = roots.find(root =>
        ((trigger?.id && root.getAttribute('aria-labelledby') === trigger.id) ||
          (root.id && trigger?.getAttribute?.('aria-controls') === root.id)) &&
        (root.querySelector(modelRowSelector) ||
          Array.from(root.querySelectorAll(SUBMENU_OPENER_SELECTOR)).some(isOlderModels)));
      if (linked || !priorMenus || trigger !== legacyTrigger || trigger.getAttribute('aria-controls') ||
          trigger.getAttribute('aria-expanded') !== 'true') return linked;
      // Older dropdowns have no ARIA link. Bind only the single new flat menu opened by our click.
      if (openedMenu) return roots.includes(openedMenu) && isVisibleElement(openedMenu) ? openedMenu : null;
      const fresh = roots.filter(root => !priorMenus.has(root) && isVisibleElement(root) &&
        root.getAttribute('role') === 'menu' && !root.getAttribute('aria-labelledby') &&
        (root.querySelector(modelRowSelector) ||
          Array.from(root.querySelectorAll(SUBMENU_OPENER_SELECTOR)).some(isOlderModels)));
      if (fresh.length !== 1) return null;
      openedMenu = fresh[0];
      return openedMenu;
    };
    const hasConflictingRadio = (row, menu) =>
      Array.from(menu?.querySelectorAll?.('[role="menuitemradio"][aria-checked="true"]') ?? [])
        .some(other => other !== row && other.getAttribute?.('aria-checked') === 'true');
    const conflictsWithGpt6Target = label => {
      if (!/^(?:chatgpt |gpt )?[0-9]/.test(normalizeText(label))) return false;
      if (targetIsGpt6) return !gpt6ButtonSelected(label);
      // A version-only badge is compatible with a verified named model radio.
      const version = namedGpt6Identity(PRIMARY_LABEL).split(' ').slice(0, -1).join(' ');
      return targetIsNamedGpt6 && !namedGpt6Matches(label) && namedGpt6Identity(label) !== version;
    };
    const gpt6RadioMatches = (row, menu, inspectedOlder = false) => {
      if (!isGpt6ModelLabel(row.textContent)) return false;
      if (rowState(row) === 'true') {
        if (hasConflictingRadio(row, menu)) return false;
        readSimpleBadge(menu);
        if (simpleBadge && !gpt6ButtonSelected(simpleBadge)) return false;
        const labels = clickedTargetOption ? [getButtonLabel()] : [initialButtonLabel, getButtonLabel()];
        if (labels.some(conflictsWithGpt6Target)) return false;
      }
      if (row.textContent.trim() === 'GPT-6') return true;
      // Latest can name another version even when a GPT-6 row is still available.
      const identity = row.getAttribute?.('data-model-selection-label');
      // A portalled Model menu may own Older models outside the root menu.
      if ((inspectedOlder || identity) && identity !== 'gpt-6') return false;
      const rows = menu?.querySelectorAll?.('[role="menuitemradio"], ' + SUBMENU_OPENER_SELECTOR) ?? [];
      return !Array.from(rows).some((item) => item.textContent?.trim() === 'GPT-6' ||
        (isOlderModels(item) && !(inspectedOlder && identity === 'gpt-6')));
    };
    const advancedModelSignalMatchesTarget = (menu = null) => {
      const parentMenu = menu || findUnifiedPickerMenu();
      const opener = findModelSubmenuOpener(parentMenu);
      if (!opener) return false;
      if (targetIsGpt6) {
        const checked = findCheckedAdvancedModelRadio(parentMenu);
        return Boolean(checked && gpt6RadioMatches(checked, parentMenu));
      }
      const openerLabel = normalizeText(pickerNodeLabel(opener));
      // The opener text lists every radio, so a substring match would report GPT-6 or an
      // earlier version selected while another radio is checked.
      const checkedText = checkedAdvancedModelRadioText(parentMenu);
      const checkedLabel = normalizeText(checkedText);
      // Localized labels can normalize to an empty ASCII string.
      const label = checkedText ? checkedLabel : openerLabel;
      const version = versionFromLabel(label);
      if (desiredVersion && version !== desiredVersion) return false;
      if (desiredModelVariant && !label.split(' ').includes(desiredModelVariant)) return false;
      if (wantsPro) return labelHasProWord(label) && !labelHasLegacyProVersion(label);
      if (wantsInstant) return label.includes('instant');
      if (wantsThinking) return Boolean(desiredVersion) && !labelHasProWord(label);
      if (desiredVersion) return true;
      if (checkedText) {
        return normalizedTokens.some((token) => token && checkedLabel === token);
      }
      return normalizedTokens.some((token) => token && openerLabel.includes(token));
    };
    const findCheckedAdvancedModelRadio = (menu = null) => {
      const scope = menu || findUnifiedPickerMenu() || document;
      return (
        scope?.querySelector?.(
          '[data-testid="composer-model-picker-slider-advanced-view"] [role="menuitemradio"][aria-checked="true"]',
        ) ??
        scope?.querySelector?.(
          '[data-model-picker-view] [role="menuitemradio"][aria-checked="true"]',
        ) ??
        null
      );
    };
    const checkedAdvancedModelRadioText = (menu = null) => {
      const radio = findCheckedAdvancedModelRadio(menu);
      if (radio?.getAttribute?.('role') !== 'menuitemradio') return '';
      return (radio.textContent ?? '').trim();
    };
    const getAdvancedModelLabel = () => {
      const menu = findUnifiedPickerMenu();
      const checkedLabel = checkedAdvancedModelRadioText(menu);
      if (checkedLabel) return checkedLabel;
      const opener = findModelSubmenuOpener(menu);
      if (!opener) return '';
      const raw = (opener.textContent ?? '').trim();
      const normalized = normalizeText(pickerNodeLabel(opener));
      const version = versionFromLabel(normalized);
      if (!version) {
        return raw;
      }
      const [major, minor] = version.split('-');
      const suffix = normalized.split(' ').includes('sol') ? ' Sol' : '';
      return 'GPT-' + major + '.' + minor + suffix;
    };
    const isLegacyFlatIntelligencePickerOpen = () => {
      const menu = findUnifiedPickerMenu();
      return Boolean(
        menu &&
          !menu.querySelector?.(ADVANCED_VIEW_SELECTOR) &&
          !findAdvancedToggle(menu),
      );
    };
    // The open pill reads "Select effort". For this layout, read the model back
    // from the owning menu, including a portalled Older models list.
    const modelViewChoice = (menu) => {
      if (!requireModelRow || !menu) return null;
      const visible = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(isVisibleElement);
      const radios = (root) => visible(root, modelRowSelector);
      const marked = menu.querySelector?.('[data-model-picker-view]');
      const modelOpener = findModelSubmenuOpener(menu);
      const openers = visible(menu, SUBMENU_OPENER_SELECTOR).filter(item =>
        item.closest(modelRootSelector) === menu && (isOlderModels(item) || item === modelOpener));
      if (!marked && !openers.length && !radios(menu).length) {
        const toggle = findAdvancedToggle(menu);
        return toggle ? { toggle } : null;
      }
      const top = radios(menu).filter(row => row.closest(modelRootSelector) === menu);
      // A radio beside Power can be a summary. Once the list opens, its toggle can stay visible.
      const simple = menu.querySelector?.('[data-model-picker-view="simple"]');
      const summaryOnly = top.length === 1 && rowState(top[0]) === 'true' &&
        !top[0].closest('[data-model-picker-view="models"], [data-model-picker-view="advanced"]');
      if ((MODEL_STRATEGY !== 'current' || observeModelRow) && simple && !openers.length &&
          (summaryOnly || top.every(row => simple.contains(row)))) {
        const toggle = simple.querySelector('[data-model-picker-view-toggle]');
        if (toggle && isVisibleElement(toggle)) return { toggle };
        return {};
      }
      const exact = row => targetIsGpt6
        ? row.textContent?.trim() === 'GPT-6'
        : namedGpt6Matches(row.textContent);
      const matches = top.filter(exact);
      const observation = rows => {
        const selected = rows.filter(row => rowState(row) === 'true');
        const label = selected.length === 1 ? selected[0].textContent.trim() : '';
        return isGpt6ModelLabel(label) || (targetIsNamedGpt6 && namedGpt6Matches(label)) ? '' : label;
      };
      if (openers.length > 1) return {};
      const rows = [...top];
      const visited = new Set([menu]);
      let opener = openers[0];
      let inspectedOlder = false;
      const inspected = new Set();
      // Follow only owned portals, including Advanced → Model → Older models.
      while (opener) {
        const controlled = opener.getAttribute('aria-controls');
        const submenus = visible(document, modelRootSelector).filter(root =>
          controlled ? root.id === controlled :
            (opener.id && root.getAttribute('aria-labelledby') === opener.id) || opener.contains(root));
        if (submenus.length > 1) return {};
        const child = submenus[0];
        if (!child) {
          if (!matches.length) return { opener, observed: observation(rows) };
          if (opener.getAttribute('aria-expanded') === 'true') return {};
          break;
        }
        if (visited.has(child)) return {};
        visited.add(child);
        inspected.add(opener);
        inspectedOlder ||= isOlderModels(opener);
        const nested = radios(child).filter(row => row.closest(modelRootSelector) === child);
        matches.push(...nested.filter(exact));
        rows.push(...nested);
        const more = visible(child, SUBMENU_OPENER_SELECTOR).filter(item =>
          item.closest(modelRootSelector) === child && isOlderModels(item));
        if (more.length > 1) return {};
        opener = more[0];
      }
      if (!rows.length && !openers.length) {
        const toggle = menu.querySelector('[data-model-picker-view-toggle]');
        if (toggle && isVisibleElement(toggle)) return { toggle };
        return null;
      }
      if (rows.some(row => rowState(row) === 'conflict')) return {};
      if (!matches.length && targetIsGpt6) {
        // Unknown submenu labels can hide an explicit version. Do not guess at Latest.
        for (const root of visited) {
          if (visible(root, SUBMENU_OPENER_SELECTOR).some(item =>
            !inspected.has(item) && !containsPickerWord(pickerNodeLabel(item), EFFORT_WORDS))) return {};
        }
        matches.push(...rows.filter(row => gpt6RadioMatches(row, menu, inspectedOlder)));
      }
      if (matches.length !== 1) return { observed: observation(rows) };
      const row = matches[0];
      const checked = rows.filter(item => rowState(item) === 'true');
      readSimpleBadge(menu);
      const versions = [simpleBadge, getButtonLabel(), clickedTargetOption ? '' : initialButtonLabel];
      const namedConflict = targetIsNamedGpt6 && versions.some(conflictsWithGpt6Target);
      return { row, observed: observation(rows), verified: checked.length === 1 && checked[0] === row &&
        !namedConflict && (!targetIsGpt6 || gpt6RadioMatches(row, menu, inspectedOlder)) };
    };
    const getResolvedLabel = (observedOptionLabel = '') => {
      if (MODEL_STRATEGY === 'current' && findModelButton()?.getAttribute?.('aria-expanded') === 'true') {
        const menu = findVersionMenu();
        const choice = modelViewChoice(menu);
        if (choice?.verified) return choice.row.textContent.trim();
        if (choice?.toggle) {
          readSimpleBadge(menu);
          if (targetIsGpt6 && simpleBadge && gpt6ButtonSelected(simpleBadge)) return 'GPT-6';
          return simpleBadge;
        }
        if (choice) return choice.observed || '';
      }
      if (targetIsNamedGpt6) {
        const checked = findCheckedAdvancedModelRadio();
        if (checked) return (checked.textContent ?? '').trim();
        if (namedGpt6Matches(getButtonLabel())) return getButtonLabel();
        return observedOptionLabel || getComposerModelLabel() || getButtonLabel();
      }
      if (targetIsGpt6) {
        const checkedAdvancedRadio = findCheckedAdvancedModelRadio();
        if (checkedAdvancedRadio) {
          const label = (checkedAdvancedRadio.textContent ?? '').trim();
          // Strict resumes observe this same result without opening the picker.
          if (isGpt6ModelLabel(label) && !gpt6RadioMatches(checkedAdvancedRadio, findUnifiedPickerMenu())) return '';
          return label;
        }
        // Picker closed: the pill ("6 Pro") is the evidence; report the radio's name so callers
        // can compare against the requested target instead of the tier-suffixed pill text.
        if (gpt6ButtonSelected()) return 'GPT-6';
        const currentButtonLabel = getButtonLabel();
        if (currentButtonLabel) return currentButtonLabel;
        // No picker button at all (e.g. the "current" strategy on a page that hides it): fall back
        // to the generic composer/observed label resolution below.
      }
      if (configuredSelectionMatchesTarget()) {
        const variant = getConfiguredVariantLabel();
        const version = formatModelOptionLabel(getConfiguredVersionLabel());
        if (desiredModelVariant === 'sol' && labelHasProWord(normalizeText(variant))) return version;
        return [variant, version].filter(Boolean).join(' ');
      }
      if (advancedModelSignalMatchesTarget()) {
        return getAdvancedModelLabel();
      }
      const composerLabel = getComposerModelLabel();
      const normalizedComposerLabel = normalizeText(composerLabel);
      if (
        desiredVersion &&
        desiredModelVariant &&
        versionFromLabel(normalizedComposerLabel) === desiredVersion &&
        normalizedComposerLabel.split(' ').includes(desiredModelVariant)
      ) {
        if (desiredModelVariant === 'sol' && hasProComposerPill()) return PRIMARY_LABEL;
        return withProPillSignal(composerLabel);
      }
      const buttonLabel = getButtonLabel();
      const normalizedButton = normalizeText(buttonLabel);
      if (
        desiredVersion &&
        desiredModelVariant &&
        versionFromLabel(normalizedButton) === desiredVersion &&
        normalizedButton.split(' ').includes(desiredModelVariant)
      ) {
        if (desiredModelVariant === 'sol' && hasProComposerPill()) return PRIMARY_LABEL;
        return withProPillSignal(buttonLabel);
      }
      const observedLabel = (label) => {
        const formatted = formatModelOptionLabel(label);
        return formatted && !isEffortOnlyLabel(normalizeText(formatted))
          ? withProPillSignal(formatted)
          : '';
      };
      return (
        observedLabel(observedOptionLabel) ||
        observedLabel(composerLabel) ||
        observedLabel(buttonLabel) ||
        (wantsPro && hasProComposerPill() ? 'Pro' : '')
      );
    };
    if (MODEL_STRATEGY === 'current' && !observeModelRow) {
      const currentLabel = getResolvedLabel('') || null;
      return {
        status: 'already-selected',
        label: currentLabel,
      };
    }

    const button = findModelButton();
    if (!button) {
      return { status: 'button-missing' };
    }
    const buttonMatchesTarget = () => {
      if (configuredSelectionMatchesTarget()) return true;
      const normalizedLabel = normalizeText(getButtonLabel());
      if (!normalizedLabel) return false;
      if (wantsThinking && !wantsPro && hasProComposerPill()) return false;
      if (isTargetGpt55VisibleAlias(normalizedLabel)) return true;
      if (
        wantsThinking &&
        desiredVersion === '5-5' &&
        !hasProComposerPill() &&
        isThinkingEffortLabel(normalizedLabel) &&
        (isTargetGpt55VisibleAlias(readComposerModelSignal()) ||
          (isNonProIntelligenceThinkingLabel(normalizedLabel) &&
            isLegacyFlatIntelligencePickerOpen()))
      ) {
        return true;
      }
      if (
        wantsPro &&
        hasProComposerPill() &&
        (normalizedLabel === 'chatgpt' ||
          normalizedLabel === 'extended' ||
          normalizedLabel === 'standard' ||
          normalizedLabel === 'heavy' ||
          normalizedLabel === 'light')
      ) {
        return true;
      }
      if (desiredVersion) {
        if (desiredVersion === '5-6' && !normalizedLabel.includes('5 6')) return false;
        if (desiredVersion === '5-5' && !normalizedLabel.includes('5 5')) return false;
        if (desiredVersion === '5-4' && !normalizedLabel.includes('5 4')) return false;
        if (desiredVersion === '5-3' && !normalizedLabel.includes('5 3')) return false;
        if (desiredVersion === '5-2' && !normalizedLabel.includes('5 2')) return false;
        if (desiredVersion === '5-1' && !normalizedLabel.includes('5 1')) return false;
        if (desiredVersion === '5-0' && !normalizedLabel.includes('5 0')) return false;
      }
      if (desiredModelVariant && !normalizedLabel.includes(desiredModelVariant)) return false;
      if (wantsPro && labelHasLegacyProVersion(normalizedLabel)) return false;
      if (wantsPro && !labelHasProWord(normalizedLabel)) return false;
      if (wantsInstant && !normalizedLabel.includes('instant')) return false;
      if (
        wantsThinking &&
        desiredVersion &&
        versionFromLabel(normalizedLabel) === desiredVersion &&
        !labelHasProWord(normalizedLabel)
      ) {
        return true;
      }
      if (wantsThinking && !normalizedLabel.includes('thinking')) return false;
      // Also reject if button has variants we DON'T want
      if (
        !wantsPro &&
        normalizedLabel.includes(' pro') &&
        !(desiredModelVariant === 'sol' && hasProComposerPill())
      ) return false;
      if (!wantsInstant && normalizedLabel.includes('instant')) return false;
      if (!wantsThinking && normalizedLabel.includes('thinking')) return false;
      return true;
    };
    const buttonHasGenericLabel = () => {
      const normalizedLabel = normalizeText(getButtonLabel());
      return !normalizedLabel || normalizedLabel === 'chatgpt';
    };
    const composerSignalMatchesTarget = () => {
      const signal = readComposerModelSignal();
      if (!signal) {
        return COMPOSER_SIGNAL_ALLOW_BLANK;
      }
      if (wantsPro && labelHasLegacyProVersion(signal)) {
        return false;
      }
      if (COMPOSER_SIGNAL_EXCLUDES.some((token) =>
        token &&
        signal.includes(token) &&
        !(token === 'pro' && desiredModelVariant === 'sol' && hasProComposerPill())
      )) {
        return false;
      }
      if (COMPOSER_SIGNAL_INCLUDES.length === 0) {
        return true;
      }
      return COMPOSER_SIGNAL_INCLUDES.some((token) => token && signal.includes(token));
    };
    const activeSelectionMatchesTarget = () => {
      if (advancedModelSignalMatchesTarget()) {
        return true;
      }
      if (buttonMatchesTarget()) {
        return true;
      }
      if (!buttonHasGenericLabel()) {
        return false;
      }
      return composerSignalMatchesTarget();
    };
    const selectionStateChanged = (previousButtonLabel, previousComposerSignal) => {
      const currentButtonLabel = normalizeText(getButtonLabel());
      const currentComposerSignal = readComposerModelSignal();
      if (
        currentButtonLabel &&
        currentButtonLabel !== previousButtonLabel &&
        !buttonHasGenericLabel()
      ) {
        return true;
      }
      return currentComposerSignal !== previousComposerSignal;
    };

    // Default can display the exact same model and effort as an explicit selection.
    if (!requireModelRow && activeSelectionMatchesTarget()) {
      return { status: 'already-selected', label: getResolvedLabel() };
    }

    let lastPointerClick = 0;
    const pointerClick = () => {
      const trigger = findModelButton();
      if (requireModelRow && trigger?.getAttribute?.('data-testid') === 'model-switcher-dropdown-button' &&
          trigger.getAttribute('aria-expanded') !== 'true') {
        legacyTrigger = trigger;
        priorMenus = new Set(Array.from(document.querySelectorAll(modelRootSelector)).filter(isVisibleElement));
        openedMenu = null;
      }
      if (dispatchClickSequence(trigger)) {
        lastPointerClick = performance.now();
      }
    };

    const getOptionLabel = (node) => node?.textContent?.trim() ?? '';
    const isDetachedProEffortMenu = (menu) => {
      const text = normalizeText(menu?.textContent ?? '');
      return (
        menu?.getAttribute?.('data-testid') !== 'composer-intelligence-picker-content' &&
        text.includes('pro standard') &&
        text.includes('pro extended')
      );
    };
    const isNestedEffortControl = (node, menu) =>
      node instanceof HTMLElement &&
      (node.getAttribute('data-model-picker-thinking-effort-action') === 'true' ||
        node.getAttribute('data-composer-intelligence-pro-effort-action') === 'true' ||
        Boolean(node.closest('[data-model-picker-thinking-effort-action="true"]')) ||
        Boolean(node.closest('[data-composer-intelligence-pro-effort-action="true"]')) ||
        (isUnifiedPickerMenu(menu) && isSubmenuOpener(node) &&
          containsPickerWord(pickerNodeLabel(node), EFFORT_WORDS)) ||
        isDetachedProEffortMenu(menu));
    const optionIsSelected = (node) => {
      if (!(node instanceof HTMLElement)) {
        return false;
      }
      const ariaChecked = node.getAttribute('aria-checked');
      const ariaSelected = node.getAttribute('aria-selected');
      const ariaCurrent = node.getAttribute('aria-current');
      const dataSelected = node.getAttribute('data-selected');
      const dataState = (node.getAttribute('data-state') ?? '').toLowerCase();
      const selectedStates = ['checked', 'selected', 'on', 'true'];
      if (ariaChecked === 'true' || ariaSelected === 'true' || ariaCurrent === 'true') {
        return true;
      }
      if (dataSelected === 'true' || selectedStates.includes(dataState)) {
        return true;
      }
      return false;
    };

    const scoreOption = (normalizedText, testid, node, menu) => {
      if (!normalizedText && !testid) {
        return 0;
      }
      let score = 0;
      const normalizedTestId = (testid ?? '').toLowerCase();
      const candidateTextVersion = versionFromLabel(normalizedText);
      const candidateIsVersionSubmenuTrigger = Boolean(
        candidateTextVersion && node?.getAttribute?.('aria-haspopup') === 'menu'
      );
      const candidateIsVersionCombobox =
        node?.getAttribute?.('role') === 'combobox' &&
        node?.getAttribute?.('aria-labelledby') === 'model-selection-label';
      if (candidateIsVersionCombobox && candidateTextVersion === desiredVersion) {
        return 0;
      }
      const candidateOpensConfiguration =
        Boolean(desiredVersion) &&
        desiredVersion !== '5-5' &&
        (normalizedTestId === 'model-configure-modal' ||
          (candidateIsVersionCombobox && node?.getAttribute?.('aria-expanded') !== 'true'));
      const candidateIsConfiguredVersionNavigation =
        Boolean(getConfigurationDialog()) &&
        candidateTextVersion === desiredVersion &&
        (node?.getAttribute?.('role') === 'option' ||
          node?.getAttribute?.('role') === 'menuitemradio');
      if (
        desiredModelVariant &&
        !normalizedText.includes(desiredModelVariant) &&
        !candidateIsVersionSubmenuTrigger &&
        !candidateOpensConfiguration &&
        !candidateIsConfiguredVersionNavigation
      ) {
        return 0;
      }
      if (candidateOpensConfiguration) {
        return 2000;
      }
      let exactTestIdMatch = false;
      if (normalizedTestId) {
        if (desiredVersion) {
          // data-testid strings have been observed with both dotted and dashed versions (e.g. gpt-5.2-pro vs gpt-5-2-pro).
          const has56 =
            normalizedTestId.includes('5-6') ||
            normalizedTestId.includes('5.6') ||
            normalizedTestId.includes('gpt-5-6') ||
            normalizedTestId.includes('gpt-5.6') ||
            normalizedTestId.includes('gpt56');
          const has52 =
            normalizedTestId.includes('5-2') ||
            normalizedTestId.includes('5.2') ||
            normalizedTestId.includes('gpt-5-2') ||
            normalizedTestId.includes('gpt-5.2') ||
            normalizedTestId.includes('gpt52');
          const has55 =
            normalizedTestId.includes('5-5') ||
            normalizedTestId.includes('5.5') ||
            normalizedTestId.includes('gpt-5-5') ||
            normalizedTestId.includes('gpt-5.5') ||
            normalizedTestId.includes('gpt55');
          const has54 =
            normalizedTestId.includes('5-4') ||
            normalizedTestId.includes('5.4') ||
            normalizedTestId.includes('gpt-5-4') ||
            normalizedTestId.includes('gpt-5.4') ||
            normalizedTestId.includes('gpt54');
          const has53 =
            normalizedTestId.includes('5-3') ||
            normalizedTestId.includes('5.3') ||
            normalizedTestId.includes('gpt-5-3') ||
            normalizedTestId.includes('gpt-5.3') ||
            normalizedTestId.includes('gpt53');
          const has51 =
            normalizedTestId.includes('5-1') ||
            normalizedTestId.includes('5.1') ||
            normalizedTestId.includes('gpt-5-1') ||
            normalizedTestId.includes('gpt-5.1') ||
            normalizedTestId.includes('gpt51');
          const has50 =
            normalizedTestId.includes('5-0') ||
            normalizedTestId.includes('5.0') ||
            normalizedTestId.includes('gpt-5-0') ||
            normalizedTestId.includes('gpt-5.0') ||
            normalizedTestId.includes('gpt50');
          const candidateVersion = has56
            ? '5-6'
            : has55
              ? '5-5'
            : has54
              ? '5-4'
              : has53
                ? '5-3'
                : has52
                  ? '5-2'
                  : has51
                    ? '5-1'
                    : has50
                      ? '5-0'
                      : null;
          // If a candidate advertises a different version, ignore it entirely.
          if (candidateVersion && candidateVersion !== desiredVersion) {
            return 0;
          }
          // When targeting an explicit version, avoid selecting submenu wrappers that can contain legacy models.
          if (normalizedTestId.includes('submenu') && candidateVersion === null) {
            return 0;
          }
        }
        // Exact testid matches take priority over substring matches
        const exactMatch = TEST_IDS.find((id) => id && normalizedTestId === id);
        if (exactMatch) {
          exactTestIdMatch = true;
          score += 1500;
          if (exactMatch.startsWith('model-switcher-')) score += 200;
        } else {
          const matches = TEST_IDS.filter((id) => id && normalizedTestId.includes(id));
          if (matches.length > 0) {
            // Prefer the most specific match (longest token) instead of treating any hit as equal.
            // This prevents generic tokens (e.g. "pro") from outweighing version-specific targets.
            const best = matches.reduce((acc, token) => (token.length > acc.length ? token : acc), '');
            score += 200 + Math.min(900, best.length * 25);
            if (best.startsWith('model-switcher-')) score += 120;
            if (best.includes('gpt-')) score += 60;
          }
        }
      }
      const candidateGpt55VisibleAlias = isTargetGpt55VisibleAlias(normalizedText);
      const candidateIsNonProThinkingEffort =
        isNonProIntelligenceThinkingLabel(normalizedText) && !normalizedTestId.includes('pro');
      const hasActiveProPill = hasProComposerPill();
      const candidateIsNonProGpt55Thinking =
        wantsThinking && desiredVersion === '5-5' && candidateIsNonProThinkingEffort;
      const candidateClearsProForThinking =
        wantsThinking && !wantsPro && hasActiveProPill && candidateIsNonProThinkingEffort;
      const candidateOpensVersionSubmenu =
        (desiredVersion === '5-6' && candidateIsVersionSubmenuTrigger) ||
        (wantsThinking &&
          desiredVersion !== '5-5' &&
          normalizedText === 'gpt 5 5' &&
          !normalizedTestId.includes('pro'));
      const candidateSelectsDesiredVersion =
        Boolean(desiredVersion) && candidateTextVersion === desiredVersion;
      if (
        desiredVersion &&
        candidateTextVersion &&
        candidateTextVersion !== desiredVersion &&
        !candidateOpensVersionSubmenu
      ) {
        return 0;
      }
      const candidateIsGpt55ThinkingFamily =
        wantsThinking &&
        desiredVersion === '5-5' &&
        (normalizedText === 'gpt 5 5' ||
          normalizedText === '5 5' ||
          normalizedTestId.includes('gpt-5-5') ||
          normalizedTestId.includes('gpt-5.5') ||
          normalizedTestId.includes('gpt55'));
      const candidateHasThinking =
        normalizedText.includes('thinking') ||
        normalizedTestId.includes('thinking') ||
        candidateIsNonProGpt55Thinking ||
        candidateClearsProForThinking ||
        candidateOpensVersionSubmenu ||
        candidateIsGpt55ThinkingFamily ||
        (wantsThinking && desiredVersion && (exactTestIdMatch || candidateSelectsDesiredVersion));
      const candidateHasLegacyProVersion = labelHasLegacyProVersion(normalizedText);
      const candidateHasPro =
        labelHasProWord(normalizedText) ||
        normalizedText.includes('proresearch') ||
        normalizedTestId.includes('pro');
      const candidateHasInstant =
        normalizedText.includes('instant') || normalizedTestId.includes('instant');
      const candidateSelectsConfiguredVersion =
        Boolean(getConfigurationDialog()) &&
        candidateSelectsDesiredVersion &&
        (node?.getAttribute?.('role') === 'option' ||
          node?.getAttribute?.('role') === 'menuitemradio');
      const candidateOpensInstantSubmenu =
        wantsInstant &&
        candidateSelectsDesiredVersion &&
        !candidateHasInstant &&
        (normalizedTestId.includes('submenu') ||
          node?.getAttribute?.('aria-haspopup') === 'menu' ||
          node?.getAttribute?.('data-has-submenu') !== null);
      if (wantsPro && candidateHasThinking) return 0;
      if (desiredModelVariant === 'sol' && candidateHasPro) return 0;
      if (wantsPro && candidateHasLegacyProVersion && !candidateSelectsDesiredVersion) return 0;
      if (wantsPro && !candidateHasPro && !candidateSelectsDesiredVersion) return 0;
      if (
        wantsInstant &&
        !candidateHasInstant &&
        !candidateOpensInstantSubmenu &&
        !candidateSelectsConfiguredVersion
      ) return 0;
      if (wantsThinking && candidateHasPro) return 0;
      if (wantsThinking && !candidateHasThinking && !candidateSelectsDesiredVersion) return 0;
      if (desiredVersion === '5-5' && normalizedText && !candidateGpt55VisibleAlias) {
        const candidateHasVersion =
          normalizedText.includes('5 5') ||
          normalizedText.includes('gpt55') ||
          normalizedText.includes('gpt 5 5');
        const versionLikeLabel = /(?:^|\\s)5\\s+[0-9](?:\\s|$)/.test(normalizedText) || normalizedText.includes('gpt');
        if (versionLikeLabel && !candidateHasVersion) {
          return 0;
        }
      }
      if (candidateGpt55VisibleAlias) {
        score += 900;
      }
      if (wantsPro && candidateHasPro && !candidateSelectsDesiredVersion) {
        score += 900;
      }
      if (wantsInstant && candidateHasInstant && !candidateSelectsDesiredVersion) {
        score += 900;
      }
      if (
        wantsThinking &&
        candidateHasThinking &&
        !candidateSelectsDesiredVersion &&
        !candidateOpensVersionSubmenu
      ) {
        score += 900;
      }
      if (candidateIsNonProGpt55Thinking) {
        score += scoreNonProGpt55ThinkingLabel(normalizedText);
      }
      if (candidateClearsProForThinking) {
        score += scoreNonProGpt55ThinkingLabel(normalizedText) + 600;
      }
      if (
        desiredVersion &&
        candidateTextVersion === desiredVersion &&
        !candidateOpensInstantSubmenu &&
        !(wantsThinking && desiredVersion === '5-5' && normalizedText === 'gpt 5 5')
      ) {
        score += 1200;
      }
      if (candidateOpensInstantSubmenu) {
        score += 300;
      }
      if (candidateOpensVersionSubmenu) {
        score += 500;
      }
      if (candidateIsGpt55ThinkingFamily) {
        score += 260;
      }
      if (normalizedText && normalizedTarget) {
        if (normalizedText === normalizedTarget) {
          score += 500;
        } else if (normalizedText.startsWith(normalizedTarget)) {
          score += 420;
        } else if (normalizedText.includes(normalizedTarget)) {
          score += 380;
        }
      }
      for (const token of normalizedTokens) {
        // Reward partial matches to the expanded label/token set.
        if (token && normalizedText.includes(token)) {
          const tokenWeight = Math.min(120, Math.max(10, token.length * 4));
          score += tokenWeight;
        }
      }
      if (targetWords.length > 1) {
        let missing = 0;
        for (const word of targetWords) {
          if (!normalizedText.includes(word)) {
            missing += 1;
          }
        }
        score -= missing * 12;
      }
      // If the caller didn't explicitly ask for Pro, prefer non-Pro options when both exist.
      if (wantsPro) {
        if (!labelHasProWord(normalizedText)) {
          score -= 80;
        }
      } else if (labelHasProWord(normalizedText)) {
        score -= 40;
      }
      // Similarly for Thinking variant
      if (wantsThinking) {
        if (
          !candidateIsGpt55ThinkingFamily &&
          !candidateIsNonProGpt55Thinking &&
          !candidateClearsProForThinking &&
          !candidateOpensVersionSubmenu &&
          !normalizedText.includes('thinking') &&
          !normalizedTestId.includes('thinking')
        ) {
          score -= 80;
        }
      } else if (normalizedText.includes('thinking') || normalizedTestId.includes('thinking')) {
        score -= 40;
      }
      // Similarly for Instant variant
      if (wantsInstant) {
        if (!normalizedText.includes('instant') && !normalizedTestId.includes('instant')) {
          score -= 80;
        }
      } else if (normalizedText.includes('instant') || normalizedTestId.includes('instant')) {
        score -= 40;
      }
      return Math.max(score, 0);
    };

    const hasModelSwitcherItem = (node) =>
      Boolean(node?.querySelector?.('[data-testid^="model-switcher-"]'));
    const hasModelLikeMenuText = (node) => {
      const text = normalizeText(node?.textContent ?? '');
      return (
        text.includes('instant') ||
        text.includes('thinking') ||
        labelHasProWord(text) ||
        text.includes('5 5') ||
        text.includes('5 4') ||
        text.includes('5 2') ||
        text.includes('gpt 5') ||
        text.includes('gpt5')
      );
    };
    const queryPickerMenus = () => {
      const menus = Array.from(document.querySelectorAll(${menuContainerLiteral}));
      const pickerMenus = menus.filter(hasModelSwitcherItem);
      if (pickerMenus.length === 0) return menus;
      const textFallbackMenus = menus.filter(
        (menu) => !pickerMenus.includes(menu) && hasModelLikeMenuText(menu),
      );
      return pickerMenus.concat(textFallbackMenus);
    };
    const isSubmenuOption = (node, testid) =>
      (testid ?? '').toLowerCase().includes('submenu') ||
      (testid ?? '').toLowerCase() === 'model-configure-modal' ||
      (node?.getAttribute?.('role') === 'combobox' &&
        node?.getAttribute?.('aria-labelledby') === 'model-selection-label') ||
      node?.getAttribute?.('aria-haspopup') === 'menu' ||
      node?.getAttribute?.('data-has-submenu') !== null;
    const canTrustSelectedOption = (node, normalizedText, testid) => {
      if (!optionIsSelected(node)) return false;
      if (getConfigurationDialog() && !configuredSelectionMatchesTarget()) return false;
      const optionVersion = versionFromLabel(normalizedText) ?? versionFromTestId(testid);
      if (desiredVersion && optionVersion !== desiredVersion) return false;
      if (desiredModelVariant && !normalizedText.includes(desiredModelVariant)) return false;
      if (
        desiredModelVariant === 'sol' &&
        (labelHasProWord(normalizedText) || normalizeText(testid ?? '').includes('pro'))
      ) return false;
      if (desiredVersion === '5-6') return true;
      const currentButtonLabel = normalizeText(getButtonLabel());
      return !labelHasProWord(currentButtonLabel) && !hasProComposerPill();
    };
    const openedSubmenuKeys = new Set();
    const submenuKey = (normalizedText, testid) =>
      normalizeText(testid ?? '') + '|' + normalizedText;

    const findBestOption = () => {
      // Walk through every menu item and keep whichever earns the highest score.
      let bestMatch = null;
      const menus = queryPickerMenus();
      for (const menu of menus) {
        const buttons = Array.from(menu.querySelectorAll(${menuItemLiteral}));
        for (const option of buttons) {
          if (!isVisibleElement(option)) {
            continue;
          }
          if (isNestedEffortControl(option, menu)) {
            continue;
          }
          const text = option.textContent ?? '';
          const normalizedText = normalizeText(text);
          const testid = option.getAttribute('data-testid') ?? '';
          const optionSubmenuKey = submenuKey(normalizedText, testid);
          if (isSubmenuOption(option, testid) && openedSubmenuKeys.has(optionSubmenuKey)) {
            continue;
          }
          let score = scoreOption(normalizedText, testid, option, menu);
          if (score <= 0) {
            continue;
          }
          if (canTrustSelectedOption(option, normalizedText, testid)) {
            score += 1000;
          }
          const label = getOptionLabel(option);
          if (!bestMatch || score > bestMatch.score) {
            bestMatch = {
              node: option,
              label,
              score,
              testid,
              normalizedText,
              submenuKey: optionSubmenuKey,
            };
          }
        }
      }
      return bestMatch;
    };
    const waitForTargetSelection = (previousButtonLabel, previousComposerSignal) => new Promise((resolve) => {
      const waitStart = performance.now();
      const check = () => {
        if (activeSelectionMatchesTarget()) {
          resolve('target');
          return;
        }
        const currentButtonLabel = normalizeText(getButtonLabel());
        if (
          wantsInstant &&
          desiredVersion === '5-5' &&
          currentButtonLabel === 'instant' &&
          currentButtonLabel !== previousButtonLabel
        ) {
          resolve('target');
          return;
        }
        if (selectionStateChanged(previousButtonLabel, previousComposerSignal)) {
          resolve('changed');
          return;
        }
        if (performance.now() - waitStart > SETTLE_WAIT_MS) {
          resolve('timeout');
          return;
        }
        setTimeout(check, 100);
      };
      check();
    });
    const dispatchHoverSequence = (target) => {
      if (!target || !(target instanceof EventTarget)) return false;
      const rect = target.getBoundingClientRect?.();
      const clientX = rect ? rect.x + rect.width / 2 : 0;
      const clientY = rect ? rect.y + rect.height / 2 : 0;
      const types = ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove'];
      for (const type of types) {
        try {
          const common = { bubbles: true, cancelable: true, view: window, clientX, clientY };
          const event =
            type.startsWith('pointer') && 'PointerEvent' in window
              ? new PointerEvent(type, { ...common, pointerId: 1, pointerType: 'mouse' })
              : new MouseEvent(type, common);
          target.dispatchEvent(event);
        } catch {}
      }
      try {
        target.focus?.();
      } catch {}
      return true;
    };
    const openSubmenuOption = (node) => {
      dispatchHoverSequence(node);
      dispatchClickSequence(node);
    };
    const descendIntoAdvancedModelPicker = () => {
      const parentMenu = findUnifiedPickerMenu();
      if (!parentMenu) return 'unavailable';

      const opener = findModelSubmenuOpener(parentMenu);
      if (opener) {
        if (advancedModelSignalMatchesTarget(parentMenu)) {
          return 'already-selected';
        }
        const key = submenuKey(
          normalizeText(opener.textContent ?? ''),
          opener.getAttribute?.('data-testid') ?? '',
        );
        openedSubmenuKeys.add(key);
        if (opener.getAttribute?.('aria-expanded') !== 'true') {
          openSubmenuOption(opener);
        }
        return 'opened';
      }

      const advancedToggle = findAdvancedToggle(parentMenu);
      if (!advancedToggle) return 'unavailable';
      if (advancedToggle.getAttribute?.('aria-expanded') !== 'true') {
        dispatchClickSequence(advancedToggle);
      }
      return 'expanded';
    };

    return new Promise((resolve) => {
      const start = performance.now();
      const detectTemporaryChat = () => {
        try {
          const url = new URL(window.location.href);
          const flag = (url.searchParams.get('temporary-chat') ?? '').toLowerCase();
          if (flag === 'true' || flag === '1' || flag === 'yes') return true;
        } catch {}
        const title = (document.title || '').toLowerCase();
        if (title.includes('temporary chat')) return true;
        const body = (document.body?.innerText || '').toLowerCase();
        return body.includes('temporary chat');
      };
      const collectAvailableOptions = () => {
        const menuRoots = queryPickerMenus();
        const nodes = menuRoots.flatMap((root) => Array.from(root.querySelectorAll(${menuItemLiteral})));
        const labels = nodes
          .map((node) => (node?.textContent ?? '').trim())
          .filter(Boolean)
          .filter((label, index, arr) => arr.indexOf(label) === index);
        return labels.slice(0, 12);
      };
      let inModelView = false;
      const ensureMenuOpen = () => {
        const menuOpen = inModelView ? Boolean(findVersionMenu()) : queryPickerMenus().length > 0;
        if (!menuOpen && performance.now() - lastPointerClick > REOPEN_INTERVAL_MS) {
          pointerClick();
        }
      };

      const openDelay = () => new Promise((r) => setTimeout(r, INITIAL_WAIT_MS));
      const openPicker = async () => {
        // An already-open, unlinked legacy menu has no ownership evidence yet.
        if (requireModelRow && button.getAttribute?.('data-testid') === 'model-switcher-dropdown-button' &&
            button.getAttribute('aria-expanded') === 'true' && !button.getAttribute('aria-controls') && !findVersionMenu()) {
          pointerClick();
          await openDelay();
        }
        if (button.getAttribute?.('aria-expanded') !== 'true') pointerClick();
        await openDelay();
      };
      const finishSelection = async (status, label) => {
        closeMenu();
        // The open trigger can hide a version mismatch behind "Select effort".
        if (requireModelRow) {
          await openDelay();
          if (conflictsWithGpt6Target(getButtonLabel())) {
            resolve({ status: 'option-not-found' });
            return;
          }
        }
        resolve({ status, label });
      };
      let initialized = false;
      const attempt = async () => {
        if (performance.now() - start > MAX_WAIT_MS) {
          if (requireModelRow && button.getAttribute?.('aria-expanded') === 'true') closeMenu();
          resolve({
            status: 'option-not-found',
            hint: { temporaryChat: detectTemporaryChat(), availableOptions: collectAvailableOptions() },
          });
          return;
        }
        if (!initialized) {
          initialized = true;
          await openPicker();
        }
        ensureMenuOpen();
        const choice = modelViewChoice(findVersionMenu());
        // A delayed model list must never fall through to fuzzy menu, badge or dialog matching.
        // A strict resume may open the list but cannot click a model.
        if (requireModelRow) {
          if (choice && !choice.toggle) inModelView = true;
          if (choice?.verified) {
            return finishSelection(clickedTargetOption ? 'switched' : 'already-selected', getOptionLabel(choice.row));
          }
          if (choice?.opener && choice.opener.getAttribute('aria-expanded') !== 'true') {
            openSubmenuOption(choice.opener);
          } else if (choice?.toggle) {
            // The model list replaces the simple view and its version badge.
            readSimpleBadge(findUnifiedPickerMenu());
            if (choice.toggle.getAttribute('aria-expanded') !== 'true') dispatchClickSequence(choice.toggle);
          } else if (observeModelRow && choice && !choice.opener) {
            closeMenu();
            resolve({ status: 'option-not-found' });
            return;
          } else if (!observeModelRow && choice?.row && !clickedTargetOption && rowState(choice.row) === 'false') {
            clickedTargetOption = true;
            simpleBadge = '';
            dispatchClickSequence(choice.row);
          }
          setTimeout(attempt, REOPEN_INTERVAL_MS / 2);
          return;
        }
        const match = findBestOption();
        if (match) {
          if (
            activeSelectionMatchesTarget() ||
            canTrustSelectedOption(match.node, match.normalizedText, match.testid)
          ) {
            return finishSelection(clickedTargetOption ? 'switched' : 'already-selected', getResolvedLabel(match.label));
          }
          const previousButtonLabel = normalizeText(getButtonLabel());
          const previousComposerSignal = readComposerModelSignal();
          // Submenus (e.g. "Legacy models") need a second pass to pick the actual model option.
          // Keep scanning once the submenu opens instead of treating the submenu click as a final switch.
          const isSubmenu = isSubmenuOption(match.node, match.testid);
          if (isSubmenu) {
            openedSubmenuKeys.add(match.submenuKey);
            openSubmenuOption(match.node);
            setTimeout(attempt, REOPEN_INTERVAL_MS / 2);
            return;
          }
          clickedTargetOption = true;
          dispatchClickSequence(match.node);
          // Wait for the selected model signal to settle before reopening the picker.
          waitForTargetSelection(previousButtonLabel, previousComposerSignal).then((selectionSettled) => {
            if (selectionSettled === 'target') {
              return finishSelection('switched', getResolvedLabel(match.label));
            }
            attempt();
          });
          return;
        }
        const advancedState = descendIntoAdvancedModelPicker();
        if (advancedState === 'already-selected') {
          return finishSelection('already-selected', getResolvedLabel());
        }
        if (advancedState === 'expanded' || advancedState === 'opened') {
          setTimeout(attempt, REOPEN_INTERVAL_MS / 2);
          return;
        }
        if (performance.now() - start > MAX_WAIT_MS) {
          resolve({
            status: 'option-not-found',
            hint: { temporaryChat: detectTemporaryChat(), availableOptions: collectAvailableOptions() },
          });
          return;
        }
        setTimeout(attempt, REOPEN_INTERVAL_MS / 2);
      };
      attempt();
    });
  })()`;
}

export function buildModelMatchersLiteralForTest(targetModel: string) {
  return buildModelMatchersLiteral(targetModel);
}

type ComposerSignalMatchers = {
  includesAny: string[];
  excludesAny: string[];
  allowBlank: boolean;
};

function buildComposerSignalMatchers(targetModel: string): ComposerSignalMatchers {
  const normalized = targetModel
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.includes("5 6")) {
    return { includesAny: ["5 6 sol"], excludesAny: ["pro"], allowBlank: false };
  }
  if (normalized.includes("pro")) {
    return { includesAny: ["pro"], excludesAny: ["thinking"], allowBlank: false };
  }
  if (normalized.includes("thinking")) {
    return { includesAny: ["thinking"], excludesAny: ["pro"], allowBlank: false };
  }
  if (normalized.includes("instant")) {
    return { includesAny: ["instant"], excludesAny: ["thinking", "pro"], allowBlank: false };
  }
  return { includesAny: [], excludesAny: ["thinking", "pro"], allowBlank: true };
}

export function buildComposerSignalMatchersForTest(targetModel: string): ComposerSignalMatchers {
  return buildComposerSignalMatchers(targetModel);
}

function buildModelMatchersLiteral(targetModel: string): {
  labelTokens: string[];
  testIdTokens: string[];
} {
  const base = targetModel.trim().toLowerCase();
  const labelTokens = new Set<string>();
  const testIdTokens = new Set<string>();

  const push = (value: string | null | undefined, set: Set<string>) => {
    const normalized = value?.trim();
    if (normalized) {
      set.add(normalized);
    }
  };

  push(base, labelTokens);
  push(base.replace(/\s+/g, " "), labelTokens);
  const collapsed = base.replace(/\s+/g, "");
  push(collapsed, labelTokens);
  const dotless = base.replace(/[.]/g, "");
  push(dotless, labelTokens);
  push(`chatgpt ${base}`, labelTokens);
  push(`chatgpt ${dotless}`, labelTokens);
  push(`gpt ${base}`, labelTokens);
  push(`gpt ${dotless}`, labelTokens);
  // Numeric variations (5.6 <-> 56 <-> gpt-5-6)
  if (base.includes("5.6") || base.includes("5-6") || base.includes("56")) {
    push("5.6", labelTokens);
    push("gpt-5.6", labelTokens);
    push("gpt5.6", labelTokens);
    push("gpt-5-6", labelTokens);
    push("gpt5-6", labelTokens);
    push("gpt56", labelTokens);
    push("gpt-5.6 sol", labelTokens);
    push("chatgpt 5.6", labelTokens);
    testIdTokens.add("model-switcher-gpt-5-6");
    testIdTokens.add("gpt-5-6");
    testIdTokens.add("gpt5-6");
    testIdTokens.add("gpt56");
  }
  if (base === "gpt-6" || base === "latest") {
    // Canonical GPT-6 name and exact legacy Latest labels.
    push("gpt-6", labelTokens);
    push("latest", labelTokens);
    push("最新", labelTokens);
    push("최신", labelTokens);
  }
  // Numeric variations (5.5 <-> 55 <-> gpt-5-5)
  if (base.includes("5.5") || base.includes("5-5") || base.includes("55")) {
    push("5.5", labelTokens);
    push("gpt-5.5", labelTokens);
    push("gpt5.5", labelTokens);
    push("gpt-5-5", labelTokens);
    push("gpt5-5", labelTokens);
    push("gpt55", labelTokens);
    push("chatgpt 5.5", labelTokens);
    if (base.includes("thinking")) {
      push("thinking heavy", labelTokens);
      push("heavy thinking", labelTokens);
      testIdTokens.add("model-switcher-gpt-5-5-thinking");
      testIdTokens.add("gpt-5-5-thinking");
      testIdTokens.add("gpt-5.5-thinking");
    }
    if (base.includes("instant")) {
      push("instant", labelTokens);
      testIdTokens.add("model-switcher-gpt-5-5-instant");
      testIdTokens.add("gpt-5-5-instant");
      testIdTokens.add("gpt-5.5-instant");
    }
    if (!base.includes("pro") && !base.includes("thinking") && !base.includes("instant")) {
      testIdTokens.add("model-switcher-gpt-5-5");
    }
    testIdTokens.add("gpt-5-5");
    testIdTokens.add("gpt5-5");
    testIdTokens.add("gpt55");
  }
  // Numeric variations (5.4 ↔ 54 ↔ gpt-5-4)
  if (base.includes("5.4") || base.includes("5-4") || base.includes("54")) {
    push("5.4", labelTokens);
    push("gpt-5.4", labelTokens);
    push("gpt5.4", labelTokens);
    push("gpt-5-4", labelTokens);
    push("gpt5-4", labelTokens);
    push("gpt54", labelTokens);
    push("chatgpt 5.4", labelTokens);
    if (!base.includes("pro")) {
      testIdTokens.add("model-switcher-gpt-5-4");
    }
    testIdTokens.add("gpt-5-4");
    testIdTokens.add("gpt5-4");
    testIdTokens.add("gpt54");
  }
  // Numeric variations (5.3 ↔ 53 ↔ gpt-5-3)
  if (base.includes("5.3") || base.includes("5-3") || base.includes("53")) {
    push("5.3", labelTokens);
    push("gpt-5.3", labelTokens);
    push("gpt5.3", labelTokens);
    push("gpt-5-3", labelTokens);
    push("gpt5-3", labelTokens);
    push("gpt53", labelTokens);
    push("chatgpt 5.3", labelTokens);
    if (base.includes("thinking")) {
      push("thinking", labelTokens);
      testIdTokens.add("model-switcher-gpt-5-3-thinking");
      testIdTokens.add("gpt-5-3-thinking");
      testIdTokens.add("gpt-5.3-thinking");
    }
    if (base.includes("instant")) {
      push("instant", labelTokens);
      testIdTokens.add("model-switcher-gpt-5-3-instant");
      testIdTokens.add("gpt-5-3-instant");
      testIdTokens.add("gpt-5.3-instant");
    }
    if (!base.includes("pro") && !base.includes("thinking") && !base.includes("instant")) {
      testIdTokens.add("model-switcher-gpt-5-3");
    }
    testIdTokens.add("gpt-5-3");
    testIdTokens.add("gpt5-3");
    testIdTokens.add("gpt53");
  }
  // Numeric variations (5.1 ↔ 51 ↔ gpt-5-1)
  if (base.includes("5.1") || base.includes("5-1") || base.includes("51")) {
    push("5.1", labelTokens);
    push("gpt-5.1", labelTokens);
    push("gpt5.1", labelTokens);
    push("gpt-5-1", labelTokens);
    push("gpt5-1", labelTokens);
    push("gpt51", labelTokens);
    push("chatgpt 5.1", labelTokens);
    testIdTokens.add("gpt-5-1");
    testIdTokens.add("gpt5-1");
    testIdTokens.add("gpt51");
  }
  // Numeric variations (5.0 ↔ 50 ↔ gpt-5-0)
  if (base.includes("5.0") || base.includes("5-0") || base.includes("50")) {
    push("5.0", labelTokens);
    push("gpt-5.0", labelTokens);
    push("gpt5.0", labelTokens);
    push("gpt-5-0", labelTokens);
    push("gpt5-0", labelTokens);
    push("gpt50", labelTokens);
    push("chatgpt 5.0", labelTokens);
    testIdTokens.add("gpt-5-0");
    testIdTokens.add("gpt5-0");
    testIdTokens.add("gpt50");
  }
  // Numeric variations (5.2 ↔ 52 ↔ gpt-5-2)
  if (base.includes("5.2") || base.includes("5-2") || base.includes("52")) {
    push("5.2", labelTokens);
    push("gpt-5.2", labelTokens);
    push("gpt5.2", labelTokens);
    push("gpt-5-2", labelTokens);
    push("gpt5-2", labelTokens);
    push("gpt52", labelTokens);
    push("chatgpt 5.2", labelTokens);
    // Thinking variant: explicit testid for "Thinking" picker option
    if (base.includes("thinking")) {
      push("thinking", labelTokens);
      testIdTokens.add("model-switcher-gpt-5-2-thinking");
      testIdTokens.add("gpt-5-2-thinking");
      testIdTokens.add("gpt-5.2-thinking");
    }
    // Instant variant: explicit testid for "Instant" picker option
    if (base.includes("instant")) {
      push("instant", labelTokens);
      testIdTokens.add("model-switcher-gpt-5-2-instant");
      testIdTokens.add("gpt-5-2-instant");
      testIdTokens.add("gpt-5.2-instant");
    }
    // Base 5.2 testids (for "Auto" mode when no suffix specified)
    if (!base.includes("thinking") && !base.includes("instant") && !base.includes("pro")) {
      testIdTokens.add("model-switcher-gpt-5-2");
    }
    testIdTokens.add("gpt-5-2");
    testIdTokens.add("gpt5-2");
    testIdTokens.add("gpt52");
  }
  // Pro / research variants
  if (base.includes("pro")) {
    push("proresearch", labelTokens);
    push("research grade", labelTokens);
    push("advanced reasoning", labelTokens);
    if (base.includes("5.5") || base.includes("5-5") || base.includes("55")) {
      push("pro extended", labelTokens);
      push("extended pro", labelTokens);
      testIdTokens.add("gpt-5.5-pro");
      testIdTokens.add("gpt-5-5-pro");
      testIdTokens.add("gpt55pro");
    }
    if (base.includes("5.4") || base.includes("5-4") || base.includes("54")) {
      testIdTokens.add("gpt-5.4-pro");
      testIdTokens.add("gpt-5-4-pro");
      testIdTokens.add("gpt54pro");
    }
    if (base.includes("5.3") || base.includes("5-3") || base.includes("53")) {
      testIdTokens.add("gpt-5.3-pro");
      testIdTokens.add("gpt-5-3-pro");
      testIdTokens.add("gpt53pro");
    }
    if (base.includes("5.1") || base.includes("5-1") || base.includes("51")) {
      testIdTokens.add("gpt-5.1-pro");
      testIdTokens.add("gpt-5-1-pro");
      testIdTokens.add("gpt51pro");
    }
    if (base.includes("5.0") || base.includes("5-0") || base.includes("50")) {
      testIdTokens.add("gpt-5.0-pro");
      testIdTokens.add("gpt-5-0-pro");
      testIdTokens.add("gpt50pro");
    }
    if (base.includes("5.2") || base.includes("5-2") || base.includes("52")) {
      testIdTokens.add("gpt-5.2-pro");
      testIdTokens.add("gpt-5-2-pro");
      testIdTokens.add("gpt52pro");
    }
    testIdTokens.add("pro");
    testIdTokens.add("proresearch");
  }
  base
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .forEach((token) => {
      push(token, labelTokens);
    });

  const hyphenated = base.replace(/\s+/g, "-");
  push(hyphenated, testIdTokens);
  push(collapsed, testIdTokens);
  push(dotless, testIdTokens);
  // data-testid values observed in the ChatGPT picker (e.g., model-switcher-gpt-5.1-pro)
  push(`model-switcher-${hyphenated}`, testIdTokens);
  push(`model-switcher-${collapsed}`, testIdTokens);
  push(`model-switcher-${dotless}`, testIdTokens);

  if (!labelTokens.size) {
    labelTokens.add(base);
  }
  if (!testIdTokens.size) {
    testIdTokens.add(base.replace(/\s+/g, "-"));
  }

  return {
    labelTokens: Array.from(labelTokens).filter(Boolean),
    testIdTokens: Array.from(testIdTokens).filter(Boolean),
  };
}

export function buildModelSelectionExpressionForTest(
  targetModel: string,
  strategy: BrowserModelStrategy = "select",
  strictFollowup = false,
): string {
  return buildModelSelectionExpression(targetModel, strategy, strictFollowup);
}
