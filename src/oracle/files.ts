import fs from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import ignore, { type Ignore } from "ignore";
import type { FileContent, FileSection, MinimalFsModule, FsStats } from "./types.js";
import { FileValidationError } from "./errors.js";

export const DEFAULT_MAX_FILE_SIZE_BYTES = 1 * 1024 * 1024; // 1 MB
const DEFAULT_FS = fs as MinimalFsModule;
const DEFAULT_IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  ".turbo",
  ".next",
  "build",
  "tmp",
]);

interface PartitionedFiles {
  globPatterns: string[];
  excludePatterns: string[];
  literalFiles: string[];
  literalDirectories: string[];
}

export async function readFiles(
  filePaths: string[],
  {
    cwd = process.cwd(),
    fsModule = DEFAULT_FS,
    maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
    readContents = true,
  }: {
    cwd?: string;
    fsModule?: MinimalFsModule;
    maxFileSizeBytes?: number;
    readContents?: boolean;
  } = {},
): Promise<FileContent[]> {
  if (!filePaths || filePaths.length === 0) {
    return [];
  }

  const partitioned = await partitionFileInputs(filePaths, cwd, fsModule);
  const useNativeFilesystem = fsModule === DEFAULT_FS || isNativeFsModule(fsModule);

  let candidatePaths: string[] = [];
  if (useNativeFilesystem) {
    if (
      partitioned.globPatterns.length === 0 &&
      partitioned.excludePatterns.length === 0 &&
      partitioned.literalDirectories.length === 0
    ) {
      candidatePaths = Array.from(new Set(partitioned.literalFiles));
    } else {
      candidatePaths = await expandWithNativeGlob(partitioned, cwd);
    }
  } else {
    if (partitioned.globPatterns.length > 0 || partitioned.excludePatterns.length > 0) {
      throw new Error("Glob patterns and exclusions are only supported for on-disk files.");
    }
    candidatePaths = await expandWithCustomFs(partitioned, fsModule);
  }

  const allowedLiteralDirs = partitioned.literalDirectories
    .map((dir) => path.resolve(dir))
    .filter((dir) => DEFAULT_IGNORED_DIRS.has(path.basename(dir)));
  const allowedLiteralFiles = partitioned.literalFiles.map((file) => path.resolve(file));
  const allowedPaths = new Set([...allowedLiteralDirs, ...allowedLiteralFiles]);
  const rootByPath = await assignExpansionRoots(
    candidatePaths,
    getExpansionRoots(partitioned, cwd),
    cwd,
    partitioned.excludePatterns,
  );
  const ignoredWhitelist = await buildIgnoredWhitelist(candidatePaths, rootByPath, cwd, fsModule);
  const ignoredLog = new Set<string>();
  const filteredCandidates = candidatePaths.filter((filePath) => {
    const ignoredDir = findIgnoredAncestor(
      filePath,
      cwd,
      rootByPath,
      allowedPaths,
      ignoredWhitelist,
    );
    if (!ignoredDir) {
      return true;
    }
    const displayFile = relativePath(filePath, cwd);
    const key = `${ignoredDir}|${displayFile}`;
    if (!ignoredLog.has(key)) {
      console.log(`Skipping default-ignored path: ${displayFile} (matches ${ignoredDir})`);
      ignoredLog.add(key);
    }
    return false;
  });

  if (filteredCandidates.length === 0) {
    throw new FileValidationError("No files matched the provided --file patterns.", {
      patterns: partitioned.globPatterns,
      excludes: partitioned.excludePatterns,
    });
  }

  const oversized: string[] = [];
  const accepted: string[] = [];
  for (const filePath of filteredCandidates) {
    let stats: FsStats;
    try {
      stats = await fsModule.stat(filePath);
    } catch (error) {
      throw new FileValidationError(
        `Missing file or directory: ${relativePath(filePath, cwd)}`,
        { path: filePath },
        error,
      );
    }
    if (!stats.isFile()) {
      continue;
    }
    if (maxFileSizeBytes && typeof stats.size === "number" && stats.size > maxFileSizeBytes) {
      const relative = path.relative(cwd, filePath) || filePath;
      oversized.push(`${relative} (${formatBytes(stats.size)})`);
      continue;
    }
    accepted.push(filePath);
  }

  if (oversized.length > 0) {
    throw new FileValidationError(
      `The following files exceed the ${formatBytes(maxFileSizeBytes)} limit:\n- ${oversized.join("\n- ")}`,
      {
        files: oversized,
        limitBytes: maxFileSizeBytes,
      },
    );
  }

  const files: FileContent[] = [];
  for (const filePath of accepted) {
    const content = readContents ? await fsModule.readFile(filePath, "utf8") : "";
    files.push({ path: filePath, content });
  }
  return files;
}

async function partitionFileInputs(
  rawPaths: string[],
  cwd: string,
  fsModule: MinimalFsModule,
): Promise<PartitionedFiles> {
  const result: PartitionedFiles = {
    globPatterns: [],
    excludePatterns: [],
    literalFiles: [],
    literalDirectories: [],
  };

  for (const entry of rawPaths) {
    const raw = entry?.trim();
    if (!raw) {
      continue;
    }
    if (raw.startsWith("!")) {
      const normalized = normalizeGlob(raw.slice(1), cwd);
      if (normalized) {
        result.excludePatterns.push(normalized);
      }
      continue;
    }

    if (fg.isDynamicPattern(raw)) {
      result.globPatterns.push(normalizeGlob(raw, cwd));
      continue;
    }

    const absolutePath = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
    let stats: FsStats;
    try {
      stats = await fsModule.stat(absolutePath);
    } catch (error) {
      throw new FileValidationError(
        `Missing file or directory: ${raw}`,
        { path: absolutePath },
        error,
      );
    }
    if (stats.isDirectory()) {
      result.literalDirectories.push(absolutePath);
    } else if (stats.isFile()) {
      result.literalFiles.push(absolutePath);
    } else {
      throw new FileValidationError(`Not a file or directory: ${raw}`, { path: absolutePath });
    }
  }

  return result;
}

// Where each --file input expands from: literal files and directories as given, plus the
// static base of every glob alternative (e.g. `/tmp/pack` for `/tmp/pack/**/*.md`). A glob
// root keeps its pattern, because another input may supply files that sit under it.
type ExpansionRoot = { root: string; pattern?: string };

function getExpansionRoots(partitioned: PartitionedFiles, cwd: string): ExpansionRoot[] {
  const literals = [...partitioned.literalFiles, ...partitioned.literalDirectories].map(
    (entry) => ({ root: path.resolve(entry) }),
  );
  // fast-glob merges brace alternatives under one task base, so take each alternative's own.
  const globs = partitioned.globPatterns.flatMap((pattern) =>
    fg.generateTasks(pattern).flatMap((task) =>
      task.positive.map((alternative) => ({
        root: path.resolve(cwd, fg.generateTasks(alternative)[0]?.base ?? task.base),
        pattern: alternative,
      })),
    ),
  );
  return [...literals, ...globs];
}

// Default ignores count only below the requested directory or glob base, so an ancestor such
// as /tmp in `--file /tmp/pack` does not hide the files the user asked for. Each file is
// measured from the deepest root of an input that matched it. A deeper glob root has to show
// it matched the file (one extra glob run, cached, only when roots overlap); the shallowest
// containing root must be where the file came from.
async function assignExpansionRoots(
  candidatePaths: string[],
  expansionRoots: ExpansionRoot[],
  cwd: string,
  excludePatterns: string[],
): Promise<Map<string, string>> {
  const patternsByRoot = new Map<string, string[] | null>(); // null: a literal input owns the root
  for (const { root, pattern } of expansionRoots) {
    const patterns = patternsByRoot.get(root);
    if (patterns !== null) {
      patternsByRoot.set(root, pattern === undefined ? null : [...(patterns ?? []), pattern]);
    }
  }
  const roots = Array.from(patternsByRoot.keys()).sort((a, b) => b.length - a.length);
  const globMatches = new Map<string, Promise<Set<string>>>();
  const matchesGlob = async (pattern: string, absolute: string) => {
    if (!globMatches.has(pattern)) {
      const found = fg(pattern, {
        cwd,
        dot: true,
        ignore: excludePatterns,
        onlyFiles: true,
        followSymbolicLinks: false,
        suppressErrors: true,
      }).then((matches) => new Set(matches.map((match) => path.resolve(cwd, match))));
      globMatches.set(pattern, found);
    }
    return (await globMatches.get(pattern))?.has(absolute) ?? false;
  };
  const rootByPath = new Map<string, string>();
  for (const filePath of candidatePaths) {
    const absolute = path.resolve(filePath);
    const containing = roots.filter((root) => isWithin(absolute, root));
    let chosen = containing.at(-1) ?? cwd;
    for (const root of containing.slice(0, -1)) {
      const patterns = patternsByRoot.get(root);
      if (patterns === null || patterns === undefined) {
        chosen = root;
        break;
      }
      let matched = false;
      for (const pattern of patterns) {
        if (await matchesGlob(pattern, absolute)) {
          matched = true;
          break;
        }
      }
      if (matched) {
        chosen = root;
        break;
      }
    }
    rootByPath.set(absolute, chosen);
  }
  return rootByPath;
}

function isWithin(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

async function expandWithNativeGlob(partitioned: PartitionedFiles, cwd: string): Promise<string[]> {
  const patterns = [
    ...partitioned.globPatterns,
    ...partitioned.literalFiles.map((absPath) => toPosixRelativeOrBasename(absPath, cwd)),
    ...partitioned.literalDirectories.map((absDir) =>
      makeDirectoryPattern(toPosixRelative(absDir, cwd)),
    ),
  ].filter(Boolean);

  if (patterns.length === 0) {
    return [];
  }

  const dotfileOptIn = patterns.some((pattern) => includesDotfileSegment(pattern));

  const matches = (await fg(patterns, {
    cwd,
    absolute: false,
    dot: true,
    ignore: partitioned.excludePatterns,
    onlyFiles: true,
    followSymbolicLinks: false,
    suppressErrors: true,
  })) as string[];
  const resolved = matches.map((match) => path.resolve(cwd, match));
  const gitignoreRules = await loadGitignoreRules(cwd, [
    ...resolved,
    ...partitioned.literalDirectories,
    ...partitioned.literalFiles,
  ]);
  const filtered = resolved.filter((filePath) => !isGitignored(filePath, cwd, gitignoreRules));
  for (const dir of partitioned.literalDirectories) {
    warnIfGitignored(`${path.resolve(dir)}${path.sep}`, cwd, gitignoreRules);
  }
  for (const file of partitioned.literalFiles) {
    warnIfGitignored(file, cwd, gitignoreRules);
  }
  const finalFiles = dotfileOptIn
    ? filtered
    : filtered.filter((filePath) => !path.basename(filePath).startsWith("."));
  return Array.from(new Set(finalFiles));
}

type GitignoreRules = Map<string, Ignore | undefined>;

// Git wildmatch consumes bytes. A single '?' must not match a multibyte
// character, especially in a negation that would expose an ignored file.
function gitignoreBytes(value: string): string {
  return Buffer.from(value, "utf8").toString("latin1");
}

// Walk only the ancestors of actual matches, once per spelling. A glob can
// return a different case alias on Windows, or a literal backslash on POSIX.
// A second glob for .gitignore files can silently lose either distinction.
async function loadGitignoreRules(requestCwd: string, targets: string[]): Promise<GitignoreRules> {
  const cwd = path.resolve(requestCwd);
  const rules: GitignoreRules = new Map();
  const skip = new Set<string>();
  for (const target of targets) {
    if (!isWithin(target, cwd)) continue;
    const pending: string[] = [];
    let current = path.dirname(path.resolve(target));
    while (!rules.has(current) && isWithin(current, cwd)) {
      pending.unshift(current);
      if (path.relative(cwd, current) === "") break;
      current = path.dirname(current);
    }
    for (const dir of pending) {
      const parent = path.dirname(dir);
      const inherited = rules.get(parent);
      rules.set(dir, inherited);
      const scope = gitignorePath(cwd, dir);
      // Windows path.relative folds case, even on case-sensitive volumes.
      if (!scope && dir !== cwd) {
        const root = await fs.stat(cwd, { bigint: true });
        const alias = await fs.stat(dir, { bigint: true });
        if (root.dev !== alias.dev || root.ino !== alias.ino) {
          skip.add(dir);
          continue;
        }
      }
      if (
        scope &&
        (skip.has(parent) ||
          inherited?.ignores(gitignoreBytes(scope + "/")) ||
          !(await fs.lstat(dir)).isDirectory())
      ) {
        // Git doesn't read rules beneath ignored directories or symlinks.
        skip.add(dir);
        continue;
      }
      const file = path.join(dir, ".gitignore");
      const stats = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!stats?.isFile()) continue;
      const raw = await fs.readFile(file, "utf8");
      const own = raw
        .replace(/^\uFEFF/, "")
        // The matcher itself removes one CR per line. Preserve any literal CR before it.
        .split("\n")
        .map((line) => gitignoreBytes(scopeGitignoreRule(line, scope)));
      rules.set(
        dir,
        ignore({ ignorecase: false })
          .add(inherited ?? [])
          .add(own),
      );
    }
  }
  return rules;
}

// A backslash is a literal filename character on POSIX and a separator on Windows.
function gitignorePath(cwd: string, target: string): string {
  return path.relative(cwd, target).split(path.sep).join("/");
}

// Rewrite a rule from `scope/.gitignore` so it means the same thing in a .gitignore at cwd.
function scopeGitignoreRule(line: string, scope: string): string {
  const negation = line.startsWith("!") ? "!" : "";
  const pattern = line.slice(negation.length);
  // Git treats an escaped interior slash as a separator for the next
  // globstar. After a globstar the slash itself still has to match.
  const rule = pattern.replace(
    /(?<!\\)(\\+)\/(?! *\r?$)/g,
    (part, escapes: string, index: number) => {
      if (!index || escapes.length % 2 === 0) return part;
      const before = pattern.slice(0, index);
      if (escapes.length === 1 && /(?:^|\/)\*{2,}$/.test(before)) return "/*/";
      return pattern.startsWith("**", index + part.length) ? escapes.slice(0, -1) + "/" : part;
    },
  );
  const name = rule.replace(/\r$/, "").replace(/ +$/, "").replace(/\/$/, "");
  if (!scope || !name || line.startsWith("#")) {
    return negation + rule;
  }
  const prefix = scope.replace(/[\\*?[]/g, "\\$&");
  // Without a slash before its end, a rule matches at any depth.
  return `${negation}/${prefix}/${name.includes("/") ? rule.replace(/^\//, "") : `**/${rule}`}`;
}

// A directory path has to end with a separator, or rules such as `logs/` do not match it.
function isGitignored(targetPath: string, cwd: string, rules: GitignoreRules): boolean {
  if (!isWithin(targetPath, cwd)) {
    return false;
  }
  const isDirectory = targetPath.endsWith(path.sep);
  const applicable = rules.get(path.dirname(path.resolve(targetPath)));
  if (!applicable) return false;
  const relative = gitignoreBytes(gitignorePath(cwd, targetPath));
  return relative !== "" && applicable.ignores(isDirectory ? `${relative}/` : relative);
}

function warnIfGitignored(targetPath: string, cwd: string, rules: GitignoreRules): void {
  if (isGitignored(targetPath, cwd, rules)) {
    console.warn(`Skipping gitignored path: ${relativePath(targetPath, cwd)}`);
  }
}

async function buildIgnoredWhitelist(
  filePaths: string[],
  rootByPath: Map<string, string>,
  cwd: string,
  fsModule: MinimalFsModule,
): Promise<Set<string>> {
  const whitelist = new Set<string>();
  for (const filePath of filePaths) {
    const absolute = path.resolve(filePath);
    const root = rootByPath.get(absolute) ?? cwd;
    const rel = path.relative(root, absolute);
    const parts = rel.split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i];
      if (!DEFAULT_IGNORED_DIRS.has(part)) {
        continue;
      }
      const dirPath = path.resolve(root, ...parts.slice(0, i + 1));
      if (whitelist.has(dirPath)) {
        continue;
      }
      try {
        const stats = await fsModule.stat(path.join(dirPath, ".gitignore"));
        if (stats.isFile()) {
          whitelist.add(dirPath);
        }
      } catch {
        // no .gitignore at this level; keep ignored
      }
    }
  }
  return whitelist;
}

function findIgnoredAncestor(
  filePath: string,
  cwd: string,
  rootByPath: Map<string, string>,
  allowedPaths: Set<string>,
  ignoredWhitelist: Set<string>,
): string | null {
  const absolute = path.resolve(filePath);
  if (
    Array.from(allowedPaths).some(
      (allowed) => absolute === allowed || absolute.startsWith(`${allowed}${path.sep}`),
    )
  ) {
    return null; // explicitly requested path overrides default ignore when the ignored dir itself was passed
  }
  const root = rootByPath.get(absolute) ?? cwd;
  const rel = path.relative(root, absolute);
  const parts = rel.split(path.sep);
  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx];
    if (!DEFAULT_IGNORED_DIRS.has(part)) {
      continue;
    }
    const ignoredDir = path.resolve(root, parts.slice(0, idx + 1).join(path.sep));
    if (ignoredWhitelist.has(ignoredDir)) {
      continue;
    }
    return part;
  }
  return null;
}

function includesDotfileSegment(pattern: string): boolean {
  const segments = pattern.split("/");
  return segments.some((segment) => segment.startsWith(".") && segment.length > 1);
}

async function expandWithCustomFs(
  partitioned: PartitionedFiles,
  fsModule: MinimalFsModule,
): Promise<string[]> {
  const paths = new Set<string>();
  partitioned.literalFiles.forEach((file) => {
    paths.add(file);
  });
  for (const directory of partitioned.literalDirectories) {
    const nested = await expandDirectoryRecursive(directory, fsModule);
    nested.forEach((entry) => {
      paths.add(entry);
    });
  }
  return Array.from(paths);
}

async function expandDirectoryRecursive(
  directory: string,
  fsModule: MinimalFsModule,
): Promise<string[]> {
  const entries = await fsModule.readdir(directory);
  const results: string[] = [];
  for (const entry of entries) {
    const childPath = path.join(directory, entry);
    const stats = await fsModule.stat(childPath);
    if (stats.isDirectory()) {
      results.push(...(await expandDirectoryRecursive(childPath, fsModule)));
    } else if (stats.isFile()) {
      results.push(childPath);
    }
  }
  return results;
}

function makeDirectoryPattern(relative: string): string {
  if (relative === "." || relative === "") {
    return "**/*";
  }
  return `${stripTrailingSlashes(relative)}/**/*`;
}

function isNativeFsModule(fsModule: MinimalFsModule): boolean {
  return (
    (fsModule as unknown as Record<string, unknown>).__nativeFs === true ||
    (fsModule.readFile === DEFAULT_FS.readFile &&
      fsModule.stat === DEFAULT_FS.stat &&
      fsModule.readdir === DEFAULT_FS.readdir)
  );
}

function normalizeGlob(pattern: string, cwd: string): string {
  if (!pattern) {
    return "";
  }
  let normalized = pattern;
  if (path.isAbsolute(normalized)) {
    normalized = path.relative(cwd, normalized);
  }
  normalized = toPosix(normalized);
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function toPosixRelative(absPath: string, cwd: string): string {
  const relative = path.relative(cwd, absPath);
  if (!relative) {
    return ".";
  }
  return toPosix(relative);
}

function toPosixRelativeOrBasename(absPath: string, cwd: string): string {
  const relative = path.relative(cwd, absPath);
  return toPosix(relative || path.basename(absPath));
}

function stripTrailingSlashes(value: string): string {
  const normalized = toPosix(value);
  return normalized.replace(/\/+$/g, "");
}

function formatBytes(size: number): string {
  if (size >= 1024 * 1024) {
    return `${formatScaled(size / (1024 * 1024))} MB`;
  }
  if (size >= 1024) {
    return `${formatScaled(size / 1024)} KB`;
  }
  return `${size} B`;
}

function formatScaled(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

export function normalizeMaxFileSizeBytes(
  value: number | string | undefined | null,
  source = "max file size",
): number | undefined {
  if (value == null || value === "") {
    return undefined;
  }
  const parsed =
    typeof value === "number"
      ? value
      : Number.parseInt(typeof value === "string" ? value.trim() : String(value), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${source} must be a positive integer number of bytes.`);
  }
  return parsed;
}

function relativePath(targetPath: string, cwd: string): string {
  const relative = path.relative(cwd, targetPath);
  return relative || targetPath;
}

function formatLegacyFileSection(index: number, displayPath: string, content: string): string {
  return [`### File ${index}: ${displayPath}`, "```", content.trimEnd(), "```"].join("\n");
}

export function createFileSections(files: FileContent[], cwd = process.cwd()): FileSection[] {
  return files.map((file, index) => {
    const relative = toPosix(path.relative(cwd, file.path) || file.path);
    const sectionText = formatLegacyFileSection(index + 1, relative, file.content);
    return {
      index: index + 1,
      absolutePath: file.path,
      displayPath: relative,
      sectionText,
      content: file.content,
    };
  });
}
