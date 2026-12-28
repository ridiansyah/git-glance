import test from "node:test";
import * as assert from "node:assert";
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitService } from "../git";
import { BlameRequest } from "../types";

// Keep the developer's global git config (signing, ignore-revs, ...) out of these tests.
// An empty file, not os.devNull: on Windows that is `\\.\nul`, which git can't open.
const emptyGlobalConfig = path.join(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "git-glance-cfg-")), "gitconfig");
fs.writeFileSync(emptyGlobalConfig, "");
process.env.GIT_CONFIG_GLOBAL = emptyGlobalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const ME = { name: "Test Author", email: "author@example.com" };
const BOT = { name: "Formatter Bot", email: "bot@example.com" };

function git(cwd: string, args: string[], who = ME): string {
  return cp.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
    },
  });
}

/** Repo with `a.txt` = "one\ntwo\nthree\n" committed as "init" by ME. */
function createRepo(): { root: string; file: string; cleanup: () => void } {
  // realpath: macOS tmpdir is a symlink, and git reports the resolved root.
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "git-glance-test-")),
  );
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", ME.email]);
  git(root, ["config", "commit.gpgsign", "false"]);
  const file = path.join(root, "a.txt");
  fs.writeFileSync(file, "one\ntwo\nthree\n");
  git(root, ["add", "a.txt"]);
  git(root, ["commit", "-qm", "init"]);
  return {
    root,
    file,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function request(
  file: string,
  line: number,
  overrides: Partial<BlameRequest> = {},
): BlameRequest {
  return {
    filePath: file,
    line,
    documentVersion: 1,
    lineCount: 4, // VS Code counts the empty line after the final newline
    isDirty: false,
    getText: () => fs.readFileSync(file, "utf8"),
    ...overrides,
  };
}

test("GitService - clean file is blamed whole and cached", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const blame = await gitService.getBlameForLine(request(file, 1));
    assert.ok(blame);
    assert.strictEqual(blame.author, ME.name);
    assert.strictEqual(blame.summary, "init");
    assert.strictEqual(blame.isUncommitted, false);
    assert.strictEqual(blame.isCurrentUser, true);
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 0), true);
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 2), true);

    // The trailing empty line has no blame, but doesn't break the others
    assert.strictEqual(await gitService.getBlameForLine(request(file, 3)), null);
    assert.ok(await gitService.getBlameForLine(request(file, 0)));
  } finally {
    cleanup();
  }
});

test("GitService - dirty buffer is blamed whole via --contents and read once", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    let reads = 0;
    const dirty = {
      documentVersion: 2,
      isDirty: true,
      getText: () => {
        reads++;
        return "one\nTWO\nthree\n";
      },
    };

    const edited = await gitService.getBlameForLine(request(file, 1, dirty));
    assert.ok(edited);
    assert.strictEqual(edited.isUncommitted, true);
    assert.strictEqual(edited.author, "You");

    const untouched = await gitService.getBlameForLine(request(file, 0, dirty));
    assert.ok(untouched);
    assert.strictEqual(untouched.summary, "init");
    assert.strictEqual(reads, 1, "second line should be a cache hit");
  } finally {
    cleanup();
  }
});

test("GitService - trailing empty line of a large dirty file doesn't hide other lines", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    // lineCount > 2500 forces single-line blame
    const dirty = {
      documentVersion: 2,
      isDirty: true,
      lineCount: 3000,
      getText: () => "one\ntwo\nthree\n",
    };
    assert.strictEqual(await gitService.getBlameForLine(request(file, 3, dirty)), null);
    const blame = await gitService.getBlameForLine(request(file, 0, dirty));
    assert.ok(blame);
    assert.strictEqual(blame.summary, "init");
  } finally {
    cleanup();
  }
});

test("GitService - untracked file returns null", async () => {
  const { root, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const untracked = path.join(root, "new.txt");
    fs.writeFileSync(untracked, "hello\n");
    assert.strictEqual(await gitService.getBlameForLine(request(untracked, 0)), null);
    assert.strictEqual(await gitService.getBlameForLine(request(untracked, 0)), null);
  } finally {
    cleanup();
  }
});

test("GitService - saved uncommitted line uses the file mtime", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    fs.writeFileSync(file, "one\ntwo\nthree\nfour\n");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(file, twoHoursAgo, twoHoursAgo);

    const blame = await gitService.getBlameForLine(
      request(file, 3, { lineCount: 5 }),
    );
    assert.ok(blame);
    assert.strictEqual(blame.isUncommitted, true);
    assert.ok(Math.abs(blame.authorDate.getTime() - twoHoursAgo.getTime()) < 2000);
  } finally {
    cleanup();
  }
});

test("GitService - whole-file timeout falls back to single-line blame", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService({ fullBlameMs: 1 });
    const blame = await gitService.getBlameForLine(request(file, 0));
    assert.ok(blame, "single-line fallback should still return a blame");
    assert.strictEqual(blame.summary, "init");
    // Only the requested line is cached; the file stays on single-line blame
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 2), false);
    const next = await gitService.getBlameForLine(request(file, 2));
    assert.ok(next);
  } finally {
    cleanup();
  }
});

test("GitService - honors .git-blame-ignore-revs, and survives a malformed one", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    fs.writeFileSync(file, "ONE\ntwo\nthree\n");
    git(root, ["commit", "-qam", "reformat"], BOT);
    const reformatSha = git(root, ["rev-parse", "HEAD"]).trim();
    const ignoreRevs = path.join(root, ".git-blame-ignore-revs");
    fs.writeFileSync(ignoreRevs, `# formatting\n${reformatSha}\n`);

    const gitService = new GitService();
    const ignored = await gitService.getBlameForLine(request(file, 0));
    assert.ok(ignored);
    assert.strictEqual(ignored.summary, "init");

    gitService.setOptions({
      remoteName: "",
      useIgnoreRevsFile: false,
      commitUrlTemplate: "",
    });
    const plain = await gitService.getBlameForLine(request(file, 0));
    assert.ok(plain);
    assert.strictEqual(plain.summary, "reformat");
    assert.strictEqual(plain.author, BOT.name);
    assert.strictEqual(plain.isCurrentUser, false);

    fs.writeFileSync(ignoreRevs, "not-a-sha\n");
    gitService.setOptions({
      remoteName: "",
      useIgnoreRevsFile: true,
      commitUrlTemplate: "",
    });
    const fallback = await gitService.getBlameForLine(request(file, 0));
    assert.ok(fallback, "a malformed ignore-revs file must not break blame");
    assert.strictEqual(fallback.summary, "reformat");
  } finally {
    cleanup();
  }
});

test("GitService - blames repositories without the ignore-revs file named in git config", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    git(root, ["config", "blame.ignoreRevsFile", ".git-blame-ignore-revs"]);
    const blame = await new GitService().getBlameForLine(request(file, 0));
    assert.strictEqual(blame?.summary, "init");
  } finally {
    cleanup();
  }
});

test("GitService - turning ignore-revs off also covers a file named in git config", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    fs.writeFileSync(file, "ONE\ntwo\nthree\n");
    git(root, ["commit", "-qam", "reformat"], BOT);
    fs.writeFileSync(path.join(root, "revs.txt"), git(root, ["rev-parse", "HEAD"]));
    git(root, ["config", "blame.ignoreRevsFile", "revs.txt"]);

    const gitService = new GitService();
    gitService.setOptions({ remoteName: "", useIgnoreRevsFile: false, commitUrlTemplate: "" });
    const blame = await gitService.getBlameForLine(request(file, 0));
    assert.strictEqual(blame?.summary, "reformat");
  } finally {
    cleanup();
  }
});

test(
  "GitService - git older than 2.23 blames without ignore-revs options",
  { skip: process.platform === "win32" && "the fake git is a shell script" },
  async () => {
    const { root, file, cleanup } = createRepo();
    try {
      const oldGit = path.join(root, "old-git");
      fs.writeFileSync(
        oldGit,
        `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --*ignore-revs-file) echo "error: unknown option \\\`\${arg#--}'" >&2; exit 129 ;;
  esac
done
exec git "$@"
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(root, ".git-blame-ignore-revs"), "");
      for (const useIgnoreRevsFile of [true, false]) {
        const gitService = new GitService();
        gitService.setGitPath(oldGit);
        gitService.setOptions({ remoteName: "", useIgnoreRevsFile, commitUrlTemplate: "" });
        const blame = await gitService.getBlameForLine(request(file, 0));
        assert.strictEqual(blame?.summary, "init");
      }
    } finally {
      cleanup();
    }
  },
);

test("GitService - commit details accept only a commit SHA", async () => {
  const { root, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const target = path.join(root, "keep.txt");
    fs.writeFileSync(target, "original");
    assert.strictEqual(await gitService.getCommitMetadata(root, `--output=${target}`), null);
    assert.strictEqual(fs.readFileSync(target, "utf8"), "original");

    const sha = git(root, ["rev-parse", "HEAD"]).trim();
    assert.strictEqual((await gitService.getCommitMetadata(root, sha))?.summary, "init");
  } finally {
    cleanup();
  }
});

test("GitService - abortOtherBlames stops files the user left, and they can be blamed again", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    const other = path.join(root, "b.txt");
    fs.writeFileSync(other, "bee\n");
    git(root, ["add", "b.txt"]);
    git(root, ["commit", "-qm", "add b"]);

    const gitService = new GitService();
    // Repository lookups cached first, so the next calls go straight to git blame.
    await gitService.getBlameForLine(request(other, 0));
    gitService.clearCache(other);

    const left = gitService.getBlameForLine(request(file, 0));
    const active = gitService.getBlameForLine(request(other, 0));
    await new Promise((resolve) => setImmediate(resolve));
    gitService.abortOtherBlames(other);

    assert.strictEqual(await left, null);
    assert.strictEqual((await active)?.summary, "add b");
    assert.strictEqual((await gitService.getBlameForLine(request(file, 0)))?.summary, "init");
  } finally {
    cleanup();
  }
});

test("GitService - remote selection", async () => {
  const { root, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    assert.strictEqual(await gitService.getRemoteBaseUrl(root), null);

    git(root, ["remote", "add", "upstream", "git@github.com:acme/upstream.git"]);
    gitService.clearRepoCache(root);
    assert.strictEqual(
      await gitService.getRemoteBaseUrl(root),
      "git@github.com:acme/upstream.git",
    );

    git(root, ["remote", "add", "origin", "https://github.com/me/fork.git"]);
    gitService.clearRepoCache(root);
    assert.strictEqual(
      await gitService.getRemoteBaseUrl(root),
      "https://github.com/me/fork.git",
    );

    gitService.setOptions({
      remoteName: "upstream",
      useIgnoreRevsFile: true,
      commitUrlTemplate: "",
    });
    assert.strictEqual(
      await gitService.getRemoteBaseUrl(root),
      "git@github.com:acme/upstream.git",
    );
  } finally {
    cleanup();
  }
});

test("GitService - clearRepoCache only drops that repository", async () => {
  const a = createRepo();
  const b = createRepo();
  try {
    const gitService = new GitService();
    await gitService.getBlameForLine(request(a.file, 0));
    await gitService.getBlameForLine(request(b.file, 0));

    gitService.clearRepoCache(a.root);
    assert.strictEqual(gitService.hasCachedBlame(a.file, 1, 0), false);
    assert.strictEqual(gitService.hasCachedBlame(b.file, 1, 0), true);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("GitService - a blame finishing after clearCache isn't cached", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const pending = gitService.getBlameForLine(request(file, 0));
    gitService.clearCache(file);
    await pending;
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 0), false);
  } finally {
    cleanup();
  }
});

test("GitService - Bitbucket and other providers commit URL integration", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    git(root, [
      "remote",
      "add",
      "origin",
      "ssh://git@bitbucket.company.com:7999/PROJ/repo.git",
    ]);
    const blame = await gitService.getBlameForLine(request(file, 0));
    assert.ok(blame);
    assert.strictEqual(
      blame.remoteCommitUrl,
      `https://bitbucket.company.com/projects/PROJ/repos/repo/commits/${blame.sha}`,
    );
  } finally {
    cleanup();
  }
});


test("GitService - one whole-file blame is one cache entry, dropped per file", async () => {
  const { file, root, cleanup } = createRepo();
  try {
    git(root, ["remote", "add", "origin", "git@bitbucket.org:org/repo.git"]);
    const gitService = new GitService();
    const first = await gitService.getBlameForLine(request(file, 0));
    const second = await gitService.getBlameForLine(request(file, 1));
    assert.ok(first && second);
    // Lines of one commit share a single URL string
    assert.strictEqual(first.remoteCommitUrl, second.remoteCommitUrl);
    assert.ok(first.remoteCommitUrl?.includes("/commits/"));

    // A newer version replaces the older one: VS Code never goes back to an old version.
    await gitService.getBlameForLine(request(file, 0, { documentVersion: 2 }));
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 2), false);
    assert.strictEqual(gitService.hasCachedBlame(file, 2, 2), true);

    gitService.clearCache(file);
    assert.strictEqual(gitService.hasCachedBlame(file, 2, 0), false);
  } finally {
    cleanup();
  }
});

test("GitService - many cached files never evict each other's lines", async () => {
  const { root, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const name = path.join(root, `big-${i}.txt`);
      fs.writeFileSync(name, Array.from({ length: 2400 }, (_, n) => `l${n}`).join("\n") + "\n");
      git(root, ["add", `big-${i}.txt`]);
      files.push(name);
    }
    git(root, ["commit", "-qm", "big"]);
    for (const name of files) {
      await gitService.getBlameForLine(request(name, 0, { lineCount: 2401 }));
    }
    for (const name of files) {
      assert.strictEqual(gitService.hasCachedBlame(name, 1, 2399), true);
    }
  } finally {
    cleanup();
  }
});

test("GitService - getRepoRoot returns a native path", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    assert.strictEqual(await gitService.getRepoRoot(file), path.resolve(root));
  } finally {
    cleanup();
  }
});

test("GitService - a missing git executable isn't cached as 'not a repository'", async () => {
  const { file, cleanup } = createRepo();
  try {
    const logged: string[] = [];
    const gitService = new GitService({}, { info: () => {}, warn: (m) => logged.push(m) });
    let reported = 0;
    gitService.onGitMissing = () => reported++;

    gitService.setGitPath("git-glance-no-such-git");
    assert.strictEqual(await gitService.getBlameForLine(request(file, 0)), null);
    assert.strictEqual(await gitService.getBlameForLine(request(file, 1)), null);
    assert.strictEqual(reported, 1, "reported once, not per call");
    assert.strictEqual(logged.filter((m) => m.startsWith("Cannot start git")).length, 1);

    gitService.setGitPath("git");
    const blame = await gitService.getBlameForLine(request(file, 0));
    assert.ok(blame, "works once a real git is set");
  } finally {
    cleanup();
  }
});

test("GitService - clearRepoCache accepts the repository root in either slash style", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    await gitService.getBlameForLine(request(file, 0));
    gitService.clearRepoCache(root.split(path.sep).join("/"));
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 0), false);
  } finally {
    cleanup();
  }
});

test("GitService - git messages stay English under another locale", async () => {
  const { file, cleanup } = createRepo();
  const previous = { LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE };
  process.env.LANG = "de_DE.UTF-8";
  process.env.LANGUAGE = "de";
  try {
    const gitService = new GitService();
    // Line 4 doesn't exist ("has only 3 lines"); the other lines must keep working.
    const big = request(file, 3, { lineCount: 3000 });
    assert.strictEqual(await gitService.getBlameForLine(big), null);
    assert.ok(await gitService.getBlameForLine(request(file, 0, { lineCount: 3000 })));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    cleanup();
  }
});

test("GitService - a new git path keeps blames and retries failures", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const untracked = path.join(root, "new.txt");
    fs.writeFileSync(untracked, "hello\n");
    assert.ok(await gitService.getBlameForLine(request(file, 0)));
    assert.strictEqual(await gitService.getBlameForLine(request(untracked, 0)), null);

    git(root, ["add", "new.txt"]);
    git(root, ["commit", "-qm", "add new"]);
    gitService.setGitPath("git-glance-other-git");
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 0), true, "blame kept");

    gitService.setGitPath("git");
    const retried = await gitService.getBlameForLine(request(untracked, 0));
    assert.ok(retried, "the failed file is blamed again");
    assert.strictEqual(retried.summary, "add new");
  } finally {
    cleanup();
  }
});

test("GitService - opening a repository only re-blames files that moved into it", async () => {
  const { root, file, cleanup } = createRepo();
  try {
    const innerDir = path.join(root, "inner");
    fs.mkdirSync(innerDir);
    const innerFile = path.join(innerDir, "b.txt");
    fs.writeFileSync(innerFile, "bee\n");
    git(root, ["add", "inner/b.txt"]);
    git(root, ["commit", "-qm", "outer adds b"]);

    const gitService = new GitService();
    const innerRequest = request(innerFile, 0, { lineCount: 2 });
    assert.strictEqual((await gitService.getBlameForLine(innerRequest))?.summary, "outer adds b");
    await gitService.getBlameForLine(request(file, 0));

    gitService.onRepositoryOpened(root);
    assert.strictEqual(gitService.hasCachedBlame(innerFile, 1, 0), true, "same repository: kept");

    git(innerDir, ["init", "-q"]);
    git(innerDir, ["config", "commit.gpgsign", "false"]);
    git(innerDir, ["add", "b.txt"]);
    git(innerDir, ["commit", "-qm", "inner adds b"]);
    gitService.onRepositoryOpened(innerDir);

    assert.strictEqual(gitService.hasCachedBlame(innerFile, 1, 0), false);
    assert.strictEqual(gitService.hasCachedBlame(file, 1, 0), true);
    assert.strictEqual((await gitService.getBlameForLine(innerRequest))?.summary, "inner adds b");
  } finally {
    cleanup();
  }
});

test("GitService - saving keeps the blame of that version", async () => {
  const { file, cleanup } = createRepo();
  try {
    const gitService = new GitService();
    const dirty = {
      documentVersion: 2,
      isDirty: true,
      getText: () => "one\nTWO\nthree\n",
    };
    assert.ok(await gitService.getBlameForLine(request(file, 1, dirty)));

    fs.writeFileSync(file, "one\nTWO\nthree\n");
    const savedAt = Date.now();
    gitService.onFileSaved(file, 2);
    assert.strictEqual(gitService.hasCachedBlame(file, 2, 0), true);

    const saved = await gitService.getBlameForLine(request(file, 1, { documentVersion: 2 }));
    assert.ok(saved);
    assert.strictEqual(saved.isUncommitted, true);
    assert.ok(saved.authorDate.getTime() >= savedAt, "uncommitted line dated at the save");

    // A save of a version that was never blamed forgets the file.
    gitService.onFileSaved(file, 3);
    assert.strictEqual(gitService.hasCachedBlame(file, 2, 0), false);
  } finally {
    cleanup();
  }
});

test("GitService - large files are blamed in 200-line blocks", async () => {
  const { root, cleanup } = createRepo();
  try {
    const big = path.join(root, "big.txt");
    fs.writeFileSync(big, Array.from({ length: 450 }, (_, n) => `l${n}`).join("\n") + "\n");
    git(root, ["add", "big.txt"]);
    git(root, ["commit", "-qm", "big"]);

    const gitService = new GitService();
    const large = (line: number) => request(big, line, { lineCount: 3000 });
    assert.strictEqual((await gitService.getBlameForLine(large(10)))?.summary, "big");
    assert.strictEqual(gitService.hasCachedBlame(big, 1, 199), true, "same block");
    assert.strictEqual(gitService.hasCachedBlame(big, 1, 200), false, "next block");

    // The last block is shorter than 200 lines; git reports how many lines exist.
    assert.strictEqual((await gitService.getBlameForLine(large(449)))?.summary, "big");
    assert.strictEqual(gitService.hasCachedBlame(big, 1, 420), true);
    assert.strictEqual(await gitService.getBlameForLine(large(450)), null);
    // A block that starts past the end of the file.
    assert.strictEqual(await gitService.getBlameForLine(large(700)), null);
    assert.strictEqual((await gitService.getBlameForLine(large(0)))?.summary, "big");
  } finally {
    cleanup();
  }
});
