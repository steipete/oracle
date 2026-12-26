import { SEND_BUTTON_SELECTORS } from "../constants.js";
import type { ChromeClient } from "../types.js";
import { buildAttachmentProgressExpression } from "./attachmentProgress.js";
import { buildActiveComposerRootExpression } from "./composerRoot.js";

export interface ImageConversionSnapshot {
  composerId: string;
  visibleRemovalNames: string[];
  uploading: boolean;
  state: "ready" | "disabled" | "missing";
}

export interface VerifiedImageConversion {
  originalName: string;
  displayedName: string;
}

/** Count one physical remove control once even if several selectors match its card. */
export function buildVisibleRemovalNamesExpression(scope: string): string {
  return `(() => {
    const removalScope = ${scope};
    if (!removalScope) return [];
    return Array.from(removalScope.querySelectorAll('button[aria-label]')).flatMap(node => {
      if (!(node instanceof HTMLElement) || node.closest('textarea,[contenteditable="true"]')) return [];
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return [];
      const label = (node.getAttribute('aria-label') ?? '').toLowerCase().replace(/\\s+/g, ' ').trim();
      if (/^remove(?: |$)/.test(label)) {
        if (/^remove (?:file|attachment|image|photo)$/.test(label)) return [''];
        return [label.replace(/^remove (?:file|attachment|image|photo):\\s*/, '').replace(/^remove\\s*/, '')];
      }
      if (/ を削除$/.test(label) && node.closest('[data-composer-attachments]')) {
        return [label.replace(/ を削除$/, '')];
      }
      return [];
    });
  })()`;
}

/** Observe only the visible Active Composer, independent of legacy upload heuristics. */
export function buildImageConversionSnapshotExpression(): string {
  return `(() => {
    const composerNode = ${buildActiveComposerRootExpression()};
    if (!composerNode) return null;
    const ids = globalThis.__oracleImageCompletionComposerIds ??= new WeakMap();
    if (!ids.has(composerNode)) ids.set(composerNode, crypto.randomUUID());
    const visible = node => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const send = ${JSON.stringify(SEND_BUTTON_SELECTORS)}
      .flatMap(selector => Array.from(composerNode.querySelectorAll(selector))).find(visible);
    const state = !send ? 'missing' : (
      send.hasAttribute('disabled') || send.getAttribute('aria-disabled') === 'true' ||
      send.getAttribute('data-disabled') === 'true' || window.getComputedStyle(send).pointerEvents === 'none'
        ? 'disabled' : 'ready'
    );
    return {
      composerId: ids.get(composerNode),
      visibleRemovalNames: ${buildVisibleRemovalNamesExpression("composerNode")},
      uploading: ${buildAttachmentProgressExpression("composerNode")},
      state,
    };
  })()`;
}

function webpAliasOf(original: string, candidate: string): boolean {
  const match = original.match(/^(.+)\.(?:jpe?g|png)$/iu);
  if (!match || !match[1]) return false;
  const stem = match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Do not generalize the attachment filename matcher: only an observed
  // same-stem JPEG/PNG -> WebP provider optimization is relevant here.
  return new RegExp(`^${stem}(?:\\s*\\([0-9]+(?:-[0-9]+)*\\))?\\.webp$`, "iu").test(candidate);
}

export function singleOptimizableImage(names: string[]): string | undefined {
  if (names.length !== 1) return undefined;
  const name = names[0].split(/[\\/]/).pop()?.toLowerCase().replace(/\s+/g, " ").trim();
  return name && /^.+\.(?:jpe?g|png)$/iu.test(name) ? name : undefined;
}

// Start only after cleanup and before setting the native file input. This
// prevents an already-mounted preview from being attributed to a new upload.
export async function captureImageConversionBaseline(
  runtime: ChromeClient["Runtime"],
  names: string[],
): Promise<string | undefined> {
  if (!singleOptimizableImage(names)) return undefined;
  const result = await runtime.evaluate({
    expression: buildImageConversionSnapshotExpression(),
    returnByValue: true,
  });
  const value = result.result?.value as ImageConversionSnapshot | null | undefined;
  if (value?.composerId && value.uploading === false && value.visibleRemovalNames?.length === 0) {
    return value.composerId;
  }
  return undefined;
}

/**
 * Only a continuously observed sole source image in one composer can earn a
 * converted-name receipt. An optimized name seen alone is not a receipt.
 */
export class ImageConversionTracker {
  private composerId: string | undefined;
  private displayedName: string | undefined;
  private readySince: number | undefined;
  private started = false;

  constructor(
    private readonly originalName: string,
    private readonly baselineId: string | undefined,
  ) {}

  observe(
    snapshot: ImageConversionSnapshot | null | undefined,
    now: number,
  ): { wait: boolean; verified?: VerifiedImageConversion } {
    const names = snapshot?.visibleRemovalNames ?? [];
    const name = names.length === 1 ? names[0] : undefined;
    if (
      snapshot?.composerId &&
      snapshot.composerId === this.baselineId &&
      name === this.originalName &&
      snapshot.uploading &&
      snapshot.state !== "missing"
    ) {
      this.started = true;
      this.composerId = snapshot.composerId;
      this.displayedName = this.originalName;
      this.readySince = undefined;
      return { wait: true };
    }
    if (
      this.composerId &&
      snapshot?.composerId === this.composerId &&
      name &&
      snapshot.state !== "missing" &&
      webpAliasOf(this.originalName, name) &&
      (this.displayedName === this.originalName || this.displayedName === name)
    ) {
      this.displayedName = name;
      if (snapshot.uploading || snapshot.state !== "ready") {
        this.readySince = undefined;
        return { wait: true };
      }
      this.readySince ??= now;
      if (now - this.readySince > 1500) {
        return {
          wait: false,
          verified: { originalName: this.originalName, displayedName: name },
        };
      }
      return { wait: true };
    }
    this.composerId = undefined;
    this.displayedName = undefined;
    this.readySince = undefined;
    // The ordinary same-name path remains intact. Once a known source is
    // observed, a loss/replacement cannot degrade into an input-only send.
    if (name === this.originalName && snapshot && !snapshot.uploading) {
      this.started = false;
      return { wait: false };
    }
    // Even if the first observable chip is already the WebP alias, do not
    // allow native file input evidence to attest to the unobserved conversion.
    return {
      wait: this.started || names.some((candidate) => webpAliasOf(this.originalName, candidate)),
    };
  }
}
