import * as vscode from "vscode";
import { GitService } from "./git";
import { DecorationManager } from "./decoration";
import { GlanceController } from "./glance-controller";
import { registerCommands } from "./commands";
import { AvatarService } from "./utils/avatar";
import { createGitHubTokenProvider, signInToGitHub } from "./utils/auth";

let controller: GlanceController | undefined;
let decorationManager: DecorationManager | undefined;
let gitService: GitService | undefined;
let avatarService: AvatarService | undefined;
let logChannel: vscode.LogOutputChannel | undefined;

function getLogChannel(): vscode.LogOutputChannel {
  if (logChannel === undefined) {
    logChannel = vscode.window.createOutputChannel("Git Glance", { log: true });
  }
  return logChannel;
}

export function activate(context: vscode.ExtensionContext) {
  gitService = new GitService(
    {},
    {
      info: (message) => getLogChannel().info(message),
      warn: (message) => getLogChannel().warn(message),
    },
  );
  gitService.onGitMissing = () => {
    vscode.window
      .showWarningMessage(
        "Git Glance: git was not found. Install git or set 'git.path' in settings.",
        "Open Settings",
        "Show Log",
      )
      .then((choice) => {
        if (choice === "Open Settings") {
          vscode.commands.executeCommand(
            "workbench.action.openSettings",
            "git.path",
          );
        } else if (choice === "Show Log") {
          getLogChannel().show(true);
        }
      });
  };
  decorationManager = new DecorationManager();
  avatarService = new AvatarService(
    context.globalStorageUri?.fsPath,
    createGitHubTokenProvider(context.globalState, (host) =>
      gitService!.getStoredCredential(host),
    ),
    (message) => getLogChannel().info(message),
  );
  controller = new GlanceController(
    gitService,
    decorationManager,
    avatarService,
  );

  // Register commands
  registerCommands(context, controller, gitService, () =>
    getLogChannel().show(true),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("gitGlance.signInGitHub", () =>
      signInToGitHub(),
    ),
  );

  // Register event listeners
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      controller?.onActiveEditorChange(editor);
    }),

    vscode.window.onDidChangeTextEditorSelection((event) => {
      controller?.onSelectionChange(event);
    }),

    vscode.workspace.onDidChangeTextDocument((event) => {
      controller?.onDocumentChange(event);
    }),

    vscode.workspace.onDidSaveTextDocument((document) => {
      controller?.onDocumentSave(document);
    }),

    vscode.workspace.onDidCloseTextDocument((document) => {
      controller?.onDocumentClose(document);
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("gitGlance")) {
        controller?.reloadConfig();
      }
    }),

    vscode.authentication.onDidChangeSessions((e) => {
      if (e.provider.id === "github" || e.provider.id === "github-enterprise") {
        avatarService?.resetLookups();
        controller?.refreshActiveEditor();
      }
    }),

    vscode.window.onDidChangeWindowState((e) => {
      if (e.focused && vscode.window.activeTextEditor) {
        controller?.updateBlame(vscode.window.activeTextEditor, true);
      }
    }),

    {
      dispose: () => {
        controller?.dispose();
        decorationManager?.dispose();
        avatarService?.dispose();
        gitService?.dispose();
        logChannel?.dispose();
      },
    },
  );

  watchExternalCommits(context);
  scheduleAvatarPrune(context);

  // Run immediately on active editor if any
  if (vscode.window.activeTextEditor) {
    controller.onActiveEditorChange(vscode.window.activeTextEditor);
  }
}

const AVATAR_PRUNE_KEY = "gitGlance.avatarPrune.lastRun";
const AVATAR_PRUNE_DELAY_MS = 30 * 1000;
const AVATAR_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Deletes old avatar files at most once a day, after startup has settled. */
function scheduleAvatarPrune(context: vscode.ExtensionContext) {
  const lastRun = context.globalState.get<number>(AVATAR_PRUNE_KEY);
  if (lastRun !== undefined && Date.now() - lastRun < AVATAR_PRUNE_INTERVAL_MS) {
    return;
  }
  const timer = setTimeout(() => {
    void context.globalState.update(AVATAR_PRUNE_KEY, Date.now());
    void avatarService?.pruneDiskCache();
  }, AVATAR_PRUNE_DELAY_MS);
  context.subscriptions.push({ dispose: () => clearTimeout(timer) });
}

// Subset of the vscode.git extension API (v1) used here.
interface GitApiRepository {
  rootUri: vscode.Uri;
  state: {
    HEAD?: { commit?: string };
    onDidChange: vscode.Event<void>;
  };
}

interface GitApi {
  repositories: GitApiRepository[];
  onDidOpenRepository: vscode.Event<GitApiRepository>;
  /** The git executable VS Code resolved (`git.path`, registry, known install folders). */
  git?: { path?: string };
}

/**
 * Clears a repository's blame cache when its HEAD commit changes (commit, amend,
 * checkout, reset from the terminal or the SCM view).
 *
 * `repo.state.onDidChange` also fires on every status refresh (saves, window focus,
 * any working tree change), so reacting to every event would empty the cache constantly.
 */
function watchExternalCommits(context: vscode.ExtensionContext) {
  const gitExtension = vscode.extensions.getExtension("vscode.git");
  if (!gitExtension) {
    return;
  }

  const watchRepository = (repo: GitApiRepository) => {
    let head = repo.state.HEAD?.commit;
    context.subscriptions.push(
      repo.state.onDidChange(() => {
        const nextHead = repo.state.HEAD?.commit;
        if (nextHead === head) {
          return;
        }
        head = nextHead;
        gitService?.clearRepoCache(repo.rootUri.fsPath);
        controller?.refreshActiveEditor();
      }),
    );
  };

  const attach = () => {
    try {
      const gitApi: GitApi | undefined = gitExtension.exports?.getAPI?.(1);
      if (!gitApi) {
        return;
      }
      // A bare `git` only works when it is on PATH; VS Code's own lookup also finds
      // installs that aren't (common on Windows).
      const gitPath = gitApi.git?.path;
      if (typeof gitPath === "string" && gitPath.length > 0) {
        gitService?.setGitPath(gitPath);
        controller?.refreshActiveEditor();
      }
      gitApi.repositories.forEach(watchRepository);
      context.subscriptions.push(
        gitApi.onDidOpenRepository((repo) => {
          watchRepository(repo);
          // A folder that just became a repository was cached as "not a repository".
          gitService?.onRepositoryOpened(repo.rootUri.fsPath);
          controller?.refreshActiveEditor();
        }),
      );
    } catch {
      // Git extension API unavailable (e.g. git.enabled = false)
    }
  };

  if (gitExtension.isActive) {
    attach();
  } else {
    gitExtension.activate().then(attach, () => {});
  }
}

export function deactivate() {
  controller?.dispose();
  decorationManager?.dispose();
  avatarService?.dispose();
  gitService?.dispose();
}
