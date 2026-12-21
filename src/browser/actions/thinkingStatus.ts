import type { BrowserLogger, ChromeClient } from "../types.js";
import { formatElapsed } from "../../oracle/format.js";
import {
  ASSISTANT_ROLE_SELECTOR,
  CONVERSATION_TURN_SELECTOR,
  STOP_BUTTON_SELECTORS,
} from "../constants.js";
import { buildConversationTurnListExpression } from "../conversationTurns.js";

const THINKING_STALE_HINT_MS = 10 * 60_000;

export interface ThinkingStatusSnapshot {
  message: string;
  source: "inline" | "sidecar";
  progressPercent?: number;
  panelOpened?: boolean;
  panelVisible?: boolean;
}

interface ThinkingStatusMonitorOptions {
  intervalMs?: number;
  now?: () => number;
}

export function startThinkingStatusMonitor(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  options: ThinkingStatusMonitorOptions = {},
): () => void {
  const intervalMs = resolveThinkingStatusInterval(options.intervalMs);
  if (!intervalMs) {
    return () => {};
  }
  const now = options.now ?? Date.now;
  let stopped = false;
  let pending = false;
  let lastFingerprint: string | null = null;
  let lastChangedAt = now();
  const startedAt = now();
  const interval = setInterval(async () => {
    if (stopped || pending) {
      return;
    }
    pending = true;
    try {
      const snapshot = await readThinkingStatus(Runtime);
      if (stopped) {
        return;
      }
      const tickAt = now();
      if (snapshot) {
        const fingerprint = buildThinkingStatusFingerprint(snapshot);
        if (fingerprint !== lastFingerprint) {
          lastFingerprint = fingerprint;
          lastChangedAt = tickAt;
        }
        logger(formatThinkingLog(startedAt, tickAt, snapshot, "", tickAt - lastChangedAt));
      } else {
        logger(formatThinkingWaitingLog(startedAt, tickAt));
      }
    } catch {
      // Progress is advisory. A navigation may discard this sample.
    } finally {
      pending = false;
    }
  }, intervalMs);
  interval.unref?.();
  return () => {
    stopped = true;
    clearInterval(interval);
  };
}

export function formatThinkingLog(
  startedAt: number,
  now: number,
  status: string | ThinkingStatusSnapshot,
  locatorSuffix: string,
  unchangedMs = 0,
): string {
  const elapsedMs = now - startedAt;
  const elapsedText = formatElapsed(elapsedMs);
  const snapshot: ThinkingStatusSnapshot =
    typeof status === "string"
      ? { message: sanitizeThinkingText(status) || "active", source: "inline" }
      : status;
  const progress =
    typeof snapshot.progressPercent === "number" && Number.isFinite(snapshot.progressPercent)
      ? `${Math.max(0, Math.min(100, Math.round(snapshot.progressPercent)))}% UI progress`
      : null;
  const prefix = progress
    ? `[browser] ChatGPT thinking - ${progress}, ${elapsedText} elapsed`
    : `[browser] ChatGPT thinking - ${elapsedText} elapsed`;
  const statusLabel = snapshot.message ? `; status=${snapshot.message}` : "";
  const changeLabel = unchangedMs > 0 ? `; last change ${formatElapsed(unchangedMs)} ago` : "";
  const staleLabel =
    unchangedMs >= THINKING_STALE_HINT_MS ? "; stale-hint=no UI progress change" : "";
  const sourceLabel = snapshot.source ? `; source=${snapshot.source}` : "";
  return `${prefix}${statusLabel}${changeLabel}${staleLabel}${sourceLabel}${locatorSuffix}`;
}

export function formatThinkingWaitingLog(startedAt: number, now: number): string {
  return `[browser] Waiting for ChatGPT response - ${formatElapsed(now - startedAt)} elapsed; no thinking status detected yet.`;
}

function resolveThinkingStatusInterval(intervalMs?: number): number | null {
  if (intervalMs === 0) {
    return null;
  }
  if (typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs > 0) {
    return Math.max(1000, Math.floor(intervalMs));
  }
  return 30_000;
}

function buildThinkingStatusFingerprint(snapshot: ThinkingStatusSnapshot): string {
  return [
    snapshot.source,
    snapshot.message,
    snapshot.progressPercent == null ? "" : Math.round(snapshot.progressPercent),
    snapshot.panelVisible ? "panel" : "",
  ].join(":");
}

async function readThinkingStatus(
  Runtime: ChromeClient["Runtime"],
): Promise<ThinkingStatusSnapshot | null> {
  const expression = buildThinkingStatusExpression();
  const { result } = await Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  const value = result.value as Partial<ThinkingStatusSnapshot> | string | null | undefined;
  if (typeof value === "string") {
    const sanitized = sanitizeThinkingText(value);
    return sanitized ? { message: sanitized, source: "inline" } : null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const source = value.source === "sidecar" ? "sidecar" : "inline";
  const message = sanitizeThinkingText(value.message ?? "");
  const progressPercent =
    typeof value.progressPercent === "number" && Number.isFinite(value.progressPercent)
      ? Math.max(0, Math.min(100, value.progressPercent))
      : undefined;
  if (!message && progressPercent == null) {
    return null;
  }
  return {
    message: message || "active",
    source,
    progressPercent,
    panelOpened: value.panelOpened === true,
    panelVisible: value.panelVisible === true,
  };
}

const SAFE_THINKING_STATUS_MESSAGES = new Set([
  "active",
  "response streaming",
  "thinking sidecar active",
  "thinking sidecar opened",
]);

export function sanitizeThinkingText(raw: string): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.replace(/\s+/g, " ").trim();
  const normalized = trimmed.replace(/^(pro thinking)\s*[•:\-–—]*\s*/i, "").trim();
  if (!normalized) {
    return "";
  }
  const normalizedKey = normalized.toLowerCase();
  return SAFE_THINKING_STATUS_MESSAGES.has(normalizedKey) ? normalizedKey : "active";
}

function buildThinkingStatusExpression(): string {
  const conversationLiteral = JSON.stringify(CONVERSATION_TURN_SELECTOR);
  const assistantLiteral = JSON.stringify(ASSISTANT_ROLE_SELECTOR);
  const selectors = [
    "span.loading-shimmer",
    "span.flex.items-center.gap-1.truncate.text-start.align-middle.text-token-text-tertiary",
    '[data-testid*="thinking"]',
    '[data-testid*="reasoning"]',
    '[role="status"]',
    '[aria-live="polite"]',
  ];
  const keywords = ["pro thinking", "thinking", "reasoning"];
  const stopSelector = STOP_BUTTON_SELECTORS.join(", ");
  const selectorLiteral = JSON.stringify(selectors);
  const keywordsLiteral = JSON.stringify(keywords);
  const stopSelectorLiteral = JSON.stringify(stopSelector);
  return `(async () => {
    const CONVERSATION_SELECTOR = ${conversationLiteral};
    const ASSISTANT_SELECTOR = ${assistantLiteral};
    const selectors = ${selectorLiteral};
    const keywords = ${keywordsLiteral};
    const stopSelector = ${stopSelectorLiteral};
    const normalize = (value) =>
      String(value || '')
        .normalize('NFD')
        .replace(/[\\u0300-\\u036f]/g, '')
        .toLowerCase()
        .replace(/\\s+/g, ' ')
        .trim();
    const isVisible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(node);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        (style.opacity !== '' && Number(style.opacity) === 0)
      ) {
        return false;
      }
      return rect.bottom >= 0 && rect.right >= 0 && rect.top <= window.innerHeight && rect.left <= window.innerWidth;
    };
    const labelFor = (node) =>
      normalize([
        node.textContent,
        node.getAttribute?.('aria-label'),
        node.getAttribute?.('title'),
        node.getAttribute?.('data-testid'),
      ].filter(Boolean).join(' '));
    const looksLikeThinking = (node) => {
      const label = labelFor(node);
      return (
        label.includes('thinking') ||
        label.includes('reasoning') ||
        label.includes('pro thinking') ||
        label.includes('myslen') ||
        label.includes('mysl') ||
        label.includes('rozumow')
      );
    };
    const isComposerAdjacent = (node) =>
      Boolean(node.closest?.('[contenteditable="true"], textarea, [data-testid*="composer"], [id*="composer"]'));
    const isAssistantTurn = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const turnAttr = (node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
      if (turnAttr === 'assistant') return true;
      const role = (node.getAttribute('data-message-author-role') || (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || node.dataset?.messageAuthorRole || '').toLowerCase();
      if (role === 'assistant') return true;
      const testId = (node.getAttribute('data-testid') || '').toLowerCase();
      if (testId.includes('assistant')) return true;
      return Boolean(node.querySelector(ASSISTANT_SELECTOR) || node.querySelector('[data-testid*="assistant"]'));
    };
    const latestAssistantTurn = () => {
      const turns = Array.from(document.querySelectorAll(CONVERSATION_SELECTOR));
      for (let index = turns.length - 1; index >= 0; index -= 1) {
        if (isAssistantTurn(turns[index])) {
          return turns[index];
        }
      }
      return null;
    };
    const findThinkingDisclosure = (scope) => {
      const candidates = Array.from(
        scope.querySelectorAll(
          [
            'button',
            '[role="button"]',
            '[aria-expanded]',
            '[data-testid*="thinking"]',
            '[data-testid*="reasoning"]',
          ].join(','),
        ),
      );
      for (const node of candidates) {
        if (!(node instanceof HTMLElement)) continue;
        if (!isVisible(node) || isComposerAdjacent(node) || !looksLikeThinking(node)) continue;
        if (node.getAttribute('aria-haspopup') === 'menu') continue;
        if (node.dataset?.oracleThinkingProbed === 'true') continue;
        const expanded = normalize(node.getAttribute('aria-expanded'));
        if (expanded !== 'false') {
          continue;
        }
        return node;
      }
      return null;
    };
    const findProgressPercent = (scope) => {
      const progressNodes = Array.from(
        scope.querySelectorAll('progress, [role="progressbar"], [aria-valuenow], [data-testid*="progress"], [class*="progress"]'),
      );
      const readNumeric = (raw) => {
        if (raw == null || raw === '') return null;
        const value = Number(String(raw).replace('%', '').trim());
        return Number.isFinite(value) ? value : null;
      };
      const readStylePercent = (node) => {
        const style = node instanceof HTMLElement ? window.getComputedStyle(node) : null;
        if (!style) return null;
        const widthMatch = String(node.style?.width || style.width || '').match(
          /([0-9]+(?:\\.[0-9]+)?)%/,
        );
        if (widthMatch) return readNumeric(widthMatch[1]);
        const transform = String(style.transform || '');
        const scaleMatch = transform.match(/scaleX\\(([0-9.]+)\\)/);
        if (scaleMatch) {
          const scale = readNumeric(scaleMatch[1]);
          return scale == null ? null : scale * 100;
        }
        const matrixMatch = transform.match(/matrix\\(([0-9.\\-]+),/);
        if (matrixMatch) {
          const scale = readNumeric(matrixMatch[1]);
          return scale == null ? null : scale * 100;
        }
        return null;
      };
      for (const node of progressNodes) {
        if (!(node instanceof HTMLElement) || !isVisible(node)) continue;
        const ariaNow = readNumeric(node.getAttribute('aria-valuenow'));
        if (ariaNow != null) {
          const ariaMin = readNumeric(node.getAttribute('aria-valuemin')) ?? 0;
          const ariaMax = readNumeric(node.getAttribute('aria-valuemax')) ?? 100;
          const span = Math.max(ariaMax - ariaMin, 1);
          return Math.max(0, Math.min(100, ((ariaNow - ariaMin) / span) * 100));
        }
        if (node instanceof HTMLProgressElement && Number.isFinite(node.value) && Number.isFinite(node.max) && node.max > 0) {
          return Math.max(0, Math.min(100, (node.value / node.max) * 100));
        }
        const stylePercent = readStylePercent(node);
        if (stylePercent != null) {
          return Math.max(0, Math.min(100, stylePercent));
        }
      }
      return null;
    };
    const findThinkingPanel = () => {
      const candidates = Array.from(
        document.querySelectorAll(
          [
            'aside',
            '[role="complementary"]',
            '[role="dialog"]',
            '[data-testid*="thinking"]',
            '[data-testid*="reasoning"]',
            '[data-testid*="sidebar"]',
            '[class*="sidecar"]',
            '[class*="sidebar"]',
          ].join(','),
        ),
      );
      for (const node of candidates) {
        if (!(node instanceof HTMLElement) || !isVisible(node) || isComposerAdjacent(node)) continue;
        const rect = node.getBoundingClientRect();
        const rightSidePanel = rect.left >= window.innerWidth * 0.35 && rect.width >= 180 && rect.height >= 120;
        const hasProgress = findProgressPercent(node) != null;
        if (hasProgress || (rightSidePanel && looksLikeThinking(node))) {
          return node;
        }
      }
      return null;
    };
    const existingPanel = findThinkingPanel();
    if (existingPanel) {
      return {
        message: 'thinking sidecar active',
        source: 'sidecar',
        progressPercent: findProgressPercent(existingPanel),
        panelOpened: false,
        panelVisible: true,
      };
    }
    let panelOpened = false;
    const currentTurn = latestAssistantTurn();
    const disclosure = currentTurn ? findThinkingDisclosure(currentTurn) : null;
    if (disclosure) {
      try {
        disclosure.dataset.oracleThinkingProbed = 'true';
        disclosure.click();
        panelOpened = true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      } catch {
        // non-fatal; fall through to passive status detection
      }
    }
    const panel = findThinkingPanel();
    if (panel) {
      const progressPercent = findProgressPercent(panel);
      return {
        message: panelOpened ? 'thinking sidecar opened' : 'thinking sidecar active',
        source: 'sidecar',
        progressPercent,
        panelOpened,
        panelVisible: true,
      };
    }
    const nodes = new Set();
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach((node) => nodes.add(node));
    }
    for (const node of nodes) {
      if (!(node instanceof HTMLElement)) {
        continue;
      }
      const text = node.textContent?.trim();
      if (!text) {
        continue;
      }
      const classLabel = String(node.className || '').toLowerCase();
      const dataLabel = ((node.getAttribute('data-testid') || '') + ' ' + (node.getAttribute('aria-label') || ''))
        .toLowerCase();
      const normalizedText = text.toLowerCase();
      const matches = keywords.some((keyword) =>
        normalizedText.includes(keyword) || classLabel.includes(keyword) || dataLabel.includes(keyword)
      );
      if (matches) {
        return {
          message: 'active',
          source: 'inline',
        };
      }
    }
    // Stop can be the only streaming signal and usually lives inside the composer.
    const stopVisible = Array.from(document.querySelectorAll(stopSelector)).some((node) =>
      isVisible(node),
    );
    if (stopVisible) {
      return {
        message: 'response streaming',
        source: 'inline',
      };
    }
    return null;
  })()`;
}

// Exclude persistent past-tense summaries such as "thought for 12s".
const ACTIVE_THINKING_LABELS = [
  "thinking",
  "pro thinking",
  "thinking longer for a better answer",
  "reasoning",
  "finalizing answer",
  "finalizing",
  "analyzing",
  "researching",
  "working on it",
  "working",
  "planning",
  "searching the web",
  "searching",
  "reading",
];

// Completion checks must be passive. Only the progress monitor opens disclosures.
function buildThinkingActivityPredicateJs(fnName: string, detailed: boolean): string {
  const stopLiteral = JSON.stringify(STOP_BUTTON_SELECTORS.join(", "));
  const activeLabelsLiteral = JSON.stringify(ACTIVE_THINKING_LABELS);
  const assistantLiteral = JSON.stringify(ASSISTANT_ROLE_SELECTOR);
  const strong = detailed ? "{ active: true, strong: true }" : "true";
  const weak = detailed ? "{ active: true, strong: false }" : "true";
  const idle = detailed ? "{ active: false, strong: false }" : "false";
  return `const ${fnName} = () => {
    const STOP_SELECTOR = ${stopLiteral};
    const ACTIVE_LABELS = ${activeLabelsLiteral};
    const ASSISTANT_SELECTOR = ${assistantLiteral};
    const isVisible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(node);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        (style.opacity !== '' && Number(style.opacity) === 0)
      ) {
        return false;
      }
      return true;
    };
    const some = (selector, pred) => {
      let nodes;
      try { nodes = document.querySelectorAll(selector); } catch { return false; }
      return Array.from(nodes).some((node) => pred(node));
    };
    if (some(STOP_SELECTOR, isVisible)) return ${strong};
    // Busy history, upload and sidebar controls say nothing about this turn.
    const hasBusyIndicator = (scope) => {
      let nodes;
      try {
        nodes = scope.querySelectorAll(
          'span.loading-shimmer, .loading-shimmer, [class*="loading-shimmer"], [aria-busy="true"]',
        );
      } catch { return false; }
      return Array.from(nodes).some((node) => isVisible(node));
    };
    const norm = (value) =>
      String(value || '')
        .normalize('NFD')
        .replace(/[\\u0300-\\u036f]/g, '')
        .toLowerCase()
        .replace(/\\s+/g, ' ')
        .trim();
    // A live trace can start with "Thought for 2s" followed by more activity.
    const isCompletedSummary = (text) =>
      /^(?:(?:reasoning|pro thinking)\\s*)?thought for (?:\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?:\\s+\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours))*|(?:a|an) [a-z]+(?: [a-z]+){0,2})(?: edit)?$/.test(text);
    const isActiveLabel = (raw) => {
      const text = norm(raw);
      if (!text || text.length > 60) return false;
      if (isCompletedSummary(text)) return false;
      return ACTIVE_LABELS.some((label) => text === label || text.startsWith(label + ' '));
    };
    const statusNodes = (() => {
      try {
        return Array.from(
          document.querySelectorAll(
            '[data-testid*="thinking"], [data-testid*="reasoning"]',
          ),
        );
      } catch {
        return [];
      }
    })();
    for (const node of statusNodes) {
      if (!(node instanceof HTMLElement) || !isVisible(node)) continue;
      const testId = norm(node.getAttribute('data-testid'));
      const verifiedThinkingChrome = testId.includes('thinking') || testId.includes('reasoning');
      const matches =
        verifiedThinkingChrome &&
        (isActiveLabel(node.textContent) || isActiveLabel(node.getAttribute('aria-label')));
      if (matches) return ${strong};
    }
    const hasLiveProgress = (scope) => {
      let nodes;
      // Sliders have aria-valuenow too.
      try {
        nodes = scope.querySelectorAll('progress, [role="progressbar"]');
      } catch { return false; }
      return Array.from(nodes).some((n) => {
        if (!(n instanceof HTMLElement) || !isVisible(n)) return false;
        if (n instanceof HTMLProgressElement) {
          // Determinate <progress> is active only while it has not reached its max.
          if (Number.isFinite(n.value) && Number.isFinite(n.max) && n.max > 0) return n.value < n.max;
          return true; // indeterminate
        }
        const rawNow = n.getAttribute('aria-valuenow');
        if (rawNow != null) {
          const now = Number(rawNow);
          const rawMax = n.getAttribute('aria-valuemax');
          const max = rawMax != null && Number.isFinite(Number(rawMax)) ? Number(rawMax) : 100;
          return Number.isFinite(now) ? now < max : true;
        }
        return true; // role=progressbar with no value -> indeterminate -> active
      });
    };
    const turns = ${buildConversationTurnListExpression()};
    const lastTurn = turns.length ? turns[turns.length - 1] : null;
    if (
      lastTurn instanceof HTMLElement &&
      (hasBusyIndicator(lastTurn) || hasLiveProgress(lastTurn))
    ) return ${strong};
    const looksLikeThinking = (node) => {
      // Exclude the test ID when recognizing completed summaries.
      const visible = norm(node.textContent) || norm(node.getAttribute?.('aria-label'));
      if (isCompletedSummary(visible)) return false;
      if (visible.includes('thought for ')) return true;
      const label = norm([
        node.textContent,
        node.getAttribute?.('aria-label'),
        node.getAttribute?.('data-testid'),
      ].filter(Boolean).join(' '));
      return label.includes('thinking') || label.includes('reasoning') || label.includes('pro thinking');
    };
    let panels;
    try {
      panels = document.querySelectorAll(
        'aside, [role="complementary"], [role="dialog"], [data-testid*="thinking"], [data-testid*="reasoning"], [class*="sidecar"], [class*="sidebar"]',
      );
    } catch { panels = []; }
    for (const node of Array.from(panels)) {
      if (!(node instanceof HTMLElement) || !isVisible(node)) continue;
      const rect = node.getBoundingClientRect();
      const rightSide = rect.left >= window.innerWidth * 0.35 && rect.width >= 180 && rect.height >= 120;
      const panelLabel = norm([
        node.getAttribute?.('aria-label'),
        node.getAttribute?.('data-testid'),
        node.className,
      ].filter(Boolean).join(' '));
      const verifiedThinkingPanel =
        panelLabel.includes('thinking') ||
        panelLabel.includes('reasoning') ||
        panelLabel.includes('sidecar');
      if ((hasBusyIndicator(node) || hasLiveProgress(node)) && verifiedThinkingPanel) return ${strong};
      // A completed answer can leave this panel mounted.
      if (rightSide && looksLikeThinking(node)) return ${weak};
    }
    return ${idle};
  };`;
}

export function buildThinkingActivePredicateJs(fnName: string): string {
  return buildThinkingActivityPredicateJs(fnName, false);
}

export interface ThinkingActivity {
  active: boolean;
  strong: boolean;
  // False when this read failed. That is not a successful idle read.
  known: boolean;
}

export function buildThinkingActivityDetailsPredicateJs(fnName: string): string {
  return buildThinkingActivityPredicateJs(fnName, true);
}

export async function readThinkingActivity(
  Runtime: ChromeClient["Runtime"],
): Promise<ThinkingActivity> {
  try {
    const { result, exceptionDetails } = await Runtime.evaluate({
      expression: `(() => {
        ${buildThinkingActivityDetailsPredicateJs("readThinkingActivity")}
        return readThinkingActivity();
      })()`,
      returnByValue: true,
    });
    // A throw, an exception, or a missing value did not tell us whether thinking
    // is running. A boolean or null still means the page check finished.
    if (exceptionDetails || result?.value === undefined) {
      return { active: false, strong: false, known: false };
    }
    const value = result.value as Partial<ThinkingActivity> | null;
    if (value && typeof value === "object") {
      return {
        active: Boolean(value.active),
        strong: Boolean(value.strong),
        known: true,
      };
    }
    return { active: false, strong: false, known: true };
  } catch {
    return { active: false, strong: false, known: false };
  }
}

export {
  ACTIVE_THINKING_LABELS,
  startThinkingStatusMonitor as startThinkingStatusMonitorForTest,
  readThinkingStatus as readThinkingStatusForTest,
  buildThinkingStatusExpression as buildThinkingStatusExpressionForTest,
};
