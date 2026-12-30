import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserBundleFormat, RunOracleOptions } from "../oracle.js";
import {
  readFiles,
  createFileSections,
  FileValidationError,
  MODEL_CONFIGS,
  TOKENIZER_OPTIONS,
  formatFileSections,
} from "../oracle.js";
import { isKnownModel } from "../oracle/modelResolver.js";
import { buildPromptMarkdown } from "../oracle/promptAssembly.js";
import type { BrowserAttachment } from "./types.js";
import type { FileSectionInput } from "../oracle/markdown.js";
import { createStoredZip } from "./zipBundle.js";
import {
  buildAttachmentBasenameCollisionDetails,
  findAttachmentBasenameCollisions,
  formatAttachmentBasenameCollisionMessage,
} from "./attachmentValidation.js";

const DEFAULT_BROWSER_INLINE_CHAR_BUDGET = 60_000;
const MAX_BROWSER_ATTACHMENTS = 10;
const MAX_BROWSER_ZIP_BUNDLE_BYTES = 128 * 1024 * 1024;

const MEDIA_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".m4v",
  ".mp3",
  ".wav",
  ".aac",
  ".flac",
  ".ogg",
  ".m4a",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".heic",
  ".heif",
  ".pdf",
]);

const ARCHIVE_EXTENSIONS = new Set([
  ".7z",
  ".aab",
  ".apk",
  ".br",
  ".bz2",
  ".cab",
  ".crx",
  ".deb",
  ".dmg",
  ".doc",
  ".docx",
  ".ear",
  ".epub",
  ".gz",
  ".ipa",
  ".iso",
  ".jar",
  ".lz",
  ".lz4",
  ".msi",
  ".odp",
  ".ods",
  ".odt",
  ".pkg",
  ".ppt",
  ".pptx",
  ".rar",
  ".rpm",
  ".tar",
  ".tgz",
  ".war",
  ".whl",
  ".xls",
  ".xlsx",
  ".xz",
  ".xpi",
  ".zip",
  ".zipx",
  ".zst",
]);

export function isMediaFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_EXTENSIONS.has(ext);
}

export function isRawUploadFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_EXTENSIONS.has(ext) || ARCHIVE_EXTENSIONS.has(ext);
}

export interface BrowserPendingFallbackBundle {
  format: Exclude<BrowserBundleFormat, "auto">;
  scope: "text-only" | "all";
}

export interface BrowserPromptArtifacts {
  markdown: string;
  composerText: string;
  estimatedInputTokens: number;
  attachments: BrowserAttachment[];
  inlineFileCount: number;
  tokenEstimateIncludesInlineFiles: boolean;
  attachmentsPolicy: "auto" | "never" | "always";
  attachmentMode: "inline" | "upload" | "bundle";
  fallback?: {
    composerText: string;
    attachments: BrowserAttachment[];
    bundled?: BrowserBundleMetadata | null;
    pendingBundle?: BrowserPendingFallbackBundle | null;
  } | null;
  bundled?: BrowserBundleMetadata | null;
}

export interface BrowserBundleMetadata {
  originalCount: number;
  bundlePath: string;
  format?: BrowserBundleFormat;
}

interface AssemblePromptDeps {
  cwd?: string;
  readFilesImpl?: typeof readFiles;
  tokenizeImpl?: (typeof MODEL_CONFIGS)["gpt-5.1"]["tokenizer"];
}

type BrowserBundleScope = "none" | BrowserPendingFallbackBundle["scope"];

interface BundleInputs extends BrowserPendingFallbackBundle {
  sections: FileSectionInput[];
  textAttachments: BrowserAttachment[];
  rawUploadAttachments: BrowserAttachment[];
}

const GENERATED_BUNDLE_DIR_PREFIX = "oracle-browser-bundle-";
const pendingFallbackBundles = new WeakMap<BrowserPromptArtifacts, BundleInputs>();

function resolveBrowserBundleScope(
  format: BrowserPendingFallbackBundle["format"],
  bundleRequested: boolean,
  rawAttachmentCount: number,
  textAttachmentCount: number,
): BrowserBundleScope {
  const attachmentCount = textAttachmentCount + rawAttachmentCount;
  if (attachmentCount === 0) {
    return "none";
  }

  if (format === "text") {
    if (textAttachmentCount === 0) {
      return "none";
    }
    const shouldBundleText =
      bundleRequested || textAttachmentCount > 1 || attachmentCount > MAX_BROWSER_ATTACHMENTS;
    return shouldBundleText ? "text-only" : "none";
  }

  if (bundleRequested) {
    return "all";
  }

  // Keep native uploads separate if a single source ZIP fits alongside them.
  if (textAttachmentCount > 1) {
    return rawAttachmentCount + 1 <= MAX_BROWSER_ATTACHMENTS ? "text-only" : "all";
  }

  return attachmentCount > MAX_BROWSER_ATTACHMENTS ? "all" : "none";
}

/** The text Oracle types into ChatGPT before it adds any file content. */
export function browserComposerPrompt({
  system,
  prompt,
}: Partial<Pick<RunOracleOptions, "system" | "prompt">>): string {
  return [system?.trim(), prompt?.trim()].filter(Boolean).join("\n\n");
}

function appendZipBundleInstruction(
  composerText: string,
  originalCount: number,
  bundlePath: string,
): string {
  const fileLabel = originalCount === 1 ? "file" : "files";
  const instruction = [
    `The attached \`${path.basename(bundlePath)}\` contains ${originalCount} selected ${fileLabel} with relative paths preserved.`,
    "Extract it into a temporary directory, then inspect the resulting file tree with filesystem and search tools before answering.",
  ].join(" ");
  return [composerText, instruction].filter(Boolean).join("\n\n").trim();
}

function assertAttachmentCount(attachmentCount: number, format: BrowserBundleFormat): void {
  if (attachmentCount <= MAX_BROWSER_ATTACHMENTS) return;
  throw new Error(
    `Browser upload has ${attachmentCount} attachments after applying bundle format "${format}". Use --browser-bundle-format auto or zip to stay within the ${MAX_BROWSER_ATTACHMENTS}-attachment limit.`,
  );
}

function assertUniqueAttachmentBasenames(attachments: BrowserAttachment[], cwd: string): void {
  const collisions = findAttachmentBasenameCollisions(attachments);
  if (collisions.length === 0) return;

  const details = buildAttachmentBasenameCollisionDetails(collisions, (attachment) =>
    path.isAbsolute(attachment.path) ? attachment.path : path.resolve(cwd, attachment.path),
  );
  throw new FileValidationError(
    formatAttachmentBasenameCollisionMessage("Browser upload", details.collisions),
    { ...details },
  );
}

async function writeBrowserBundle(
  { sections, textAttachments, format, scope, rawUploadAttachments }: BundleInputs,
  composerText: string,
  bundleParentDir = os.tmpdir(),
) {
  const nativeAttachments = scope === "text-only" ? rawUploadAttachments : [];
  assertAttachmentCount(1 + nativeAttachments.length, format);
  assertUniqueAttachmentBasenames(nativeAttachments, process.cwd());
  const reservedNames = new Set(nativeAttachments.map((a) => path.basename(a.path).toLowerCase()));
  const extension = format === "zip" ? "zip" : "txt";
  let bundleName = `attachments-bundle.${extension}`;
  for (let suffix = 2; reservedNames.has(bundleName); suffix += 1) {
    bundleName = `attachments-bundle-${suffix}.${extension}`;
  }
  const tokenEstimateText = formatFileSections(sections, {
    lineNumbers: format === "text",
    trailingNewline: true,
  });
  let content: string | Buffer = tokenEstimateText;
  let originalCount = sections.length;
  if (format === "zip") {
    const sources =
      scope === "all" ? [...textAttachments, ...rawUploadAttachments] : textAttachments;
    originalCount = sources.length;
    const totalBytes = sources.reduce((total, source) => total + (source.sizeBytes ?? 0), 0);
    if (totalBytes > MAX_BROWSER_ZIP_BUNDLE_BYTES) {
      throw new Error(
        `Browser ZIP bundle inputs exceed the ${MAX_BROWSER_ZIP_BUNDLE_BYTES}-byte in-memory limit.`,
      );
    }
    content = createStoredZip(
      await Promise.all(
        sources.map(async (source) => ({
          path: source.displayPath,
          content: await fs.readFile(source.path),
        })),
      ),
    );
  }

  const bundleDir = await fs.mkdtemp(path.join(bundleParentDir, GENERATED_BUNDLE_DIR_PREFIX));
  const bundlePath = path.join(bundleDir, bundleName);
  try {
    await fs.writeFile(bundlePath, content);
  } catch (error) {
    await fs.rm(bundleDir, { recursive: true, force: true });
    throw error;
  }
  const attachment: BrowserAttachment = {
    path: bundlePath,
    displayPath: bundlePath,
    sizeBytes: Buffer.byteLength(content),
    generatedBundle: true,
  };
  return {
    attachments: [attachment, ...nativeAttachments],
    bundled: { originalCount, bundlePath, format },
    composerText:
      format === "zip"
        ? appendZipBundleInstruction(composerText, originalCount, bundlePath)
        : composerText,
    tokenEstimateText,
  };
}

function generatedBundleDirectory(attachment: BrowserAttachment): string | null {
  if (!attachment.generatedBundle) return null;
  const dir = path.dirname(attachment.path);
  return path.basename(dir).startsWith(GENERATED_BUNDLE_DIR_PREFIX) ? dir : null;
}

export function listGeneratedBrowserBundleDirs(artifacts: BrowserPromptArtifacts): string[] {
  const dirs = new Set<string>();
  for (const attachment of [...artifacts.attachments, ...(artifacts.fallback?.attachments ?? [])]) {
    const dir = generatedBundleDirectory(attachment);
    if (dir) dirs.add(dir);
  }
  return [...dirs];
}

export async function cleanupGeneratedBrowserBundles(
  artifacts: BrowserPromptArtifacts,
): Promise<void> {
  await Promise.all(
    listGeneratedBrowserBundleDirs(artifacts).map((dir) =>
      fs.rm(dir, { recursive: true, force: true }),
    ),
  );
}

export async function materializeBrowserFallback(
  artifacts: BrowserPromptArtifacts,
): Promise<BrowserPromptArtifacts["fallback"]> {
  const pending = pendingFallbackBundles.get(artifacts);
  if (!pending || !artifacts.fallback) {
    return artifacts.fallback ?? null;
  }
  pendingFallbackBundles.delete(artifacts);
  const applied = await writeBrowserBundle(pending, artifacts.fallback.composerText);
  artifacts.fallback.composerText = applied.composerText;
  artifacts.fallback.attachments = applied.attachments;
  artifacts.fallback.bundled = applied.bundled;
  artifacts.fallback.pendingBundle = null;
  return artifacts.fallback;
}

export async function materializeStagedFallbackBundle({
  composerText,
  attachments,
  format,
  scope,
  bundleParentDir,
}: {
  composerText: string;
  attachments: BrowserAttachment[];
  format: BrowserPendingFallbackBundle["format"];
  scope: BrowserPendingFallbackBundle["scope"];
  bundleParentDir?: string;
}): Promise<{
  composerText: string;
  attachments: BrowserAttachment[];
  bundled: BrowserBundleMetadata;
}> {
  const textAttachments = attachments.filter((attachment) => !isRawUploadFile(attachment.path));
  const rawUploadAttachments = attachments.filter((attachment) => isRawUploadFile(attachment.path));
  const sections = await Promise.all(
    textAttachments.map(async ({ path, displayPath }) => ({
      displayPath,
      content: await fs.readFile(path, "utf8"),
    })),
  );
  return writeBrowserBundle(
    { sections, textAttachments, format, scope, rawUploadAttachments },
    composerText,
    bundleParentDir,
  );
}

export async function assembleBrowserPrompt(
  runOptions: RunOracleOptions,
  deps: AssemblePromptDeps = {},
): Promise<BrowserPromptArtifacts> {
  const cwd = deps.cwd ?? process.cwd();
  const readFilesFn = deps.readFilesImpl ?? readFiles;

  const allFilePaths = runOptions.file ?? [];
  const discoveredFiles =
    allFilePaths.length > 0
      ? await readFilesFn(allFilePaths, {
          cwd,
          maxFileSizeBytes: 0,
          readContents: false,
        })
      : [];
  const textFilePaths = discoveredFiles
    .filter((file) => !isRawUploadFile(file.path))
    .map((file) => file.path);
  const rawUploadFiles = discoveredFiles.filter((file) => isRawUploadFile(file.path));
  const maxFileSizeBytes = runOptions.maxFileSizeBytes;

  const rawUploadAttachments: BrowserAttachment[] = await Promise.all(
    rawUploadFiles.map(async ({ path: filePath }) => {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
      const stats = await fs.stat(resolvedPath);
      if (maxFileSizeBytes && stats.size > maxFileSizeBytes) {
        throw new FileValidationError(
          `The following file exceeds the ${maxFileSizeBytes}-byte limit:\n- ${
            path.relative(cwd, resolvedPath) || resolvedPath
          } (${stats.size} bytes)`,
          {
            files: [resolvedPath],
            limitBytes: maxFileSizeBytes,
          },
        );
      }
      return {
        path: resolvedPath,
        displayPath: path.relative(cwd, resolvedPath) || path.basename(resolvedPath),
        sizeBytes: stats.size,
      };
    }),
  );

  const files = await readFilesFn(textFilePaths, {
    cwd,
    maxFileSizeBytes: runOptions.maxFileSizeBytes,
  });
  const userPrompt = (runOptions.prompt ?? "").trim();
  const systemPrompt = runOptions.system?.trim() || "";
  const sections = createFileSections(files, cwd);
  const markdown = buildPromptMarkdown(systemPrompt, userPrompt, sections);

  const attachmentsPolicy: "auto" | "never" | "always" = runOptions.browserInlineFiles
    ? "never"
    : (runOptions.browserAttachments ?? "auto");
  const bundleRequested = Boolean(runOptions.browserBundleFiles);
  const requestedFormat = runOptions.browserBundleFormat ?? "auto";
  const format =
    requestedFormat === "auto" ? (rawUploadAttachments.length ? "zip" : "text") : requestedFormat;
  if (attachmentsPolicy === "never" && rawUploadAttachments.length > 0) {
    throw new FileValidationError(
      "Raw or binary files cannot be pasted inline when browser attachments are disabled. Use --browser-attachments auto or always.",
      { files: rawUploadAttachments.map((attachment) => attachment.displayPath) },
    );
  }

  const textAttachments = sections.map((section) => ({
    path: section.absolutePath,
    displayPath: section.displayPath,
    sizeBytes: Buffer.byteLength(section.content, "utf8"),
  }));
  const baseText = browserComposerPrompt(runOptions);
  const inlineBlock = formatFileSections(sections);
  const inlineText = [baseText, inlineBlock].filter(Boolean).join("\n\n").trim();
  const inline =
    attachmentsPolicy === "never" ||
    (attachmentsPolicy === "auto" &&
      !bundleRequested &&
      (inlineText.length <= DEFAULT_BROWSER_INLINE_CHAR_BUDGET || sections.length === 0));
  const scopeFor = (textCount: number) =>
    resolveBrowserBundleScope(format, bundleRequested, rawUploadAttachments.length, textCount);
  const inputs = { sections, textAttachments, rawUploadAttachments };
  const scope = scopeFor(inline ? 0 : textAttachments.length);
  const bundle =
    scope === "none" ? null : await writeBrowserBundle({ ...inputs, format, scope }, baseText);
  const attachments = bundle?.attachments ?? [
    ...(inline ? [] : textAttachments),
    ...rawUploadAttachments,
  ];
  if (!bundle) assertAttachmentCount(attachments.length, format);
  try {
    assertUniqueAttachmentBasenames(attachments, cwd);

    const inlineFileCount = inline && !bundle ? sections.length : 0;
    const tokenEstimateIncludesInlineFiles = inlineFileCount > 0 && Boolean(inlineBlock);
    const modelConfig = isKnownModel(runOptions.model)
      ? MODEL_CONFIGS[runOptions.model]
      : MODEL_CONFIGS["gpt-5.1"];
    const tokenizer = deps.tokenizeImpl ?? modelConfig.tokenizer;
    const tokenizerUserSections = [userPrompt];
    if (tokenEstimateIncludesInlineFiles) tokenizerUserSections.push(inlineBlock);
    if (bundle && format === "zip") {
      const { originalCount, bundlePath } = bundle.bundled;
      tokenizerUserSections.push(appendZipBundleInstruction("", originalCount, bundlePath));
    }
    const tokenizerUserContent = tokenizerUserSections
      .filter((value) => Boolean(value?.trim()))
      .join("\n\n")
      .trim();
    const tokenizerMessages: Array<{ role: "user" | "system"; content: string }> = [];
    if (systemPrompt) tokenizerMessages.push({ role: "system", content: systemPrompt });
    if (tokenizerUserContent || !systemPrompt) {
      tokenizerMessages.push({ role: "user", content: tokenizerUserContent });
    }
    let estimatedInputTokens = tokenizer(tokenizerMessages, TOKENIZER_OPTIONS);
    if (!tokenEstimateIncludesInlineFiles && sections.length > 0) {
      const attachmentText =
        bundle?.tokenEstimateText ?? formatFileSections(sections, { lineNumbers: false });
      const attachmentTokens = tokenizer(
        [{ role: "user", content: attachmentText }],
        TOKENIZER_OPTIONS,
      );
      estimatedInputTokens += attachmentTokens;
    }

    let fallback: BrowserPromptArtifacts["fallback"] = null;
    if (attachmentsPolicy === "auto" && inline && sections.length > 0) {
      const fallbackScope = scopeFor(textAttachments.length);
      fallback = {
        composerText: baseText,
        attachments: [...textAttachments, ...rawUploadAttachments],
        bundled: null,
        pendingBundle: fallbackScope === "none" ? null : { format, scope: fallbackScope },
      };
      if (!fallback.pendingBundle) assertAttachmentCount(fallback.attachments.length, format);
    }

    const artifacts: BrowserPromptArtifacts = {
      markdown,
      composerText: bundle?.composerText ?? (inline ? inlineText : baseText),
      estimatedInputTokens,
      attachments,
      inlineFileCount,
      tokenEstimateIncludesInlineFiles,
      attachmentsPolicy,
      attachmentMode: bundle
        ? "bundle"
        : attachments.length || (!inline && !bundleRequested)
          ? "upload"
          : "inline",
      fallback,
      bundled: bundle?.bundled ?? null,
    };
    if (fallback?.pendingBundle) {
      pendingFallbackBundles.set(artifacts, { ...inputs, ...fallback.pendingBundle });
    }
    return artifacts;
  } catch (error) {
    await Promise.all(
      attachments
        .map(generatedBundleDirectory)
        .filter((dir): dir is string => dir !== null)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
    throw error;
  }
}
