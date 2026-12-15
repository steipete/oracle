import path from "node:path";
import type {
  BrowserRunOptions,
  BrowserRunResult,
  BrowserLogger,
  CookieParam,
} from "../browser/types.js";
import { getCookies } from "@steipete/sweet-cookie";
import { loadUserConfig } from "../config.js";
import { runProviderDomFlow } from "../browser/providerDomFlow.js";
import { delay } from "../browser/utils.js";
import {
  buildGeminiAppUrl,
  resolveGeminiAccountPathPrefix,
  runGeminiWebWithFallback,
  saveFirstGeminiImageFromOutput,
} from "./client.js";
import { geminiThinkingDomProvider } from "../browser/providers/index.js";
import { resolveGeminiWebModel, type GeminiWebModelId } from "./models.js";
import type { GeminiWebOptions, GeminiWebResponse } from "./types.js";
import { openGeminiBrowserSession } from "./browserSessionManager.js";
import { selectGeminiExecutionMode } from "./executionMode.js";
import type { IGeminiExecutionClient } from "./executionClients.js";

const GEMINI_COOKIE_NAMES = [
  "__Secure-1PSID",
  "__Secure-1PSIDTS",
  "__Secure-1PSIDCC",
  "__Secure-1PAPISID",
  "NID",
  "AEC",
  "SOCS",
  "__Secure-BUCKET",
  "__Secure-ENID",
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "__Secure-3PSID",
  "__Secure-3PSIDTS",
  "__Secure-3PAPISID",
  "SIDCC",
] as const;

const GEMINI_REQUIRED_COOKIES = ["__Secure-1PSID", "__Secure-1PSIDTS"] as const;

interface GeminiCookieLoadResult {
  cookieMap: Record<string, string>;
  warnings: string[];
}

function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

function resolveInvocationPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(process.cwd(), trimmed);
}

function resolveCookieDomain(cookie: { domain?: string; url?: string }): string | null {
  const rawDomain = cookie.domain?.trim();
  if (rawDomain) {
    return rawDomain.startsWith(".") ? rawDomain.slice(1) : rawDomain;
  }
  const rawUrl = cookie.url?.trim();
  if (rawUrl) {
    try {
      return new URL(rawUrl).hostname;
    } catch {
      return null;
    }
  }
  return null;
}

function pickCookieValue<
  T extends { name?: string; value?: string; domain?: string; path?: string; url?: string },
>(cookies: T[], name: string): string | undefined {
  const matches = cookies.filter(
    (cookie) => cookie.name === name && typeof cookie.value === "string",
  );
  if (matches.length === 0) return undefined;

  const preferredDomain = matches.find((cookie) => {
    const domain = resolveCookieDomain(cookie);
    return domain === "google.com" && (cookie.path ?? "/") === "/";
  });
  const googleDomain = matches.find((cookie) =>
    (resolveCookieDomain(cookie) ?? "").endsWith("google.com"),
  );
  return (preferredDomain ?? googleDomain ?? matches[0])?.value;
}

function buildGeminiCookieMap<
  T extends { name?: string; value?: string; domain?: string; path?: string; url?: string },
>(cookies: T[]): Record<string, string> {
  const cookieMap: Record<string, string> = {};
  for (const name of GEMINI_COOKIE_NAMES) {
    const value = pickCookieValue(cookies, name);
    if (value) cookieMap[name] = value;
  }
  return cookieMap;
}

function hasRequiredGeminiCookies(cookieMap: Record<string, string>): boolean {
  return GEMINI_REQUIRED_COOKIES.every((name) => Boolean(cookieMap[name]));
}

const GEMINI_CDP_COOKIE_URLS = [
  "https://gemini.google.com",
  "https://accounts.google.com",
  "https://www.google.com",
];

function isGeminiOrigin(url: string): boolean {
  try {
    return new URL(url).origin === "https://gemini.google.com";
  } catch {
    return false;
  }
}

async function loadGeminiCookiesFromCDP(
  browserConfig: BrowserRunOptions["config"],
  authuser: string | undefined,
  log?: BrowserLogger,
): Promise<GeminiCookieLoadResult> {
  const session = await openGeminiBrowserSession({
    browserConfig,
    keepBrowserDefault: false,
    purpose: "Gemini manual-login cookie extraction (no keychain)",
    log,
  });
  // Keep the window on any failure so the user can finish or fix the sign-in; cleared on success.
  let preserveBrowser = true;
  try {
    const client = session.client;
    const { Network, Page, Runtime } = client;
    await Network.enable({});
    await Page.enable();

    if (authuser) {
      if (
        !Runtime ||
        typeof Runtime.enable !== "function" ||
        typeof Runtime.evaluate !== "function"
      ) {
        throw new Error(
          "Chrome Runtime domain unavailable to verify the configured Gemini account.",
        );
      }
      await Runtime.enable();
    }

    log?.("[gemini-web] Navigating to the configured Gemini account for sign-in/cookie capture...");
    await Page.navigate({ url: buildGeminiAppUrl(authuser) });
    await delay(2_000);

    const pollTimeoutMs = 5 * 60_000;
    const pollIntervalMs = 2_000;
    const deadline = Date.now() + pollTimeoutMs;
    let lastNotice = 0;
    let cookieMap: Record<string, string> = {};

    while (Date.now() < deadline) {
      const { cookies } = await Network.getCookies({ urls: GEMINI_CDP_COOKIE_URLS });
      cookieMap = buildGeminiCookieMap(cookies);

      if (hasRequiredGeminiCookies(cookieMap)) {
        let href: unknown;
        if (authuser) {
          href = (await Runtime?.evaluate({ expression: "location.href", returnByValue: true }))
            ?.result?.value;
          if (typeof href !== "string")
            throw new Error("Gemini did not expose its resolved account URL.");
        }
        // With a selector, wait until the post-login redirect is back on gemini.google.com.
        if (typeof href !== "string" || isGeminiOrigin(href)) {
          if (typeof href === "string") resolveGeminiAccountPathPrefix(href, authuser);
          log?.(
            `[gemini-web] Extracted ${Object.keys(cookieMap).length} Gemini cookie(s) via CDP.`,
          );
          preserveBrowser = false;
          return { cookieMap, warnings: [] };
        }
      }

      const now = Date.now();
      if (now - lastNotice > 10_000) {
        log?.(
          "[gemini-web] Waiting for Google sign-in... please sign in in the opened Chrome window.",
        );
        lastNotice = now;
      }

      await delay(pollIntervalMs);
    }

    throw new Error("Timed out waiting for Google sign-in (5 minutes). Please sign in and retry.");
  } finally {
    await session.close({ preserveBrowser });
  }
}

async function runGeminiThinkingViaBrowser(
  prompt: string,
  thinkingMode: "deep-think" | "extended-thinking",
  browserConfig: BrowserRunOptions["config"],
  authuser: string | undefined,
  log?: BrowserLogger,
): Promise<{ text: string; thoughts: string | null }> {
  const session = await openGeminiBrowserSession({
    browserConfig,
    keepBrowserDefault: true,
    purpose: `Gemini ${thinkingMode}`,
    log,
  });
  let preserveBrowser = false;
  try {
    const client = session.client;
    const { Runtime, Page } = client;
    if (
      !Runtime ||
      typeof Runtime.enable !== "function" ||
      typeof Runtime.evaluate !== "function"
    ) {
      throw new Error("Chrome Runtime domain unavailable for Gemini thinking DOM automation.");
    }
    if (!Page || typeof Page.enable !== "function" || typeof Page.navigate !== "function") {
      throw new Error("Chrome Page domain unavailable for Gemini thinking DOM automation.");
    }
    await Runtime.enable();
    await Page.enable();

    const evaluate = async <T>(expression: string): Promise<T | undefined> => {
      const { result } = await Runtime.evaluate({ expression, returnByValue: true });
      return result?.value as T | undefined;
    };

    log?.("[gemini-web] Navigating to gemini.google.com...");
    await Page.navigate({ url: buildGeminiAppUrl(authuser) });
    await delay(3_000);

    const provider = {
      ...geminiThinkingDomProvider,
      waitForUi: async (ctx: Parameters<typeof geminiThinkingDomProvider.waitForUi>[0]) => {
        preserveBrowser = true; // keep the window if the page is not ready or the account is wrong
        await geminiThinkingDomProvider.waitForUi(ctx);
        if (authuser) {
          const currentUrl = await evaluate<string>("location.href");
          if (!currentUrl) throw new Error("Gemini did not expose its resolved account URL.");
          resolveGeminiAccountPathPrefix(currentUrl, authuser);
        }
        preserveBrowser = false;
      },
    };

    const domResult = await runProviderDomFlow(provider, {
      prompt,
      evaluate,
      delay,
      log,
      state: {
        thinkingMode,
        inputTimeoutMs: browserConfig?.inputTimeoutMs,
        timeoutMs: browserConfig?.timeoutMs,
      },
    });

    log?.(`[gemini-web] Thinking response received (${domResult.text.length} chars).`);
    return domResult;
  } finally {
    await session.close({ preserveBrowser });
  }
}

async function loadGeminiCookiesFromInline(
  browserConfig: BrowserRunOptions["config"],
  log?: BrowserLogger,
): Promise<GeminiCookieLoadResult> {
  const inline = browserConfig?.inlineCookies;
  if (!inline || inline.length === 0) return { cookieMap: {}, warnings: [] };

  const cookieMap = buildGeminiCookieMap(
    inline.filter((cookie): cookie is CookieParam =>
      Boolean(cookie?.name && typeof cookie.value === "string"),
    ),
  );

  if (Object.keys(cookieMap).length > 0) {
    const source = browserConfig?.inlineCookiesSource ?? "inline";
    log?.(
      `[gemini-web] Loaded Gemini cookies from inline payload (${source}): ${Object.keys(cookieMap).length} cookie(s).`,
    );
  } else {
    log?.("[gemini-web] Inline cookie payload provided but no Gemini cookies matched.");
  }

  return { cookieMap, warnings: [] };
}

async function loadGeminiCookiesFromChrome(
  browserConfig: BrowserRunOptions["config"],
  log?: BrowserLogger,
): Promise<GeminiCookieLoadResult> {
  try {
    // Learned: Gemini web relies on Google auth cookies in the *browser* profile, not API keys.
    const profileCandidate =
      browserConfig?.chromeCookiePath ?? browserConfig?.chromeProfile ?? undefined;
    const profile =
      typeof profileCandidate === "string" && profileCandidate.trim().length > 0
        ? profileCandidate.trim()
        : undefined;

    const sources = [
      "https://gemini.google.com",
      "https://accounts.google.com",
      "https://www.google.com",
    ];

    const { cookies, warnings } = await getCookies({
      url: sources[0],
      origins: sources,
      names: [...GEMINI_COOKIE_NAMES],
      browsers: ["chrome"],
      mode: "merge",
      chromeProfile: profile,
      timeoutMs: 5_000,
    });
    if (warnings.length && log?.verbose) {
      log(`[gemini-web] Cookie warnings:\n- ${warnings.join("\n- ")}`);
    }

    const cookieMap = buildGeminiCookieMap(cookies);

    log?.(
      `[gemini-web] Loaded Gemini cookies from Chrome (node): ${Object.keys(cookieMap).length} cookie(s).`,
    );
    return { cookieMap, warnings };
  } catch (error) {
    log?.(
      `[gemini-web] Failed to load Chrome cookies via node: ${error instanceof Error ? error.message : String(error ?? "")}`,
    );
    return { cookieMap: {}, warnings: [] };
  }
}

function formatGeminiCookieError(warnings: string[]): string {
  const base =
    "Gemini browser mode requires Chrome cookies for google.com (missing __Secure-1PSID/__Secure-1PSIDTS).";
  const guidance =
    "Try --browser-manual-login or --browser-inline-cookies-file if local cookie extraction is unavailable.";
  if (warnings.length === 0) {
    return `${base} ${guidance}`;
  }
  return `${base}\nCookie read warnings:\n- ${warnings.join("\n- ")}\n${guidance}`;
}

async function loadGeminiCookies(
  browserConfig: BrowserRunOptions["config"],
  authuser: string | undefined,
  log?: BrowserLogger,
  options?: { preferManualNoKeychain?: boolean },
): Promise<GeminiCookieLoadResult> {
  const inlineResult = await loadGeminiCookiesFromInline(browserConfig, log);
  const hasInlineRequired = hasRequiredGeminiCookies(inlineResult.cookieMap);
  if (hasInlineRequired) {
    return inlineResult;
  }

  const manualNoKeychain =
    Boolean(
      browserConfig?.manualLogin || browserConfig?.attachRunning || browserConfig?.remoteChrome,
    ) || Boolean(options?.preferManualNoKeychain);
  if (manualNoKeychain) {
    log?.("[gemini-web] Using manual-login cookie extraction path (no keychain cookie read).");
    const cdpResult = await loadGeminiCookiesFromCDP(browserConfig, authuser, log);
    return {
      cookieMap: { ...cdpResult.cookieMap, ...inlineResult.cookieMap },
      warnings: [...inlineResult.warnings, ...cdpResult.warnings],
    };
  }

  if (browserConfig?.cookieSync === false && !hasInlineRequired) {
    log?.("[gemini-web] Cookie sync disabled and inline cookies missing Gemini auth tokens.");
    return inlineResult;
  }

  const chromeResult = await loadGeminiCookiesFromChrome(browserConfig, log);
  return {
    cookieMap: { ...chromeResult.cookieMap, ...inlineResult.cookieMap },
    warnings: [...inlineResult.warnings, ...chromeResult.warnings],
  };
}

async function resolveGeminiAuthuser(): Promise<string | undefined> {
  // Keep the raw Google account selector on the host. It must never enter
  // BrowserSessionConfig, remote payloads, or persisted session metadata.
  const { config } = await loadUserConfig({ includeProject: false });
  const selector: unknown = config.browser?.geminiAuthuser;
  if (selector == null) return undefined;
  if (typeof selector === "number") {
    if (!Number.isSafeInteger(selector) || selector < 0) {
      throw new Error(
        "browser.geminiAuthuser must be an email address or a non-negative integer account slot.",
      );
    }
    return String(selector);
  }
  if (typeof selector === "string") return selector.trim() || undefined;
  throw new Error(
    "browser.geminiAuthuser must be an email address or a non-negative integer account slot.",
  );
}

export function createGeminiWebExecutor(
  geminiOptions: GeminiWebOptions,
): (runOptions: BrowserRunOptions) => Promise<BrowserRunResult> {
  return async (runOptions: BrowserRunOptions): Promise<BrowserRunResult> => {
    const startTime = Date.now();
    const log = runOptions.log;

    log?.("[gemini-web] Starting Gemini web executor (TypeScript)");

    const model: GeminiWebModelId = resolveGeminiWebModel(
      runOptions.model ?? runOptions.config?.desiredModel,
      log,
      { allowFallback: geminiOptions.browserMode !== "dom" },
    );
    const geminiAuthuser = await resolveGeminiAuthuser();
    const generateImagePath = resolveInvocationPath(geminiOptions.generateImage);
    const editImagePath = resolveInvocationPath(geminiOptions.editImage);
    const outputPath = resolveInvocationPath(geminiOptions.outputPath);
    const attachmentPaths = (runOptions.attachments ?? []).map((attachment) => attachment.path);

    let prompt = runOptions.prompt;
    if (geminiOptions.aspectRatio && (generateImagePath || editImagePath)) {
      prompt = `${prompt} (aspect ratio: ${geminiOptions.aspectRatio})`;
    }
    if (geminiOptions.youtube) {
      prompt = `${prompt}\n\nYouTube video: ${geminiOptions.youtube}`;
    }
    if (generateImagePath && !editImagePath) {
      prompt = `Generate an image: ${prompt}`;
    }

    const modeSelection = selectGeminiExecutionMode({
      model,
      browserMode: geminiOptions.browserMode,
      attachmentPaths,
      generateImagePath,
      editImagePath,
    });

    const domClient: IGeminiExecutionClient = {
      mode: "dom",
      execute: async () => {
        const thinkingMode =
          model === "gemini-3-pro-deep-think" ? "deep-think" : "extended-thinking";
        log?.(`[gemini-web] Using browser DOM automation for ${thinkingMode}.`);
        const browserResult = await runGeminiThinkingViaBrowser(
          prompt,
          thinkingMode,
          runOptions.config,
          geminiAuthuser,
          log,
        );
        const tookMs = Date.now() - startTime;
        let answerMarkdown = browserResult.text;
        if (geminiOptions.showThoughts && browserResult.thoughts) {
          answerMarkdown = `## Thinking\n\n${browserResult.thoughts}\n\n## Response\n\n${browserResult.text}`;
        }
        log?.(`[gemini-web] Completed in ${tookMs}ms`);
        return {
          answerText: browserResult.text,
          answerMarkdown,
          tookMs,
          answerTokens: estimateTokenCount(browserResult.text),
          answerChars: browserResult.text.length,
        };
      },
    };

    const httpClient: IGeminiExecutionClient = {
      mode: "http",
      execute: async () => {
        runOptions.signal?.throwIfAborted();
        const useNoKeychainPath = Boolean(runOptions.config?.manualLogin);
        const cookieResult = await loadGeminiCookies(runOptions.config, geminiAuthuser, log, {
          preferManualNoKeychain: useNoKeychainPath,
        });
        if (!hasRequiredGeminiCookies(cookieResult.cookieMap)) {
          throw new Error(formatGeminiCookieError(cookieResult.warnings));
        }

        const configTimeout =
          typeof runOptions.config?.timeoutMs === "number" &&
          Number.isFinite(runOptions.config.timeoutMs)
            ? Math.max(1_000, runOptions.config.timeoutMs)
            : null;

        const defaultTimeoutMs = geminiOptions.youtube
          ? 240_000
          : geminiOptions.generateImage || geminiOptions.editImage
            ? 300_000
            : 120_000;

        const timeoutMs = Math.min(configTimeout ?? defaultTimeoutMs, 600_000);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        const deliverySignal = runOptions.signal
          ? AbortSignal.any([controller.signal, runOptions.signal])
          : controller.signal;

        let response: GeminiWebResponse;

        try {
          if (editImagePath) {
            const intro = await runGeminiWebWithFallback({
              prompt: "Here is an image to edit",
              files: [editImagePath],
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            const editPrompt = `Use image generation tool to ${prompt}`;
            const out = await runGeminiWebWithFallback({
              prompt: editPrompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: intro.metadata,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: false,
              image_count: 0,
            };

            const resolvedOutputPath = outputPath ?? generateImagePath ?? "generated.png";
            const imageSave = await saveFirstGeminiImageFromOutput(
              out,
              cookieResult.cookieMap,
              resolvedOutputPath,
              deliverySignal,
            );
            response.has_images = imageSave.saved;
            response.image_count = imageSave.imageCount;
            if (!imageSave.saved) {
              throw new Error(
                `No images generated. Response text:\n${out.text || "(empty response)"}`,
              );
            }
          } else if (generateImagePath) {
            const out = await runGeminiWebWithFallback({
              prompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: false,
              image_count: 0,
            };
            const imageSave = await saveFirstGeminiImageFromOutput(
              out,
              cookieResult.cookieMap,
              generateImagePath,
              deliverySignal,
            );
            response.has_images = imageSave.saved;
            response.image_count = imageSave.imageCount;
            if (!imageSave.saved) {
              throw new Error(
                `No images generated. Response text:\n${out.text || "(empty response)"}`,
              );
            }
          } else {
            const out = await runGeminiWebWithFallback({
              prompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: out.images.length > 0,
              image_count: out.images.length,
            };
          }
        } finally {
          clearTimeout(timeout);
        }

        const answerText = response.text ?? "";
        let answerMarkdown = answerText;

        if (geminiOptions.showThoughts && response.thoughts) {
          answerMarkdown = `## Thinking\n\n${response.thoughts}\n\n## Response\n\n${answerText}`;
        }

        if (response.has_images && response.image_count > 0) {
          const imagePath = generateImagePath || outputPath || "generated.png";
          answerMarkdown += `\n\n*Generated ${response.image_count} image(s). Saved to: ${imagePath}*`;
        }

        const tookMs = Date.now() - startTime;
        log?.(`[gemini-web] Completed in ${tookMs}ms`);

        return {
          answerText,
          answerMarkdown,
          tookMs,
          answerTokens: estimateTokenCount(answerText),
          answerChars: answerText.length,
        };
      },
    };

    if (model === "gemini-3-pro-deep-think" && modeSelection.mode === "http") {
      log?.(
        `[gemini-web] Deep Think DOM path skipped (${modeSelection.reasons.join(", ")} requested); using HTTP/header fallback path.`,
      );
    }

    const executionClient = modeSelection.mode === "dom" ? domClient : httpClient;
    return executionClient.execute();
  };
}
