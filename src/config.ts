import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSON5 from "json5";
import { getOracleHomeDir } from "./oracleHome.js";
import type { BrowserPreferences } from "./browser/types.js";
import type { AzureOptions, ModelOverridesConfig } from "./oracle/types.js";

export type EnginePreference = "api" | "browser";

export interface NotifyConfig {
  enabled?: boolean;
  sound?: boolean;
  muteIn?: Array<"CI" | "SSH">;
}

export interface BrowserConfigDefaults extends BrowserPreferences {
  /** Delegate browser automation to a remote `oracle serve` instance (host:port). */
  remoteHost?: string | null;
  /** Access token clients must provide to the remote `oracle serve` instance. */
  remoteToken?: string | null;
  /** Optional metadata for the SSH reverse-tunnel that makes remoteHost reachable. */
  remoteViaSshReverseTunnel?: RemoteViaSshReverseTunnelConfig | null;
}

export type AzureConfig = AzureOptions;

export interface RemoteViaSshReverseTunnelConfig {
  ssh?: string;
  remotePort?: number;
  localPort?: number;
  identity?: string;
  extraArgs?: string;
}

export interface UserConfig {
  engine?: EnginePreference;
  model?: string;
  search?: "on" | "off";
  maxFileSizeBytes?: number;
  notify?: NotifyConfig;
  browser?: BrowserConfigDefaults;
  heartbeatSeconds?: number;
  filesReport?: boolean;
  background?: boolean;
  promptSuffix?: string;
  apiBaseUrl?: string;
  azure?: AzureConfig;
  sessionRetentionHours?: number;
  /**
   * API-only per-model overrides merged over known model configs (apiModel,
   * reasoning, inputLimit, pricing). User-config only: intentionally excluded from
   * {@link sanitizeProjectConfig} so untrusted project configs cannot reroute
   * model traffic.
   */
  modelOverrides?: ModelOverridesConfig;
}

export const PROJECT_CONFIG_RELATIVE_PATH = path.join(".oracle", "config.json");

export function configPath(): string {
  return path.join(getOracleHomeDir(), "config.json");
}

export interface LoadConfigResult {
  config: UserConfig;
  /** The user config path; `loaded` refers to this path only. */
  path: string;
  /** All config files that were actually loaded, including project configs. */
  paths: string[];
  loaded: boolean;
}

export interface LoadUserConfigOptions {
  cwd?: string;
  includeProject?: boolean;
}

export async function loadUserConfig(
  options: LoadUserConfigOptions = {},
): Promise<LoadConfigResult> {
  const userConfigPath = configPath();
  const userConfig = await readConfigFile(userConfigPath);
  const projectConfigPaths =
    options.includeProject === false
      ? []
      : await discoverProjectConfigPaths({
          cwd: options.cwd ?? process.cwd(),
          userConfigPath,
        });

  const paths = userConfig === undefined ? [] : [userConfigPath];
  let merged = userConfig ?? {};
  for (const projectConfigPath of projectConfigPaths) {
    const projectConfig = await readConfigFile(projectConfigPath);
    if (projectConfig === undefined) continue;
    paths.push(projectConfigPath);
    merged = deepMerge(merged, sanitizeProjectConfig(projectConfig)) as UserConfig;
  }

  return {
    config: merged,
    path: userConfigPath,
    paths,
    loaded: userConfig !== undefined,
  };
}

async function readConfigFile(filename: string): Promise<UserConfig | undefined> {
  try {
    const raw = await fs.readFile(filename, "utf8");
    return (JSON5.parse(raw) as UserConfig | null) ?? {};
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      console.warn(
        `Failed to read ${filename}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return undefined;
  }
}

async function discoverProjectConfigPaths({
  cwd,
  userConfigPath,
}: {
  cwd: string;
  userConfigPath: string;
}): Promise<string[]> {
  const start = path.resolve(cwd);
  const home = os.homedir();
  const candidates: string[] = [];
  const seen = new Set<string>([path.resolve(userConfigPath)]);
  let current = start;

  while (true) {
    if (current === home) {
      break;
    }

    const candidate = path.join(current, PROJECT_CONFIG_RELATIVE_PATH);
    const resolved = path.resolve(candidate);
    if (!seen.has(resolved)) {
      try {
        const stat = await fs.stat(resolved);
        if (stat.isFile()) {
          candidates.unshift(resolved);
          seen.add(resolved);
        }
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") {
          console.warn(
            `Failed to inspect ${resolved}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return candidates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (!isRecord(base) || !isRecord(override)) {
    return override;
  }

  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = deepMerge(result[key], value);
  }
  return result;
}

function pickDefined<T extends object>(source: T, keys: (keyof T)[]): Partial<T> {
  const result: Partial<T> = {};
  for (const key of keys) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  return result;
}

function sanitizeProjectConfig(config: UserConfig): UserConfig {
  // Repository files cannot redirect API calls, select profiles or opt in to full conversation capture.
  const sanitized = pickDefined(config, [
    "engine",
    "model",
    "search",
    "maxFileSizeBytes",
    "notify",
    "heartbeatSeconds",
    "filesReport",
    "background",
    "promptSuffix",
  ]);

  const browser = config.browser;
  if (browser) {
    sanitized.browser = pickDefined(browser, [
      "attachRunning",
      "timeoutMs",
      "inputTimeoutMs",
      "approvalWaitMs",
      "attachmentTimeoutMs",
      "assistantRecheckDelayMs",
      "assistantRecheckTimeoutMs",
      "reuseChromeWaitMs",
      "profileLockTimeoutMs",
      "maxConcurrentTabs",
      "autoReattachDelayMs",
      "autoReattachIntervalMs",
      "autoReattachTimeoutMs",
      "cookieSyncWaitMs",
      "hideWindow",
      "noFocus",
      "keepBrowser",
      "modelStrategy",
      "thinkingTime",
      "researchMode",
      "archiveConversations",
      "manualLogin",
    ]);

    const chatgptUrl = browser.chatgptUrl ?? browser.url;
    if (
      chatgptUrl === null ||
      (chatgptUrl !== undefined && isTrustedProjectChatgptUrl(chatgptUrl))
    ) {
      sanitized.browser.chatgptUrl = chatgptUrl;
      sanitized.browser.url = chatgptUrl;
    }
  }

  return sanitized;
}

function isTrustedProjectChatgptUrl(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      return false;
    }
    return parsed.hostname === "chatgpt.com" || parsed.hostname === "chat.openai.com";
  } catch {
    return false;
  }
}
