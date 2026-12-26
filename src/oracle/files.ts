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

  const gitignoreRules = await loadGitignoreRules(
    cwd,
    getExpansionRoots(partitioned, cwd).map(({ root }) => root),
  );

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

// Directory with a .gitignore -> its rules plus the ones inherited from its parents, all
// written relative to cwd.
type GitignoreRules = Map<string, Ignore>;

// Only .gitignore files under cwd that sit on the way to, or inside, a requested path can
// apply to a match, so read those instead of walking the whole cwd tree. Like that walk,
// never look past a symlinked directory.
async function loadGitignoreRules(requestCwd: string, roots: string[]): Promise<GitignoreRules> {
  // Absolute, like the requested roots.
  const cwd = path.resolve(requestCwd);
  const gitignorePaths = new Set<string>();
  const addIfFile = async (dir: string) => {
    const candidate = path.join(dir, ".gitignore");
    try {
      if ((await fs.lstat(candidate)).isFile()) {
        gitignorePaths.add(toPosix(candidate)); // same form fast-glob returns below
      }
    } catch {
      // no .gitignore at this level
    }
  };
  const scanDirs: string[] = [];
  for (const root of roots) {
    if (isWithin(cwd, root)) {
      scanDirs.push(cwd);
      continue;
    }
    if (!isWithin(root, cwd)) {
      continue;
    }
    await addIfFile(cwd);
    const segments = path.relative(cwd, root).split(path.sep);
    let dir = cwd;
    for (let index = 0; index < segments.length; index += 1) {
      dir = path.join(dir, segments[index]);
      const stats = await fs.lstat(dir).catch(() => null);
      if (!stats?.isDirectory()) {
        break; // a file, a symlink, or missing: nothing further down was ever walked
      }
      if (index === segments.length - 1) {
        scanDirs.push(dir);
      } else {
        await addIfFile(dir);
      }
    }
  }
  const outermostDirs = scanDirs
    .sort((a, b) => a.length - b.length)
    .filter((dir, index, dirs) => !dirs.slice(0, index).some((outer) => isWithin(dir, outer)));
  for (const dir of outermostDirs) {
    const found = await fg("**/.gitignore", {
      cwd: dir,
      dot: true,
      absolute: true,
      onlyFiles: true,
      followSymbolicLinks: false,
      suppressErrors: true,
    });
    for (const filePath of found) {
      gitignorePaths.add(filePath);
    }
  }
  const rules: GitignoreRules = new Map();
  // Parents first, so each directory adds its own rules after the ones it inherits: the last
  // matching rule wins, and a deeper .gitignore overrides its parents.
  const orderedPaths = Array.from(gitignorePaths).sort((a, b) => a.length - b.length);
  for (const filePath of orderedPaths) {
    const dir = path.resolve(path.dirname(filePath));
    if (isGitignored(`${dir}${path.sep}`, cwd, rules)) {
      continue; // Git never looks inside an ignored directory
    }
    try {
      const raw = (await fs.readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
      const scope = toPosix(path.relative(cwd, dir));
      const own = raw.split(/\r?\n/).map((line) => scopeGitignoreRule(line, scope));
      const inherited = findGitignoreRules(dir, cwd, rules) ?? [];
      rules.set(dir, ignore({ ignorecase: false }).add(inherited).add(own));
    } catch {
      // Ignore unreadable .gitignore files
    }
  }
  return rules;
}

// The rules of the closest directory, from `dir` up to cwd, that has a .gitignore.
function findGitignoreRules(dir: string, cwd: string, rules: GitignoreRules): Ignore | undefined {
  let current = dir;
  while (!rules.has(current) && current !== cwd && current !== path.dirname(current)) {
    current = path.dirname(current);
  }
  return rules.get(current);
}

// Rewrite a rule from `scope/.gitignore` so it means the same thing in a .gitignore at cwd.
function scopeGitignoreRule(line: string, scope: string): string {
  const negation = line.startsWith("!") ? "!" : "";
  const rule = line.slice(negation.length);
  const name = rule.trimEnd().replace(/\/$/, "");
  if (!scope || !name || line.startsWith("#")) {
    return line;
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
  const relative = toPosix(path.relative(cwd, targetPath));
  const isDirectory = targetPath.endsWith(path.sep);
  const applicable = findGitignoreRules(
    path.dirname(path.resolve(targetPath)),
    path.resolve(cwd),
    rules,
  );
  return relative !== "" && !!applicable?.ignores(isDirectory ? `${relative}/` : relative);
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
