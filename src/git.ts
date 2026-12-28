import * as cp from "child_process";
import * as path from "path";
import * as fs from "fs";
import {
  BlameInfo,
  BlameRequest,
  CommitBlame,
  GitLogger,
  GitServiceOptions,
} from "./types";
import { isInsideDir, normalizeFsPath } from "./utils/paths";
import { ParsedRemote, commitUrlFromParsed, parseRemoteUrl } from "./utils/remote";

const FULL_BLAME_MAX_LINES = 2500;
/** Large files are blamed in aligned blocks of this many lines. */
const BLOCK_LINES = 200;
const FILE_CACHE_LIMIT = 16;
const BLOCK_CACHE_LIMIT = 32;
const LINE_CACHE_LIMIT = 300;
const UNCOMMITTED_SHA = "0".repeat(40);
/** Anything else could be read by git as an option (`--output=<file>` overwrites files). */
const COMMIT_SHA = /^[0-9a-f]{4,64}$/i;

/** Expected failures (untracked file, not a repository) that would only add noise to the log. */
const BENIGN_STDERR =
  /not a git repository|no such path|has only \d+ lines?|no such ref|unknown revision|bad revision|invalid object name|could not open object name list/i;

export type GitErrorKind = "aborted" | "timeout" | "exit" | "spawn";

export class GitCommandError extends Error {
  constructor(
    message: string,
    public readonly kind: GitErrorKind,
    public readonly stderr: string = "",
  ) {
    super(message);
  }
}

export interface GitServiceTimeouts {
  fullBlameMs: number;
  lineBlameMs: number;
  defaultMs: number;
}

interface ExecOptions {
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** One running blame. Turns stale when its file's cache is cleared, so its result isn't stored. */
interface BlameTicket {
  filePath: string;
  stale: boolean;
}

/** Line (0-based) → commit. Lines of one commit share the same object. */
type LineCommits = Map<number, CommitBlame>;

interface PendingFullBlame {
  promise: Promise<LineCommits>;
  controller: AbortController;
}

interface BlameContext {
  filePath: string;
  version: number;
  repoRoot: string;
  isDirty: boolean;
  currentUserEmail: string | null;
  remote: ParsedRemote | null;
  ignoreRevsFile: string | null;
}

/** Reads a cache entry and marks it most recently used. */
function touch<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

/** Stores a cache entry as most recently used and evicts the oldest past `limit`. */
function store<V>(cache: Map<string, V>, key: string, value: V, limit: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) {
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
}

function withLine(commit: CommitBlame | undefined, line: number): BlameInfo | null {
  return commit === undefined ? null : { ...commit, line };
}

/**
 * Builds the blame shown for a line the user is editing right now, without running git.
 */
export function createUncommittedBlame(
  line: number,
  repoRoot?: string,
  date: Date = new Date(),
): BlameInfo {
  return {
    sha: UNCOMMITTED_SHA,
    shortSha: "0000000",
    author: "You",
    authorEmail: "not.committed.yet",
    authorDate: date,
    authorTimeZone: "",
    committer: "You",
    committerEmail: "not.committed.yet",
    committerDate: date,
    summary: "Uncommitted changes",
    line,
    isUncommitted: true,
    isCurrentUser: true,
    repoRoot,
  };
}

function isErrorKind(err: unknown, ...kinds: GitErrorKind[]): boolean {
  return err instanceof GitCommandError && kinds.includes(err.kind);
}

export class GitService {
  private repoRootCache = new Map<string, string | null>();
  private remoteUrlCache = new Map<string, string | null>();
  private currentUserEmailCache = new Map<string, string | null>();
  private ignoreRevsCache = new Map<string, string | null>();
  /** Repos whose ignore-revs file made git fail; blamed without it from then on. */
  private brokenIgnoreRevs = new Set<string>();
  /** The git executable is older than 2.23 and rejects every ignore-revs option. */
  private ignoreRevsUnsupported = false;

  // All three caches hold one document version per file, least recently used first.
  /** Whole-file blames keyed by `${file}:${version}`. */
  private fileBlameCache = new Map<string, LineCommits>();
  /** Blocks of large files keyed by `${file}:${version}:b${block}`. */
  private blockBlameCache = new Map<string, LineCommits>();
  /** Single-line blames of slow files keyed by `${file}:${version}:${line}`. */
  private lineBlameCache = new Map<string, CommitBlame>();
  private pendingFullBlame = new Map<string, PendingFullBlame>();
  /** Holds `${file}:${version}` (whole file failed) and `${file}:${version}:${line}` (one line failed). */
  private failedBlame = new Set<string>();
  /** Files whose whole-file blame timed out; they use single-line blame from then on. */
  private slowFullBlameFiles = new Set<string>();
  /** Large files whose block blame timed out; they use single-line blame from then on. */
  private slowBlockFiles = new Set<string>();
  /** Repository lookups in flight, so concurrent blames share one git call. */
  private inflight = new Map<string, Promise<unknown>>();

  private runningBlames = new Set<BlameTicket>();

  private options: GitServiceOptions = {
    remoteName: "",
    useIgnoreRevsFile: true,
    commitUrlTemplate: "",
  };
  private timeouts: GitServiceTimeouts;
  private gitPath = "git";
  private loggedMessages = new Set<string>();

  /** Called once when the git executable can't be started. */
  public onGitMissing: (() => void) | undefined;
  private reportedGitMissing = false;

  constructor(
    timeouts: Partial<GitServiceTimeouts> = {},
    private logger?: GitLogger,
  ) {
    this.timeouts = {
      fullBlameMs: 5000,
      lineBlameMs: 10000,
      defaultMs: 5000,
      ...timeouts,
    };
  }

  /**
   * Sets the git executable (VS Code's resolved `git.path`). Blames from the previous
   * executable stay valid; its failures ("not a repository", untracked) are retried.
   */
  public setGitPath(gitPath: string) {
    if (gitPath === this.gitPath) {
      return;
    }
    this.gitPath = gitPath;
    this.ignoreRevsUnsupported = false;
    this.forgetNegativeAnswers();
    this.logOnce("info", `Using git executable: ${gitPath}`);
  }

  /**
   * Called when VS Code opens a repository. Folders cached as "not a repository" are
   * looked up again. Files that were blamed against an outer repository (a repository
   * created inside another one) are blamed again; everything else keeps its cache.
   */
  public onRepositoryOpened(root: string) {
    this.forgetNegativeAnswers();
    const opened = normalizeFsPath(root);
    const movedDirs = new Set<string>();
    for (const [dir, cachedRoot] of this.repoRootCache) {
      if (
        cachedRoot !== null &&
        normalizeFsPath(cachedRoot) !== opened &&
        isInsideDir(root, dir)
      ) {
        movedDirs.add(dir);
        this.repoRootCache.delete(dir);
      }
    }
    if (movedDirs.size === 0) {
      return;
    }
    for (const file of this.cachedFiles()) {
      if (movedDirs.has(path.dirname(file))) {
        this.clearCache(file);
      }
    }
  }

  private forgetNegativeAnswers() {
    for (const [dir, root] of this.repoRootCache) {
      if (root === null) {
        this.repoRootCache.delete(dir);
      }
    }
    this.failedBlame.clear();
  }

  /** Runs `run` once for concurrent callers asking for the same `key`. */
  private shared<T>(key: string, run: () => Promise<T>): Promise<T> {
    const running = this.inflight.get(key);
    if (running !== undefined) {
      return running as Promise<T>;
    }
    const promise = run().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private logOnce(level: "info" | "warn", message: string) {
    if (this.logger === undefined || this.loggedMessages.has(message)) {
      return;
    }
    this.loggedMessages.add(message);
    this.logger[level](message);
  }

  public setOptions(options: GitServiceOptions) {
    if (
      options.remoteName === this.options.remoteName &&
      options.useIgnoreRevsFile === this.options.useIgnoreRevsFile &&
      options.commitUrlTemplate === this.options.commitUrlTemplate
    ) {
      return;
    }
    this.options = { ...options };
    this.clearCache();
  }

  /**
   * Clears blame results for one file, or everything when no file is given.
   */
  public clearCache(filePath?: string) {
    for (const ticket of this.runningBlames) {
      if (filePath === undefined || ticket.filePath === filePath) {
        ticket.stale = true;
      }
    }

    if (filePath === undefined) {
      for (const pending of this.pendingFullBlame.values()) {
        pending.controller.abort();
      }
      this.pendingFullBlame.clear();
      this.fileBlameCache.clear();
      this.blockBlameCache.clear();
      this.lineBlameCache.clear();
      this.failedBlame.clear();
      this.currentUserEmailCache.clear();
      this.remoteUrlCache.clear();
      this.ignoreRevsCache.clear();
      this.brokenIgnoreRevs.clear();
      return;
    }

    this.dropKeys(filePath, () => true);
    this.abortFullBlames((file) => file === filePath);
  }

  /** Stops whole-file blames of files the user already left. */
  public abortOtherBlames(activeFile: string | undefined) {
    this.abortFullBlames((file) => file !== activeFile);
  }

  private abortFullBlames(matches: (filePath: string) => boolean) {
    for (const [key, pending] of this.pendingFullBlame) {
      if (matches(this.fileOfKey(key))) {
        pending.controller.abort();
        this.pendingFullBlame.delete(key);
      }
    }
  }

  /**
   * Called after a document was saved. Saving writes the buffer that was already
   * blamed (the version doesn't change), so the cached blame is kept and only the
   * date of uncommitted lines moves to now. Without a cached result, clears the file.
   */
  public onFileSaved(filePath: string, version: number) {
    const versionKey = `${filePath}:${version}`;
    const isSameVersion = (key: string) =>
      key === versionKey || key.startsWith(`${versionKey}:`);

    const commits: CommitBlame[] = [];
    for (const [key, map] of [...this.fileBlameCache, ...this.blockBlameCache]) {
      if (isSameVersion(key)) {
        commits.push(...new Set(map.values()));
      }
    }
    for (const [key, commit] of this.lineBlameCache) {
      if (isSameVersion(key)) {
        commits.push(commit);
      }
    }
    if (commits.length === 0 && !this.failedBlame.has(versionKey)) {
      this.clearCache(filePath);
      return;
    }

    const now = new Date();
    for (const commit of commits) {
      if (commit.isUncommitted) {
        commit.authorDate = now;
        commit.committerDate = now;
      }
    }
    this.dropOtherVersions(filePath, version);
  }

  /** Every cache holds one version per file; older versions are never asked for again. */
  private dropOtherVersions(filePath: string, version: number) {
    const versionPrefix = `${filePath}:${version}`;
    this.dropKeys(
      filePath,
      (key) => key !== versionPrefix && !key.startsWith(`${versionPrefix}:`),
    );
  }

  /** Deletes the blame, block, line and failure entries of `filePath` that `matches` accepts. */
  private dropKeys(filePath: string, matches: (key: string) => boolean) {
    const prefix = `${filePath}:`;
    for (const cache of [this.fileBlameCache, this.blockBlameCache, this.lineBlameCache]) {
      for (const key of cache.keys()) {
        if (key.startsWith(prefix) && matches(key)) {
          cache.delete(key);
        }
      }
    }
    for (const key of this.failedBlame) {
      if (key.startsWith(prefix) && matches(key)) {
        this.failedBlame.delete(key);
      }
    }
  }

  private cachedFiles(): Set<string> {
    const files = new Set<string>();
    for (const key of [
      ...this.fileBlameCache.keys(),
      ...this.blockBlameCache.keys(),
      ...this.lineBlameCache.keys(),
      ...this.failedBlame,
      ...this.pendingFullBlame.keys(),
    ]) {
      files.add(this.fileOfKey(key));
    }
    return files;
  }

  /**
   * Clears blame results for every file inside a repository (e.g. after HEAD moved).
   */
  public clearRepoCache(repoRoot: string) {
    for (const file of this.cachedFiles()) {
      if (isInsideDir(repoRoot, file)) {
        this.clearCache(file);
      }
    }
    // Small per-repo lookups; rebuilding them costs one git call each.
    this.currentUserEmailCache.clear();
    this.remoteUrlCache.clear();
    this.ignoreRevsCache.clear();
    this.brokenIgnoreRevs.clear();
  }

  public dispose() {
    this.clearCache();
    this.repoRootCache.clear();
    this.slowFullBlameFiles.clear();
    this.slowBlockFiles.clear();
  }

  /**
   * Checks whether the answer for the given file, version, and line is already cached
   * (a blame, or a line known to be past the end of the file).
   */
  public hasCachedBlame(
    filePath: string,
    documentVersion: number,
    line: number,
  ): boolean {
    return this.lookupCache(filePath, documentVersion, line) !== undefined;
  }

  /**
   * Finds the root directory of the Git repository for a given file.
   */
  public async getRepoRoot(filePath: string): Promise<string | null> {
    const dir = path.dirname(filePath);
    if (this.repoRootCache.has(dir)) {
      return this.repoRootCache.get(dir)!;
    }

    return this.shared(`root:${dir}`, async () => {
      try {
        const output = await this.execGit(["rev-parse", "--show-toplevel"], dir);
        // Git prints `C:/Users/x/repo` on Windows; keep native separators everywhere else.
        const root = path.resolve(output.trim());
        this.repoRootCache.set(dir, root);
        return root;
      } catch (err) {
        // Only "not a repository" is a stable answer; a missing git or a timeout may pass.
        if (isErrorKind(err, "exit")) {
          this.repoRootCache.set(dir, null);
        }
        return null;
      }
    });
  }

  /**
   * Retrieves the URL of the configured remote (`origin` or the first remote by default).
   */
  public async getRemoteBaseUrl(repoRoot: string): Promise<string | null> {
    if (this.remoteUrlCache.has(repoRoot)) {
      return this.remoteUrlCache.get(repoRoot)!;
    }

    return this.shared(`remote:${repoRoot}`, async () => {
      let url: string | null = null;
      const remoteName = await this.resolveRemoteName(repoRoot);
      if (remoteName !== null) {
        try {
          const output = (
            await this.execGit(["remote", "get-url", remoteName], repoRoot)
          ).trim();
          if (output.length > 0) {
            url = output;
          }
        } catch {
          // Remote doesn't exist
        }
      }

      this.remoteUrlCache.set(repoRoot, url);
      return url;
    });
  }

  private async resolveRemoteName(repoRoot: string): Promise<string | null> {
    if (this.options.remoteName.length > 0) {
      return this.options.remoteName;
    }
    try {
      const remotes = (await this.execGit(["remote"], repoRoot))
        .split("\n")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      if (remotes.includes("origin")) {
        return "origin";
      }
      return remotes.length > 0 ? remotes[0] : null;
    } catch {
      return null;
    }
  }

  /**
   * Retrieves remote web URL for a commit (e.g. GitHub/GitLab).
   */
  public async getRemoteCommitUrl(
    repoRoot: string,
    sha: string,
  ): Promise<string | null> {
    if (sha.replace(/0/g, "").length === 0) {
      return null;
    }

    const remote = await this.getRemoteBaseUrl(repoRoot);
    if (!remote) {
      return null;
    }

    return this.formatCommitWebUrl(remote, sha);
  }

  /**
   * Converts a git remote URL into a web commit URL.
   */
  public formatCommitWebUrl(remoteUrl: string, sha: string): string | null {
    const parsed = parseRemoteUrl(remoteUrl);
    return parsed === null
      ? null
      : commitUrlFromParsed(parsed, sha, this.options.commitUrlTemplate);
  }

  /**
   * Blames one line (0-indexed). Files up to 2500 lines are blamed whole once per
   * document version (dirty buffers via `--contents -`). Larger files are blamed in
   * aligned 200-line blocks (`-L start,end`). Files whose whole-file or block blame
   * timed out use `-L <line>,<line>`.
   */
  public async getBlameForLine(
    request: BlameRequest,
    signal?: AbortSignal,
  ): Promise<BlameInfo | null> {
    const { filePath, line, documentVersion } = request;
    const fileVersionKey = `${filePath}:${documentVersion}`;

    // null here means the line lies past the end of a cached file or block.
    const cached = this.lookupCache(filePath, documentVersion, line);
    if (cached !== undefined) {
      return cached;
    }

    if (
      signal?.aborted ||
      this.failedBlame.has(fileVersionKey) ||
      this.failedBlame.has(`${fileVersionKey}:${line}`)
    ) {
      return null;
    }

    const ticket: BlameTicket = { filePath, stale: false };
    this.runningBlames.add(ticket);
    try {
      return await this.blameUncachedLine(request, ticket, signal);
    } finally {
      this.runningBlames.delete(ticket);
    }
  }

  private async blameUncachedLine(
    request: BlameRequest,
    ticket: BlameTicket,
    signal: AbortSignal | undefined,
  ): Promise<BlameInfo | null> {
    const { filePath, line, documentVersion, lineCount, isDirty } = request;
    const fileVersionKey = `${filePath}:${documentVersion}`;
    const cacheKey = `${fileVersionKey}:${line}`;

    // Read before any await so the text matches documentVersion.
    const contents = isDirty ? request.getText() : undefined;

    const repoRoot = await this.getRepoRoot(filePath);
    if (!repoRoot || signal?.aborted) {
      return null;
    }

    const [currentUserEmail, rawRemote, ignoreRevsFile] = await Promise.all([
      this.getCurrentUserEmail(repoRoot),
      this.getRemoteBaseUrl(repoRoot),
      this.getIgnoreRevsFile(repoRoot),
    ]);
    if (signal?.aborted) {
      return null;
    }

    const context: BlameContext = {
      filePath,
      version: documentVersion,
      repoRoot,
      isDirty,
      currentUserEmail,
      remote: rawRemote === null ? null : parseRemoteUrl(rawRemote),
      ignoreRevsFile,
    };

    const isLarge = lineCount > FULL_BLAME_MAX_LINES;
    if (!isLarge && !this.slowFullBlameFiles.has(filePath)) {
      try {
        const map = await this.getFullBlame(
          fileVersionKey,
          contents,
          context,
          ticket,
        );
        return signal?.aborted ? null : withLine(map.get(line), line);
      } catch (err) {
        if (signal?.aborted || isErrorKind(err, "aborted")) {
          return null;
        }
        if (!isErrorKind(err, "timeout")) {
          this.markFailed(ticket, fileVersionKey);
          return null;
        }
        // Deep history: fall through to single-line blame for this file.
        this.slowFullBlameFiles.add(filePath);
        this.logOnce(
          "warn",
          `Whole-file blame timed out, using single-line blame for ${path.basename(filePath)}`,
        );
      }
    }

    if (isLarge && !this.slowBlockFiles.has(filePath)) {
      try {
        const map = await this.getBlockBlame(
          context,
          line,
          lineCount,
          contents,
          signal,
          ticket,
        );
        if (signal?.aborted) {
          return null;
        }
        if (map === null) {
          // The block starts past the last line (the trailing empty line).
          this.markFailed(ticket, cacheKey);
          return null;
        }
        return withLine(map.get(line), line);
      } catch (err) {
        if (signal?.aborted || isErrorKind(err, "aborted")) {
          return null;
        }
        if (!isErrorKind(err, "timeout")) {
          this.markFailed(ticket, fileVersionKey);
          return null;
        }
        this.slowBlockFiles.add(filePath);
        this.logOnce(
          "warn",
          `Block blame timed out, using single-line blame for ${path.basename(filePath)}`,
        );
      }
    }

    try {
      const lineNum = line + 1; // git blame is 1-indexed
      const output = await this.runBlame(
        context,
        ["-L", `${lineNum},${lineNum}`],
        contents,
        signal,
        this.timeouts.lineBlameMs,
      );
      if (signal?.aborted) {
        return null;
      }

      const map = this.parsePorcelain(output, repoRoot);
      const commit = map.get(line);
      if (commit === undefined) {
        return null;
      }
      await this.enrichAll(map, context);

      if (!ticket.stale) {
        this.dropOtherVersions(filePath, documentVersion);
        store(this.lineBlameCache, cacheKey, commit, LINE_CACHE_LIMIT);
      }
      return withLine(commit, line);
    } catch (err) {
      if (signal?.aborted || isErrorKind(err, "aborted", "timeout")) {
        return null;
      }
      // "has only N lines": the cursor is on the trailing empty line, not a broken file.
      const lineOnly =
        err instanceof GitCommandError && /has only \d+ lines?/.test(err.stderr);
      this.markFailed(ticket, lineOnly ? cacheKey : fileVersionKey);
      return null;
    }
  }

  private getFullBlame(
    fileVersionKey: string,
    contents: string | undefined,
    context: BlameContext,
    ticket: BlameTicket,
  ): Promise<LineCommits> {
    const existing = this.pendingFullBlame.get(fileVersionKey);
    if (existing) {
      return existing.promise;
    }

    const { filePath } = context;
    const controller = new AbortController();
    const promise = (async () => {
      try {
        const output = await this.runBlame(
          context,
          [],
          contents,
          controller.signal,
          this.timeouts.fullBlameMs,
        );
        const map = this.parsePorcelain(output, context.repoRoot);
        await this.enrichAll(map, context);
        if (!ticket.stale) {
          this.dropOtherVersions(filePath, context.version);
          store(this.fileBlameCache, fileVersionKey, map, FILE_CACHE_LIMIT);
        }
        return map;
      } finally {
        if (this.pendingFullBlame.get(fileVersionKey)?.controller === controller) {
          this.pendingFullBlame.delete(fileVersionKey);
        }
      }
    })();

    this.pendingFullBlame.set(fileVersionKey, { promise, controller });
    return promise;
  }

  /**
   * Blames the 200-line block holding `line`. Resolves to null when the block starts
   * past the last line git knows of.
   */
  private async getBlockBlame(
    context: BlameContext,
    line: number,
    lineCount: number,
    contents: string | undefined,
    signal: AbortSignal | undefined,
    ticket: BlameTicket,
  ): Promise<LineCommits | null> {
    const block = Math.floor(line / BLOCK_LINES);
    const start = block * BLOCK_LINES + 1; // git blame is 1-indexed
    const end = Math.min(start + BLOCK_LINES - 1, lineCount);
    const blameRange = (last: number) =>
      this.runBlame(
        context,
        ["-L", `${start},${last}`],
        contents,
        signal,
        this.timeouts.fullBlameMs,
      );

    let output: string;
    try {
      output = await blameRange(end);
    } catch (err) {
      // VS Code counts the empty line after a final newline, git doesn't.
      const lastLine =
        err instanceof GitCommandError
          ? err.stderr.match(/has only (\d+) lines?/)
          : null;
      if (lastLine === null) {
        throw err;
      }
      const gitLineCount = Number(lastLine[1]);
      if (gitLineCount < start) {
        return null;
      }
      output = await blameRange(gitLineCount);
    }

    const map = this.parsePorcelain(output, context.repoRoot);
    await this.enrichAll(map, context);
    if (!ticket.stale) {
      this.dropOtherVersions(context.filePath, context.version);
      store(
        this.blockBlameCache,
        `${context.filePath}:${context.version}:b${block}`,
        map,
        BLOCK_CACHE_LIMIT,
      );
    }
    return map;
  }

  private async runBlame(
    context: BlameContext,
    extraArgs: string[],
    contents: string | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<string> {
    const { repoRoot, filePath, ignoreRevsFile } = context;
    // Run next to the file with a bare file name: no drive-letter, UNC or slash mismatch
    // between VS Code's path and git's view of the repository is possible.
    const cwd = path.dirname(filePath);
    const useIgnoreRevs =
      this.options.useIgnoreRevsFile && !this.brokenIgnoreRevs.has(repoRoot);

    const buildArgs = (withIgnoreRevs: boolean): string[] => {
      const args = ["blame", "--porcelain", ...extraArgs];
      if (contents !== undefined) {
        args.push("--contents", "-");
      }
      if (this.ignoreRevsUnsupported) {
        // Git older than 2.23: no option to pass, and no ignore-revs file is ever read.
      } else if (!withIgnoreRevs) {
        // Git 2.98 reads the file on its own, and any version reads one named in git config.
        args.push("--no-ignore-revs-file");
      } else if (ignoreRevsFile !== null) {
        args.push("--ignore-revs-file", ignoreRevsFile);
      }
      args.push("--", path.basename(filePath));
      return args;
    };

    const execOptions: ExecOptions = { stdin: contents, signal, timeoutMs };
    try {
      return await this.execGit(buildArgs(useIgnoreRevs), cwd, execOptions);
    } catch (err) {
      if (!(err instanceof GitCommandError) || err.kind !== "exit") {
        throw err;
      }
      if (/unknown option.*ignore-revs-file/.test(err.stderr)) {
        this.ignoreRevsUnsupported = true;
      } else if (
        useIgnoreRevs &&
        // A malformed line in the ignore-revs file makes git exit before blaming.
        /invalid object name|could not open object name list/.test(err.stderr)
      ) {
        this.brokenIgnoreRevs.add(repoRoot);
      } else {
        throw err;
      }
      return this.execGit(buildArgs(false), cwd, execOptions);
    }
  }

  /**
   * Fills the fields that need repository context, once per commit: current user,
   * remote link, and the on-disk mtime for saved-but-uncommitted lines (git reports
   * "now" for those).
   */
  private async enrichAll(map: LineCommits, context: BlameContext) {
    const commits = new Set(map.values());
    let uncommittedDate: Date | undefined;
    if (!context.isDirty) {
      for (const commit of commits) {
        if (commit.isUncommitted) {
          uncommittedDate = await this.readMtime(context.filePath);
          break;
        }
      }
    }

    for (const commit of commits) {
      if (commit.isUncommitted && uncommittedDate !== undefined) {
        commit.authorDate = uncommittedDate;
        commit.committerDate = uncommittedDate;
      }

      commit.isCurrentUser =
        commit.isUncommitted ||
        this.isCurrentUser(commit.authorEmail, context.currentUserEmail);

      if (context.remote !== null && !commit.isUncommitted) {
        commit.remote = context.remote;
        const remoteUrl = commitUrlFromParsed(
          context.remote,
          commit.sha,
          this.options.commitUrlTemplate,
        );
        if (remoteUrl !== null) {
          commit.remoteCommitUrl = remoteUrl;
        }
      }
    }
  }

  private async readMtime(filePath: string): Promise<Date | undefined> {
    try {
      return (await fs.promises.stat(filePath)).mtime;
    } catch {
      return undefined;
    }
  }

  private async getIgnoreRevsFile(repoRoot: string): Promise<string | null> {
    if (!this.options.useIgnoreRevsFile) {
      return null;
    }
    if (this.ignoreRevsCache.has(repoRoot)) {
      return this.ignoreRevsCache.get(repoRoot)!;
    }

    const candidate = path.join(repoRoot, ".git-blame-ignore-revs");
    let resolved: string | null = null;
    try {
      await fs.promises.access(candidate, fs.constants.R_OK);
      resolved = candidate;
    } catch {
      // No ignore-revs file in this repository
    }
    this.ignoreRevsCache.set(repoRoot, resolved);
    return resolved;
  }

  private markFailed(ticket: BlameTicket, key: string) {
    if (!ticket.stale) {
      this.failedBlame.add(key);
    }
  }

  /** Cache keys look like `${file}:${version}`, `${file}:${version}:b${block}` or `${file}:${version}:${line}`. */
  private fileOfKey(key: string): string {
    const versionAt = key.match(/:\d+(?::b?\d+)?$/);
    return versionAt === null || versionAt.index === undefined
      ? key
      : key.slice(0, versionAt.index);
  }

  /**
   * Looks a line up in the whole-file, block and single-line caches and marks the hit
   * most recently used. undefined = not cached; null = cached, past the end of the file.
   */
  private lookupCache(
    filePath: string,
    version: number,
    line: number,
  ): BlameInfo | null | undefined {
    const fileVersionKey = `${filePath}:${version}`;
    const whole = touch(this.fileBlameCache, fileVersionKey);
    if (whole !== undefined) {
      return withLine(whole.get(line), line);
    }
    const block = touch(
      this.blockBlameCache,
      `${fileVersionKey}:b${Math.floor(line / BLOCK_LINES)}`,
    );
    if (block !== undefined) {
      return withLine(block.get(line), line);
    }
    const single = touch(this.lineBlameCache, `${fileVersionKey}:${line}`);
    return single === undefined ? undefined : withLine(single, line);
  }

  /**
   * Retrieves the current git user email (user.email) for a repository.
   */
  public async getCurrentUserEmail(repoRoot: string): Promise<string | null> {
    if (this.currentUserEmailCache.has(repoRoot)) {
      return this.currentUserEmailCache.get(repoRoot)!;
    }

    return this.shared(`email:${repoRoot}`, async () => {
      let email: string | null = null;
      try {
        const configured = (await this.execGit(["config", "user.email"], repoRoot))
          .trim()
          .replace(/^["']|["']$/g, "");
        if (configured.length > 0) {
          email = configured;
        }
      } catch {
        // git exits with 1 when user.email is unset
      }

      if (email === null) {
        const envEmail = process.env.GIT_AUTHOR_EMAIL;
        if (envEmail !== undefined && envEmail.length > 0) {
          email = envEmail;
        }
      }

      this.currentUserEmailCache.set(repoRoot, email);
      return email;
    });
  }

  /**
   * Checks whether the given commit author email matches the current Git user email.
   */
  public isCurrentUser(
    authorEmail: string,
    currentUserEmail: string | null,
  ): boolean {
    if (!currentUserEmail) {
      return false;
    }

    const cleanAuthorEmail = authorEmail
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();
    const cleanCurrentEmail = currentUserEmail
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();

    return (
      cleanCurrentEmail.length > 0 &&
      cleanAuthorEmail.length > 0 &&
      cleanCurrentEmail === cleanAuthorEmail
    );
  }

  /**
   * Fetches full commit metadata (author, email, date, subject, full message) for a specific commit SHA.
   */
  public async getCommitMetadata(
    repoRoot: string,
    sha: string,
  ): Promise<{ author: string; authorEmail: string; authorDate: Date; summary: string; fullMessage: string } | null> {
    if (!COMMIT_SHA.test(sha)) {
      return null;
    }
    try {
      const output = await this.execGit(
        ["show", "-s", "--format=%an%x00%ae%x00%at%x00%s%x00%B", sha],
        repoRoot,
      );
      const parts = output.split("\0");
      if (parts.length >= 5) {
        return {
          author: parts[0],
          authorEmail: parts[1],
          authorDate: new Date(parseInt(parts[2], 10) * 1000),
          summary: parts[3],
          fullMessage: parts.slice(4).join("").trim(),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Parses `git blame --porcelain` output for one or many lines. Every line of a
   * commit maps to the same object, so a whole-file blame costs one object per commit.
   */
  public parsePorcelain(output: string, repoRoot: string): LineCommits {
    const result: LineCommits = new Map();
    const lines = output.split("\n");
    if (lines.length === 0 || !lines[0]) {
      return result;
    }

    interface CommitMeta {
      sha: string;
      author: string;
      authorEmail: string;
      authorTime: number;
      authorTimeZone: string;
      committer: string;
      committerEmail: string;
      committerTime: number;
      summary: string;
      isUncommitted: boolean;
    }

    const commitMap = new Map<string, CommitBlame>();
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (!line) {
        i++;
        continue;
      }

      const parts = line.split(" ");
      if (parts.length >= 3 && (parts[0].length === 40 || parts[0].length === 64)) {
        const sha = parts[0];
        const finalLine = parseInt(parts[2], 10) - 1; // 0-based
        i++;

        let commit = commitMap.get(sha);
        if (!commit) {
          const isUncommitted = sha.replace(/0/g, "").length === 0;
          const meta: CommitMeta = {
            sha,
            author: isUncommitted ? "You" : "Unknown",
            authorEmail: "",
            authorTime: Math.floor(Date.now() / 1000),
            authorTimeZone: "",
            committer: isUncommitted ? "You" : "Unknown",
            committerEmail: "",
            committerTime: Math.floor(Date.now() / 1000),
            summary: isUncommitted ? "Uncommitted changes" : "",
            isUncommitted,
          };

          while (i < lines.length && !lines[i].startsWith("\t")) {
            const header = lines[i];
            if (header.startsWith("author ")) {
              if (!meta.isUncommitted) {
                meta.author = header.substring(7).trim();
              }
            } else if (header.startsWith("author-mail ")) {
              meta.authorEmail = header
                .substring(12)
                .replace(/[<>]/g, "")
                .trim();
            } else if (header.startsWith("author-time ")) {
              meta.authorTime = parseInt(header.substring(12).trim(), 10);
            } else if (header.startsWith("author-tz ")) {
              meta.authorTimeZone = header.substring(10).trim();
            } else if (header.startsWith("committer ")) {
              if (!meta.isUncommitted) {
                meta.committer = header.substring(10).trim();
              }
            } else if (header.startsWith("committer-mail ")) {
              meta.committerEmail = header
                .substring(15)
                .replace(/[<>]/g, "")
                .trim();
            } else if (header.startsWith("committer-time ")) {
              meta.committerTime = parseInt(header.substring(15).trim(), 10);
            } else if (header.startsWith("summary ")) {
              if (!meta.isUncommitted) {
                meta.summary = header.substring(8).trim();
              }
            }
            i++;
          }
          commit = {
            sha: meta.sha,
            shortSha: meta.isUncommitted ? "0000000" : meta.sha.substring(0, 7),
            author: meta.author,
            authorEmail: meta.authorEmail,
            authorDate: new Date(meta.authorTime * 1000),
            authorTimeZone: meta.authorTimeZone,
            committer: meta.committer,
            committerEmail: meta.committerEmail,
            committerDate: new Date(meta.committerTime * 1000),
            summary: meta.summary,
            isUncommitted: meta.isUncommitted,
            isCurrentUser: meta.isUncommitted,
            repoRoot,
          };
          commitMap.set(sha, commit);
        } else {
          while (i < lines.length && !lines[i].startsWith("\t")) {
            i++;
          }
        }

        if (i < lines.length && lines[i].startsWith("\t")) {
          i++;
        }

        result.set(finalLine, commit);
      } else {
        i++;
      }
    }

    return result;
  }

  /**
   * Runs git with a timeout, optional stdin, and AbortSignal cancellation.
   * Rejects with a GitCommandError whose `kind` tells callers whether a retry makes sense.
   */
  private execGit(
    args: string[],
    cwd: string,
    options: ExecOptions = {},
  ): Promise<string> {
    const { stdin, signal } = options;
    const timeoutMs =
      options.timeoutMs === undefined ? this.timeouts.defaultMs : options.timeoutMs;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(new GitCommandError("Git command aborted", "aborted"));
      }

      let isSettled = false;
      const proc = cp.spawn(this.gitPath, args, {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          // English messages: the stderr checks below must not depend on the OS language.
          LC_ALL: "C",
        },
      });

      const settle = (error: GitCommandError | null, output?: string) => {
        if (isSettled) {
          return;
        }
        isSettled = true;
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        if (error) {
          if (error.kind === "aborted" || error.kind === "timeout") {
            try {
              proc.kill();
            } catch {
              // ignore
            }
          }
          reject(error);
        } else {
          resolve(output === undefined ? "" : output);
        }
      };

      const timer = setTimeout(() => {
        settle(
          new GitCommandError(`Git command timed out: git ${args.join(" ")}`, "timeout"),
        );
      }, timeoutMs);

      const onAbort = () => {
        settle(new GitCommandError("Git command aborted", "aborted"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const stdoutChunks: Buffer[] = [];
      let stderr = "";

      proc.stdout.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });

      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
      });

      proc.on("error", (err) => {
        this.logOnce("warn", `Cannot start git (${this.gitPath}): ${err.message}`);
        if (!this.reportedGitMissing) {
          this.reportedGitMissing = true;
          this.onGitMissing?.();
        }
        settle(new GitCommandError(err.message, "spawn"));
      });

      proc.on("close", (code) => {
        if (code === 0) {
          settle(null, Buffer.concat(stdoutChunks).toString("utf8"));
        } else {
          if (!BENIGN_STDERR.test(stderr)) {
            this.logOnce("warn", `git ${args[0]} failed (${code}): ${stderr.trim()}`);
          }
          settle(
            new GitCommandError(`Git exited with code ${code}: ${stderr}`, "exit", stderr),
          );
        }
      });

      if (stdin !== undefined) {
        proc.stdin.on("error", () => {
          // Swallow EPIPE in case git exited early
        });
        proc.stdin.write(stdin);
        proc.stdin.end();
      }
    });
  }
}
