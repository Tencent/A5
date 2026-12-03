// Ingestion ignore rules.
//
// The decision criterion is NOT "is this binary" but:
//
//     If this file changed, would a natural-language change summary help the
//     agent?
//
// That framing matters because ingestion's real downstream is Diff
// Engine, whose summary agent receives no pre-read content and is told to
// `read` the file itself. Every indexed file change therefore cashes out as an
// LLM call: a `.mp4` makes an agent read garbage, a `pnpm-lock.yaml` makes it
// read 400 diff lines to conclude "someone ran install".
//
// Three decision layers, in strict precedence order (§3.12.3):
//
//   L1 user rules from `.a5ignore`      — final, both directions
//   L2 `@defaults`                      — applies to paths L1 didn't speak to
//   L3 size cap + content sniff         — applies ONLY to paths neither spoke to
//
// L3 must not see paths that L1 unignored, otherwise a user writing `!*.png` to
// recover design assets would have the sniffer immediately re-reject it as
// binary and the `!` would be meaningless. `ignore`'s `test()` returns
// {ignored, unignored} which distinguishes "matched an exclude" from "matched a
// negation" from "no rule matched" — exactly the tri-state this needs.
//
// Scope: these rules gate ACI ingestion only, which is the shared upstream of
// Diff Engine, semantic build, and Autodream. They deliberately do NOT affect
// explicit agent access (`read` / `bash` / `edit` / `write`) — that is
// PermissionManager's job. This is "don't analyze it automatically", not
// access control.

import ignore, { type Ignore } from 'ignore';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { envPositiveInt } from '../shared/env.js';
import { isFileMutationTempBasename } from '../shared/file-mutation-temp.js';

/** User-editable rule file, at the workspace root next to `.gitignore`. */
export const A5IGNORE_BASENAME = '.a5ignore';

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Bytes read from the head of a file when sniffing for binary content. */
const SNIFF_BYTES = 512;

// ── @defaults (§3.12.4) ───────────────────────────────────────────────────

// ① Everything starting with `.`. This single rule subsumes what used to be a
// hand-maintained directory list:.git.svn.hg.idea.vscode.cache
//.terraform.a5.pnpm-store.yarn.next.nuxt.svelte-kit.turbo
//.parcel-cache.venv.mypy_cache.pytest_cache.ruff_cache.tox.gradle.m2
//.nyc_output.Trash.Spotlight-V100.fseventsd.DS_Store.env*.npmrc
//.netrc — plus hidden agent/worktree directories that can hold full repo copies.
//
// This blanket is calibrated to ingestion's cost model, where every surviving
// node eventually cashes out as a model call. Path-only consumers with their own
// byte/file budgets use `DOT_DIRECTORIES` instead (see `pathOnlyIgnoreRules`).
const DOT_PREFIX_RULE = '.*';

/**
 * Dot directories that are worthless to every consumer, not just ingestion:
 * VCS internals and A5's own runtime state. Unlike `DOT_PREFIX_RULE` this does
 * not touch ordinary dotfiles such as `.gitkeep` or `.github/`.
 */
const DOT_DIRECTORIES = ['.a5', '.git', '.svn', '.hg'];

// ② Non-dot directory names. Deliberately excludes `build` / `target` /
// `vendor` / `coverage`: those words have ordinary meanings outside code
// workspaces (a `build` folder in an architecture project), so defaulting them
// to ignored would silently drop real content. They live in `@build` instead.
const DEFAULT_DIRNAMES = [
  'node_modules',
  'dist',
  'venv',
  '__pycache__',
  'bower_components',
  '$RECYCLE.BIN',
];

const IMAGE_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'tiff', 'tif', 'webp', 'avif', 'heic',
  'ico', 'icns', 'psd', 'ai',
];

const VIDEO_EXTENSIONS = [
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v', 'mpg', 'mpeg',
];

const AUDIO_EXTENSIONS = [
  'mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'opus', 'aiff',
];

const ARCHIVE_EXTENSIONS = [
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst', 'jar', 'war',
  'iso', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'whl',
];

const EXECUTABLE_EXTENSIONS = [
  'exe', 'dll', 'so', 'dylib', 'o', 'obj', 'a', 'lib', 'wasm', 'class',
  'pyc', 'pyo', 'node', 'bin',
];

/** Model weights: routinely multiple GB and increasingly common. */
const MODEL_WEIGHT_EXTENSIONS = [
  'safetensors', 'ckpt', 'pt', 'pth', 'onnx', 'h5', 'pb', 'tflite', 'gguf',
];

const FONT_EXTENSIONS = ['ttf', 'otf', 'woff', 'woff2', 'eot'];

const DATABASE_EXTENSIONS = ['db', 'sqlite', 'sqlite3', 'mdb', 'realm'];

const DESIGN_EXTENSIONS = ['sketch', 'fig', 'blend', 'fbx'];

/**
 * Lockfiles are the single largest wasted cost in a code workspace: tens of
 * thousands of lines, changed on every install, zero semantic value, one model
 * call per change.
 */
const LOCKFILE_NAMES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
];

/** Machine-generated text: technically readable, semantically worthless. */
const GENERATED_TEXT_PATTERNS = ['*.min.js', '*.min.css', '*.map'];

const DEFAULT_BINARY_EXTENSIONS = [
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  ...ARCHIVE_EXTENSIONS,
  ...EXECUTABLE_EXTENSIONS,
  ...MODEL_WEIGHT_EXTENSIONS,
  ...FONT_EXTENSIONS,
  ...DATABASE_EXTENSIONS,
  ...DESIGN_EXTENSIONS,
];

function defaultRules(): string[] {
  return [
    DOT_PREFIX_RULE,
    ...DEFAULT_DIRNAMES,
    ...DEFAULT_BINARY_EXTENSIONS.map((ext) => `*.${ext}`),
    ...LOCKFILE_NAMES,
    ...GENERATED_TEXT_PATTERNS,
    'Thumbs.db',
  ];
}

/**
 * The subset of `@defaults` that is worthless to *any* consumer: content that
 * cannot be read as text, machine-generated text, lockfiles, VCS/runtime
 * internals, and dependency trees.
 *
 * Deliberately omits the `.*` blanket, which exists for ingestion's cost model
 * (one model call per surviving node) and would otherwise hide legitimate
 * content such as `.github/workflows/*.yml` or `.gitkeep` from consumers that
 * already bound themselves by bytes and file counts.
 */
export function pathOnlyIgnoreRules(): IngestionIgnoreRules {
  return new IngestionIgnoreRules(
    [
      ...DOT_DIRECTORIES,
      ...DEFAULT_DIRNAMES,
      ...DEFAULT_BINARY_EXTENSIONS.map((ext) => `*.${ext}`),
      ...LOCKFILE_NAMES,
      ...GENERATED_TEXT_PATTERNS,
      'Thumbs.db',
    ],
    undefined,
    { includeDefaults: false },
  );
}

// ── groups (§3.12.5) ──────────────────────────────────────────────────────

// Groups are named built-in constant sets, referenced from `.a5ignore` with an
// `@` prefix. Users cannot define new ones: that would amount to inventing a
// configuration language (where declared? what scope? nestable?), and anyone
// wanting a custom set can just write patterns.
//
// `@media` / `@archive` and friends are deliberately NOT exposed — they are
// already permanently in `@defaults`, and naming them would imply users need
// to write them out.

const CODE_EXTENSIONS = [
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs',
  'php', 'scala', 'clj', 'cljs', 'ex', 'exs', 'erl', 'hs',
  'lua', 'pl', 'pm', 'r', 'm', 'mm', 'dart',
  'vue', 'svelte', 'astro',
  // Web sources belong here: without them `@code` fails to make a front-end
  // project stop indexing its source, which is the issue's core ask.
  'html', 'htm', 'css', 'scss', 'sass', 'less', 'styl',
  'sh', 'bash', 'zsh', 'fish', 'ps1',
  'sql', 'proto', 'graphql', 'gql', 'tf', 'hcl',
];

/** Build-relevant source files that carry no extension. */
const CODE_EXTENSIONLESS_NAMES = [
  'Makefile',
  'Dockerfile',
  'Justfile',
  'Rakefile',
];

// `.json` / `.yaml` deliberately stay OUT of `@code`: in a document workspace a
// `.json` may be exactly the data you care about.
const CONFIG_EXTENSIONS = ['json', 'yaml', 'yml', 'toml', 'ini', 'xml'];

const NOTES_EXTENSIONS = ['md', 'txt', 'rst', 'org', 'adoc', 'tex'];

const DOCS_EXTENSIONS = [
  'pdf', 'docx', 'xlsx', 'pptx', 'epub',
  // Legacy Office / OpenDocument formats are binary containers, but they are
  // documents — a resource workspace's core content, not noise.
  'doc', 'xls', 'ppt', 'rtf', 'odt', 'ods', 'odp',
];

/**
 * Data and log formats that are text but belong to neither `@code` nor a
 * document group. They are listed here purely so L3 treats them as known text
 * (no sniff, no size cap): in a resource workspace a multi-hundred-MB `.csv` is
 * the point, and capping it would silently drop the main content.
 *
 * `.log` is deliberately excluded — a pathologically large log is exactly what
 * the size cap exists for.
 */
const DATA_TEXT_EXTENSIONS = ['csv', 'tsv', 'jsonl', 'ndjson', 'ipynb'];

/** Opt-in replacement for the too-generic names dropped from `@defaults`. */
const BUILD_DIRNAMES = [
  'build', 'target', 'vendor', 'coverage', 'out', 'bin', 'obj',
];

const GROUPS: Record<string, string[]> = {
  code: [
    ...CODE_EXTENSIONS.map((ext) => `*.${ext}`),
    ...CODE_EXTENSIONLESS_NAMES,
  ],
  config: CONFIG_EXTENSIONS.map((ext) => `*.${ext}`),
  notes: NOTES_EXTENSIONS.map((ext) => `*.${ext}`),
  docs: DOCS_EXTENSIONS.map((ext) => `*.${ext}`),
  build: BUILD_DIRNAMES,
};

export const IGNORE_GROUP_NAMES = Object.keys(GROUPS);

/**
 * Extensions we recognize as text content. These skip both the size cap and
 * the content sniff (§3.12.6): a document workspace's PDFs routinely run
 * 5–20 MB and that is precisely the core content, so capping them would break
 * the main use case. "Too large to summarize" is Diff Engine's problem, not
 * ingestion's.
 */
const KNOWN_TEXT_EXTENSIONS = new Set([
  ...NOTES_EXTENSIONS,
  ...DOCS_EXTENSIONS,
  ...CODE_EXTENSIONS,
  ...CONFIG_EXTENSIONS,
  ...DATA_TEXT_EXTENSIONS,
]);

// ── content sniff (§3.12.6) ───────────────────────────────────────────────

// Unix executables usually carry no extension at all (`./myapp`, `a.out`,
// `server`), so an extension list is structurally unable to catch them. That is
// the whole reason sniffing exists. Sniffing only the unknown-extension
// population keeps the cost bounded: the walker otherwise only `stat`s, and
// sniffing everything would turn a full scan from N stats into N open+reads.
const BINARY_MAGICS: readonly Uint8Array[] = [
  new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), // ELF
  new Uint8Array([0xce, 0xfa, 0xed, 0xfe]), // Mach-O 32 LE
  new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O 64 LE
  new Uint8Array([0xfe, 0xed, 0xfa, 0xce]), // Mach-O 32 BE
  new Uint8Array([0xfe, 0xed, 0xfa, 0xcf]), // Mach-O 64 BE
  new Uint8Array([0xca, 0xfe, 0xba, 0xbe]), // Mach-O universal / Java class
  new Uint8Array([0xbe, 0xba, 0xfe, 0xca]), // Mach-O universal (reversed)
  new Uint8Array([0x4d, 0x5a]), // PE
  new Uint8Array([0x00, 0x61, 0x73, 0x6d]), // WASM
];

function startsWithMagic(head: Uint8Array, magic: Uint8Array): boolean {
  if (head.length < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (head[i] !== magic[i]) return false;
  }
  return true;
}

/**
 * True when the head bytes look like a binary payload. The NUL fallback catches
 * every binary format the magic table misses; the magic table only exists to
 * make the verdict diagnosable.
 *
 * Note this must NEVER key off the executable bit (`stat.mode & 0o111`): a
 * `#!/bin/sh` script is executable but is text whose summary has value. What we
 * skip is *binary* executables, not "executable files", so only content can
 * decide.
 */
export function looksBinary(head: Uint8Array): boolean {
  for (const magic of BINARY_MAGICS) {
    if (startsWithMagic(head, magic)) return true;
  }
  return head.includes(0);
}

async function sniffLooksBinary(absolutePath: string): Promise<boolean> {
  let handle;
  try {
    handle = await fsp.open(absolutePath, 'r');
  } catch {
    // Unreadable → let the caller ingest it; downstream `read` degrades safely.
    return false;
  }
  try {
    const buffer = new Uint8Array(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
    return looksBinary(buffer.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {
      /* best-effort */
    });
  }
}

// ── rule set ──────────────────────────────────────────────────────────────

export function ingestionMaxFileBytes(): number {
  return envPositiveInt('A5_ACI_MAX_FILE_BYTES') ?? DEFAULT_MAX_FILE_BYTES;
}

/**
 * Expand one `.a5ignore` line. `@name` becomes that group's patterns; anything
 * else passes through as a plain gitignore pattern. Expansion happens before
 * evaluation, so groups need no precedence rules of their own — position is
 * precedence, and `!schema.json` after `@config` naturally overrides it.
 */
function expandLine(line: string): string[] {
  // Keep escaped trailing spaces for exact names generated by onboarding.
  // Unescaped whitespace and group/comment normalization retain their behavior.
  const trimmed = line.trimStart().replace(/(?<!\\)[ \t]+$/, '');
  if (trimmed === '' || trimmed.startsWith('#')) return [];
  if (trimmed.startsWith('@')) {
    const group = GROUPS[trimmed.slice(1)];
    // An unknown `@name` is treated as a literal pattern rather than an error:
    // ingestion must never fail closed on a typo.
    return group ? [...group] : [trimmed];
  }
  return [trimmed];
}

export function expandA5IgnoreSource(source: string): string[] {
  return source.split(/\r?\n/).flatMap(expandLine);
}

export type IgnoreVerdict =
  | { skip: false }
  | { skip: true; reason: 'rule' | 'size' | 'binary' | 'temp_file' };

export interface IngestionFileFacts {
  /** Workspace-relative path, `/`-separated. */
  relativePath: string;
  size: number;
}

/**
 * Compiled ingestion rules for one workspace. Construct via
 * {@link loadIngestionIgnoreRules} so `.a5ignore` is picked up; the
 * `@defaults`-only form is what a workspace without that file gets, which
 * matches historical zero-config behavior.
 */
export class IngestionIgnoreRules {
  private readonly matcher: Ignore;
  private readonly maxFileBytes: number;
  /**
   * Identity of the effective rule set. Persisting it lets a consumer detect
   * that the rules changed *while it was not running* — an upgrade that widens
   * `@defaults` must retire the backlog it now excludes, and a plain restart
   * must not pay for a full reconcile.
 */
  readonly fingerprint: string;

  constructor(
    userPatterns: string[] = [],
    maxFileBytes?: number,
    options: { includeDefaults?: boolean } = {},
  ) {
    const base = options.includeDefaults === false ? [] : defaultRules();
    const patterns = [...base, ...userPatterns];
    // `@defaults` first, user lines after: gitignore is last-match-wins, so a
    // user's `!*.png` overrides a default without any extra mechanism.
    this.matcher = ignore().add(patterns);
    this.maxFileBytes = maxFileBytes ?? ingestionMaxFileBytes();
    this.fingerprint = createHash('sha256')
      .update(JSON.stringify(patterns))
      .digest('hex');
  }

  /**
   * L1 + L2 only. Returns `'exclude'` when some rule excluded the path,
   * `'include'` when a user negation (`!`) explicitly rescued it, and
   * `'unspoken'` when no rule matched — the only case L3 may judge.
 */
  classify(relativePath: string): 'exclude' | 'include' | 'unspoken' {
    if (relativePath === '') return 'unspoken';
    // `ignore`'s `test()` throws RangeError on absolute / `./` / `../` paths.
    // Rule data may reach us from persisted rows rather than from the walker,
    // so treat a non-canonical path as "no rule spoke to it" instead of letting
    // the throw abort a caller's whole loop.
    if (!isCanonicalRelativePath(relativePath)) return 'unspoken';
    const result = this.matcher.test(relativePath);
    if (result.ignored) return 'exclude';
    if (result.unignored) return 'include';
    return 'unspoken';
  }

  /**
   * True when a directory should not be descended into. Mirrors git: content
   * under an excluded directory cannot be rescued by a later `!`, because the
   * walk never reaches it.
   *
   * The trailing slash is load-bearing. gitignore's `drafts/` only matches a
   * *directory*, and `ignore` decides that from the trailing slash on the tested
   * path — without it a user writing the idiomatic `drafts/` would get no
   * pruning at all, and `!drafts/keep.md` would then wrongly resurrect content
   * that git itself could never reach.
 */
  shouldSkipDirectory(relativePath: string): boolean {
    if (relativePath === '') return false;
    if (!isCanonicalRelativePath(relativePath)) return false;
    return this.matcher.test(`${relativePath}/`).ignored;
  }

  /**
   * Whole-file verdict for a regular file. Callers must have established that
   * the entry is a regular file (`Dirent.isFile()` / `Stats.isFile()`) — a
   * `read` on a FIFO, socket, or device file blocks forever.
 */
  async judgeFile(
    workspaceRoot: string,
    facts: IngestionFileFacts,
  ): Promise<IgnoreVerdict> {
    const basename = path.posix.basename(facts.relativePath);
    if (isFileMutationTempBasename(basename)) {
      return { skip: true, reason: 'temp_file' };
    }
    // Refuse to act on a path we cannot reason about rather than `path.join`ing
    // it and reading outside the workspace root.
    if (!isCanonicalRelativePath(facts.relativePath)) return { skip: false };
    const verdict = this.classify(facts.relativePath);
    if (verdict === 'exclude') return { skip: true, reason: 'rule' };
    // A user `!` is final: L3 must not second-guess it, or `!*.png` would be
    // undone by the sniffer one line later.
    if (verdict === 'include') return { skip: false };

    // L3 — nobody spoke to this path.
    const extension = extensionOf(basename);
    if (extension !== undefined && KNOWN_TEXT_EXTENSIONS.has(extension)) {
      return { skip: false };
    }
    if (facts.size > this.maxFileBytes) return { skip: true, reason: 'size' };
    const absolute = path.join(workspaceRoot, facts.relativePath);
    if (await sniffLooksBinary(absolute)) {
      return { skip: true, reason: 'binary' };
    }
    return { skip: false };
  }
}

function extensionOf(basename: string): string | undefined {
  const dot = basename.lastIndexOf('.');
  if (dot <= 0 || dot === basename.length - 1) return undefined;
  return basename.slice(dot + 1).toLowerCase();
}

/**
 * Workspace-relative, `/`-separated, no `.`/`..` segments. Guards both the
 * `ignore` matcher (which throws on anything else) and the `path.join` that
 * feeds the content sniff — a `../` segment there would read outside the
 * workspace root.
 */
function isCanonicalRelativePath(relativePath: string): boolean {
  if (relativePath.startsWith('/') || relativePath.includes('\\')) return false;
  if (/^[a-zA-Z]:/.test(relativePath)) return false;
  return !relativePath
    .split('/')
    .some((segment) => segment === '.' || segment === '..');
}

export function a5IgnorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, A5IGNORE_BASENAME);
}

/**
 * Read and compile `<workspaceRoot>/.a5ignore`. A missing or unreadable file
 * degrades to `@defaults` only rather than blocking ingestion.
 *
 * An unreadable file (bad mode, bad encoding) means the user's entire
 * configuration silently stops applying, so `onError` must not be dropped —
 * errors should never be swallowed silently. This module is imported by both the
 * daemon and the pluginHost, so it cannot reach for harness logging itself and
 * hands the cause back instead. A genuinely absent file is the normal case and
 * is not reported.
 */
export async function loadIngestionIgnoreRules(
  workspaceRoot: string,
  onError?: (error: unknown) => void,
): Promise<IngestionIgnoreRules> {
  let source: string;
  try {
    source = await fsp.readFile(a5IgnorePath(workspaceRoot), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') onError?.(error);
    return new IngestionIgnoreRules();
  }
  return new IngestionIgnoreRules(expandA5IgnoreSource(source));
}
