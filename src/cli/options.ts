import { isGpt6Alias, isGpt6ProAlias } from "./browserConfig.js";
import { InvalidArgumentError, type Command } from "commander";
import { parseDuration } from "../duration.js";
import path from "node:path";
import fg from "fast-glob";
import type { ModelName, PreviewMode } from "../oracle.js";
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_MODEL,
  MODEL_CONFIGS,
} from "../oracle/config.js";
import { normalizeThinkingTimeLevel } from "../oracle/thinkingTime.js";
import type { ThinkingTimeLevel } from "../oracle/types.js";

export function collectPaths(
  value: string | string[] | undefined,
  previous: string[] = [],
): string[] {
  if (!value) {
    return previous;
  }
  const nextValues = Array.isArray(value) ? value : [value];
  return previous.concat(
    nextValues
      .flatMap((entry) => entry.split(","))
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

/**
 * Merge all path-like CLI inputs (file/include aliases) into a single list, preserving order.
 */
export function mergePathLikeOptions(
  file?: string[],
  include?: string[],
  filesAlias?: string[],
  pathAlias?: string[],
  pathsAlias?: string[],
): string[] {
  const withFile = collectPaths(file, []);
  const withInclude = collectPaths(include, withFile);
  const withFilesAlias = collectPaths(filesAlias, withInclude);
  const withPathAlias = collectPaths(pathAlias, withFilesAlias);
  return collectPaths(pathsAlias, withPathAlias);
}

export function dedupePathInputs(
  inputs: string[],
  { cwd = process.cwd() }: { cwd?: string } = {},
): { deduped: string[]; duplicates: string[] } {
  const deduped: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();

  for (const entry of inputs ?? []) {
    const raw = entry?.trim();
    if (!raw) continue;

    let key = raw;
    if (!raw.startsWith("!") && !fg.isDynamicPattern(raw)) {
      const absolute = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
      key = `path:${path.normalize(absolute)}`;
    } else {
      key = `pattern:${raw}`;
    }

    if (seen.has(key)) {
      duplicates.push(raw);
      continue;
    }
    seen.add(key);
    deduped.push(raw);
  }

  return { deduped, duplicates };
}

export function collectModelList(value: string, previous: string[] = []): string[] {
  if (!value) {
    return previous;
  }
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return previous.concat(entries);
}

export function collectTextValues(value: string, previous: string[] = []): string[] {
  const trimmed = value.trim();
  return trimmed ? previous.concat(trimmed) : previous;
}

export function parseFloatOption(value: string): number {
  const parsed = Number.parseFloat(value);
  if (Number.isNaN(parsed)) {
    throw new InvalidArgumentError("Value must be a number.");
  }
  return parsed;
}

export function parseIntOption(value: string | undefined): number | undefined {
  if (value == null) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    throw new InvalidArgumentError("Value must be an integer.");
  }
  return parsed;
}

export function parseHeartbeatOption(value: string | number | undefined): number {
  if (value == null) {
    return 30;
  }
  if (typeof value === "number") {
    if (Number.isNaN(value) || value < 0) {
      throw new InvalidArgumentError("Heartbeat interval must be zero or a positive number.");
    }
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return 30;
  }
  if (normalized === "false" || normalized === "off") {
    return 0;
  }
  const parsed = Number.parseFloat(normalized);
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new InvalidArgumentError("Heartbeat interval must be zero or a positive number.");
  }
  return parsed;
}

export function usesDefaultStatusFilters(cmd: Command): boolean {
  const hoursSource = cmd.getOptionValueSource?.("hours") ?? "default";
  const limitSource = cmd.getOptionValueSource?.("limit") ?? "default";
  const allSource = cmd.getOptionValueSource?.("all") ?? "default";
  return hoursSource === "default" && limitSource === "default" && allSource === "default";
}

export function resolvePreviewMode(value: boolean | string | undefined): PreviewMode | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value as PreviewMode;
  }
  if (value === true) {
    return "summary";
  }
  return undefined;
}

export function parseSearchOption(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(normalized)) {
    return true;
  }
  if (["off", "false", "0", "no"].includes(normalized)) {
    return false;
  }
  throw new InvalidArgumentError('Search mode must be "on" or "off".');
}

export function parseThinkingTimeOption(value: string): ThinkingTimeLevel {
  const normalized = normalizeThinkingTimeLevel(value);
  if (normalized) {
    return normalized;
  }
  throw new InvalidArgumentError(
    'Thinking time must be one of "light", "standard", "extended", "extra-high", "pro", "heavy", "max", or a ChatGPT UI alias like "instant", "medium", "high", or "xhigh".',
  );
}

export function normalizeModelOption(value: string | undefined): string {
  return (value ?? "").trim();
}

export function normalizeBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed?.length ? trimmed : undefined;
}

export function parseTimeoutOption(value: string | undefined): number | "auto" | undefined {
  if (value == null) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto") return "auto";
  if (/^[0-9]+(?:\.[0-9]+)?$/.test(normalized)) {
    const parsed = Number.parseFloat(normalized);
    if (parsed > 0) {
      return parsed;
    }
  }
  const parsedMs = parseDuration(normalized, Number.NaN);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
    throw new InvalidArgumentError(
      'Timeout must be a positive number of seconds, a duration like "10m", or "auto".',
    );
  }
  return parsedMs / 1000;
}

export function parseDurationOption(value: string | undefined, label: string): number | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    throw new InvalidArgumentError(`${label} must be a duration like 30m, 10s, 500ms, or 2h.`);
  }
  const parsed = parseDuration(trimmed, Number.NaN);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(
      `${label} must be a positive duration like 30m, 10s, 500ms, or 2h.`,
    );
  }
  return parsed;
}

function isGeminiDeepThinkAlias(normalized: string): boolean {
  return (
    (normalized.includes("gemini") && normalized.includes("deep")) ||
    normalized.includes("deep-think") ||
    normalized.includes("deep_think") ||
    normalized.includes("deepthink")
  );
}

function resolveCurrentModelAlias(normalized: string): ModelName | undefined {
  if (normalized === "latest") return DEFAULT_MODEL;
  if (normalized === "claude") return DEFAULT_CLAUDE_MODEL;
  if (normalized === "gemini") return DEFAULT_GEMINI_MODEL;
  const aliases: Record<string, ModelName> = {
    sonnet: "claude-sonnet-5-5",
    opus: "claude-opus-5-5",
    haiku: "claude-haiku-5-5",
    fable: "claude-fable-5-2",
    "claude-sonnet-4-6": "claude-4.6-sonnet",
    "claude-opus-4-1": "claude-4.1-opus",
  };
  if (aliases[normalized]) return aliases[normalized];
  // Public display labels only; explicit unknown provider IDs must pass through.
  const slug = normalized.replace(/\s+/g, "-");
  if (/^gpt-6\.3-astra-(?:pro|heavy|ultrafast)$/.test(slug)) {
    throw new InvalidArgumentError(
      "GPT-6.3 Astra does not support Pro, Heavy, or Ultrafast. Use gpt-6.3-astra.",
    );
  }
  if (Object.hasOwn(MODEL_CONFIGS, slug)) return slug;
  const claudeLabel = slug.match(/^claude-(fable|opus|sonnet|haiku)-(\d+)\.(\d+)$/);
  if (claudeLabel) {
    const id = `claude-${claudeLabel[1]}-${claudeLabel[2]}-${claudeLabel[3]}`;
    if (Object.hasOwn(MODEL_CONFIGS, id)) return id;
  }
  return undefined;
}

const PRO_LABEL_FALLBACK: ModelName = "gpt-6.2-astra";

// Defer API validation for browser-only aliases until the engine is final.
// Other provider IDs must survive discovery even when they are not valid picker labels.
export function resolveModelForEngineDiscovery(modelValue: string): ModelName {
  const normalized = normalizeModelOption(modelValue).toLowerCase();
  if (isGpt6ProAlias(normalized) || isGeminiDeepThinkAlias(normalized)) {
    return inferModelFromLabel(normalized);
  }
  return resolveApiModel(modelValue);
}

export function resolveApiModel(modelValue: string): ModelName {
  const normalized = normalizeModelOption(modelValue).toLowerCase();
  if (normalized in MODEL_CONFIGS) {
    return normalized as ModelName;
  }
  if (normalized.includes("/")) {
    return normalized as ModelName;
  }
  const currentAlias = resolveCurrentModelAlias(normalized);
  if (currentAlias) return currentAlias;
  if (normalized.startsWith("claude-")) return normalized;
  if (/^gemini-[0-9]/.test(normalized) && !isGeminiDeepThinkAlias(normalized)) return normalized;
  if (isGpt6ProAlias(normalized)) {
    throw new InvalidArgumentError(
      "GPT-6 Pro is an API reasoning mode, not a model slug. Use --model gpt-6-astra --reasoning-mode pro (or --engine browser --model gpt-6-pro).",
    );
  }
  if (isGpt6Alias(normalized)) {
    return "gpt-6-astra";
  }
  const gpt56Label = parseBrowserGpt56Label(normalized);
  if (gpt56Label?.variant.split(" ").includes("pro")) {
    throw new InvalidArgumentError(
      "GPT-5.6 Pro is an API reasoning mode, not a model slug. Use --model gpt-5.6-sol --reasoning-mode pro.",
    );
  }
  if (normalized.includes("grok")) {
    return "grok-4.1";
  }
  if (normalized.includes("claude") && normalized.includes("sonnet")) {
    return "claude-4.6-sonnet";
  }
  if (normalized.includes("claude") && normalized.includes("opus")) {
    return "claude-4.1-opus";
  }
  if (normalized.includes("5.5") && normalized.includes("pro")) {
    return "gpt-5.5-pro";
  }
  if (normalized.includes("5.5")) {
    return "gpt-5.5";
  }
  if (normalized.includes("5.4") && normalized.includes("pro")) {
    return "gpt-5.4-pro";
  }
  if (normalized.includes("5.4")) {
    return "gpt-5.4";
  }
  if (normalized === "claude" || normalized === "sonnet" || /(^|\b)sonnet(\b|$)/.test(normalized)) {
    return "claude-4.6-sonnet";
  }
  if (normalized === "opus" || normalized === "claude-4.1") {
    return "claude-4.1-opus";
  }
  if (normalized.includes("5.0") || normalized === "gpt-5-pro" || normalized === "gpt-5") {
    return "gpt-5-pro";
  }
  if (normalized.includes("5-pro") && !normalized.includes("5.1")) {
    return "gpt-5-pro";
  }
  if (normalized.includes("5.2") && normalized.includes("pro")) {
    return "gpt-5.2-pro";
  }
  if (normalized.includes("5.1") && normalized.includes("pro")) {
    return "gpt-5.1-pro";
  }
  if (normalized.includes("codex")) {
    if (normalized.includes("max")) {
      throw new InvalidArgumentError(
        "gpt-5.1-codex-max is not available yet. OpenAI has not released the API.",
      );
    }
    return "gpt-5.1-codex";
  }
  if (isGeminiDeepThinkAlias(normalized)) {
    throw new InvalidArgumentError(
      "Gemini Deep Think is browser-only today. Use --engine browser --model gemini-3-deep-think.",
    );
  }
  if (normalized.includes("gemini")) {
    if (normalized.includes("3.5") && normalized.includes("flash")) {
      return "gemini-3.5-flash";
    }
    if (
      (normalized.includes("3.1") || normalized.includes("3_1")) &&
      normalized.includes("flash") &&
      normalized.includes("lite")
    ) {
      return "gemini-3.1-flash-lite";
    }
    if (normalized.includes("3.1") || normalized.includes("3_1")) {
      return "gemini-3.1-pro";
    }
    return "gemini-3-pro";
  }
  if (normalized.includes("pro")) {
    return PRO_LABEL_FALLBACK;
  }
  // Passthrough for custom/OpenRouter model IDs.
  return normalized as ModelName;
}

function parseBrowserGpt56Label(modelValue: string): { variant: string } | null {
  const normalized = normalizeModelOption(modelValue).toLowerCase();
  if (!normalized || normalized.includes("/")) return null;
  const match = normalized.match(/^(?:(?:chatgpt|gpt)[\s._-]*)?5[._-]6(?:[\s._-]+(.+))?$/);
  if (!match) return null;
  return {
    variant: (match[1] ?? "").replace(/[^a-z0-9]+/g, " ").trim(),
  };
}

export function isGpt56BrowserLabel(modelValue: string): boolean {
  return parseBrowserGpt56Label(modelValue) !== null;
}

export function inferModelFromLabel(modelValue: string): ModelName {
  const normalized = normalizeModelOption(modelValue).toLowerCase();
  const explicitGpt56 = parseBrowserGpt56Label(normalized);
  if (explicitGpt56 && explicitGpt56.variant && explicitGpt56.variant !== "sol") {
    throw new InvalidArgumentError(
      `Unknown GPT-5.6 browser variant "${explicitGpt56.variant}". Use gpt-5.6 or gpt-5.6-sol.`,
    );
  }
  if (!normalized) {
    return DEFAULT_MODEL;
  }
  if (normalized in MODEL_CONFIGS) {
    return normalized as ModelName;
  }
  if (normalized.includes("/")) {
    return normalized as ModelName;
  }
  const currentAlias = resolveCurrentModelAlias(normalized);
  if (currentAlias) return currentAlias;
  // gpt-6 / gpt-6-pro / latest: ChatGPT's GPT-6 Astra model. The browser-only -pro alias
  // is passed through so its Pro tier default survives (resolveDefaultBrowserThinkingTime).
  if (isGpt6ProAlias(normalized)) {
    return "gpt-6-pro" as ModelName;
  }
  if (isGpt6Alias(normalized)) {
    return "gpt-6-astra";
  }
  if (normalized.includes("grok")) {
    return "grok-4.1";
  }
  if (normalized.includes("claude") && normalized.includes("sonnet")) {
    return "claude-4.6-sonnet";
  }
  if (normalized.includes("claude") && normalized.includes("opus")) {
    return "claude-4.1-opus";
  }
  if (normalized.includes("codex")) {
    return "gpt-5.1-codex";
  }
  if (isGeminiDeepThinkAlias(normalized)) {
    return "gemini-3-pro-deep-think" as ModelName;
  }
  if (normalized.includes("gemini")) {
    if (normalized.includes("3.5") && normalized.includes("flash")) {
      return "gemini-3.5-flash";
    }
    if (
      (normalized.includes("3.1") || normalized.includes("3_1")) &&
      normalized.includes("flash") &&
      normalized.includes("lite")
    ) {
      return "gemini-3.1-flash-lite";
    }
    if (normalized.includes("3.1") || normalized.includes("3_1")) {
      return "gemini-3.1-pro";
    }
    return "gemini-3-pro";
  }
  if (normalized.includes("classic")) {
    return "gpt-5-pro";
  }
  // Browser label family currently exposed by ChatGPT as "GPT-5.6 Sol".
  const gpt56Label = parseBrowserGpt56Label(normalized);
  if (gpt56Label) {
    const { variant } = gpt56Label;
    if (!variant) return "gpt-5.6" as ModelName;
    if (variant === "sol") return "gpt-5.6-sol" as ModelName;
    throw new InvalidArgumentError(
      `Unknown GPT-5.6 browser variant "${variant}". Use gpt-5.6 or gpt-5.6-sol.`,
    );
  }
  if (normalized.includes("thinking") && normalized.includes("heavy")) {
    return "gpt-5.5";
  }
  if ((normalized.includes("5.5") || normalized.includes("5_5")) && normalized.includes("pro")) {
    return "gpt-5.5-pro";
  }
  if (
    (normalized.includes("5.5") || normalized.includes("5_5")) &&
    (normalized.includes("instant") || normalized.includes("fast"))
  ) {
    return "gpt-5.5-instant";
  }
  if (normalized.includes("5.5") || normalized.includes("5_5")) {
    return "gpt-5.5";
  }
  if ((normalized.includes("5.4") || normalized.includes("5_4")) && normalized.includes("pro")) {
    return "gpt-5.4-pro";
  }
  if (normalized.includes("5.4") || normalized.includes("5_4")) {
    return "gpt-5.4";
  }
  if ((normalized.includes("5.2") || normalized.includes("5_2")) && normalized.includes("pro")) {
    return "gpt-5.2-pro";
  }
  // Browser-only: pass through 5.2 thinking/instant variants for browser label mapping
  if (
    (normalized.includes("5.2") || normalized.includes("5_2")) &&
    normalized.includes("thinking")
  ) {
    return "gpt-5.2-thinking" as ModelName;
  }
  if (
    (normalized.includes("5.2") || normalized.includes("5_2")) &&
    normalized.includes("instant")
  ) {
    return "gpt-5.2-instant";
  }
  if (normalized.includes("5.0") || normalized.includes("5-pro")) {
    return "gpt-5-pro";
  }
  if (
    normalized.includes("gpt-5") &&
    normalized.includes("pro") &&
    !normalized.includes("5.1") &&
    !normalized.includes("5.2") &&
    !normalized.includes("5.5") &&
    !normalized.includes("5.4")
  ) {
    return "gpt-5-pro";
  }
  if ((normalized.includes("5.1") || normalized.includes("5_1")) && normalized.includes("pro")) {
    return "gpt-5.1-pro";
  }
  if (normalized.includes("pro")) {
    return PRO_LABEL_FALLBACK;
  }
  if (normalized.includes("5.1") || normalized.includes("5_1")) {
    return "gpt-5.1";
  }
  if (normalized.includes("thinking")) {
    return "gpt-5.2-thinking" as ModelName;
  }
  if (normalized.includes("instant") || normalized.includes("fast")) {
    return "gpt-5.2-instant";
  }
  return "gpt-5.2";
}
