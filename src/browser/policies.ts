import type { ResolvedBrowserConfig } from "./types.js";
import type { BrowserSessionConfig } from "../sessionManager.js";

export type CookiePlan =
  | { type: "inline"; description: string }
  | { type: "disabled"; description: string }
  | { type: "copy"; description: string };

export const CHROME_COOKIE_SYNC_WARNING =
  "Warning: copying cookies from a live Chrome profile can invalidate that browser's ChatGPT session when tokens rotate. Prefer --browser-manual-login or inline cookies when possible.";

export function shouldSyncBrowserCookies(
  config: Pick<ResolvedBrowserConfig, "cookieSync" | "manualLoginCookieSync">,
  {
    manualLogin,
    profileIsPreSigned = manualLogin,
  }: { manualLogin: boolean; profileIsPreSigned?: boolean },
): boolean {
  const explicitManualLoginSync = manualLogin && config.manualLoginCookieSync === true;
  return config.cookieSync && (!profileIsPreSigned || explicitManualLoginSync);
}

export function buildCookiePlan(config?: BrowserSessionConfig): CookiePlan {
  if (config?.inlineCookies && config.inlineCookies.length > 0) {
    const source = config.inlineCookiesSource ?? "inline";
    return {
      type: "inline",
      description: `Cookies: inline payload (${config.inlineCookies.length}) via ${source}.`,
    };
  }
  if (config?.cookieSync !== true) {
    return {
      type: "disabled",
      description:
        "Cookies: Chrome copy disabled (use --browser-manual-login, inline cookies, or --browser-cookie-sync).",
    };
  }
  const allowlist =
    config?.cookieNames && config.cookieNames.length > 0
      ? config.cookieNames.join(", ")
      : "all from Chrome profile";
  return { type: "copy", description: `Cookies: copy from Chrome (${allowlist}).` };
}
