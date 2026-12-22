import type { OracleResponse, PreviewMode, UsageSummary } from "./types.js";

export function resolvePreviewMode(value: boolean | string | undefined): PreviewMode | undefined {
  if (value === "json" || value === "full") return value;
  return value ? "summary" : undefined;
}

export function formatTokenCount(value: number): string {
  if (Math.abs(value) >= 1000) {
    const abbreviated = (value / 1000)
      .toFixed(2)
      .replace(/\.0+$/, "")
      .replace(/\.([1-9]*)0$/, ".$1");
    return `${abbreviated}k`;
  }
  return value.toLocaleString();
}

/** An asterisk marks each counter missing from the provider report or saved session. */
export function formatTokenSummary(
  usage: Partial<UsageSummary>,
  reported?: OracleResponse["usage"],
): string {
  const count = (value: number | undefined, actual: number | undefined) =>
    formatTokenCount(value ?? 0) + ((reported ? actual : value) == null ? "*" : "");
  return [
    "↑" + count(usage.inputTokens, reported?.input_tokens),
    "↓" + count(usage.outputTokens, reported?.output_tokens),
    "↻" + count(usage.reasoningTokens, reported?.reasoning_tokens),
    "Δ" + count(usage.totalTokens, reported?.total_tokens),
  ].join(" ");
}
