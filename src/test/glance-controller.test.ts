import test from "node:test";
import * as assert from "node:assert";
import * as vscode from "vscode";
import { DecorationManager } from "../decoration";
import { GitService, createUncommittedBlame } from "../git";
import { GlanceController } from "../glance-controller";
import { BlameInfo, BlameRequest } from "../types";

const stub = vscode as unknown as {
  window: { activeTextEditor: unknown };
  workspace: { settings: Record<string, unknown> };
};

const DELAY = 20;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createEditor(fileName: string, scheme = "file") {
  const rendered: Array<{ renderOptions: { after: Record<string, unknown> } }[]> = [];
  const editor = {
    document: {
      fileName,
      uri: { scheme, fsPath: fileName },
      version: 1,
      lineCount: 100,
      isDirty: false,
      isUntitled: false,
      getText: () => "",
      lineAt: (line: number) => ({ range: { end: { line, character: 10 } } }),
    },
    selection: { active: { line: 0 }, isSingleLine: true },
    setDecorations: (_type: unknown, options: never) => rendered.push(options),
  };
  return { editor: editor as unknown as vscode.TextEditor, state: editor, rendered };
}

function blameOf(request: BlameRequest): BlameInfo {
  return {
    ...createUncommittedBlame(request.line, "/repo"),
    sha: String(request.line + 1).repeat(40),
    author: "Jane Doe",
    authorEmail: "jane@example.com",
    summary: "Add JWT middleware",
    isUncommitted: false,
    isCurrentUser: false,
  };
}

/** GitService whose blames never spawn git and take `blameMs`. */
function createController(blameMs = 0) {
  stub.workspace.settings = { delay: DELAY };
  const gitService = new GitService();
  const blamed: string[] = [];
  const cleared: Array<string | undefined> = [];
  gitService.getBlameForLine = async (request, signal) => {
    blamed.push(request.filePath);
    await wait(blameMs);
    return signal?.aborted ? null : blameOf(request);
  };
  gitService.clearCache = (filePath) => {
    cleared.push(filePath);
  };
  const controller = new GlanceController(gitService, new DecorationManager());
  const open = (editor: vscode.TextEditor) => {
    stub.window.activeTextEditor = editor;
    controller.onActiveEditorChange(editor);
  };
  return { controller, blamed, cleared, open };
}

test("GlanceController - files passed through quickly are not blamed", async () => {
  const { controller, blamed, open } = createController();
  for (const name of ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts"]) {
    open(createEditor(name).editor);
  }
  await wait(DELAY * 3);
  assert.deepStrictEqual(blamed, ["/repo/c.ts"]);
  controller.dispose();
});

test("GlanceController - closing the git: side of a diff keeps the file's blame", () => {
  const { controller, cleared } = createController();
  controller.onDocumentClose(createEditor("/repo/a.ts", "git").editor.document);
  assert.deepStrictEqual(cleared, []);
  controller.onDocumentClose(createEditor("/repo/a.ts").editor.document);
  assert.deepStrictEqual(cleared, ["/repo/a.ts"]);
  controller.dispose();
});

test("GlanceController - commands get the blame of the line under the cursor", async () => {
  const { controller, open } = createController(30);
  const { editor, state } = createEditor("/repo/a.ts");
  open(editor);
  assert.strictEqual((await controller.getActiveLineBlame())?.line, 0);

  state.selection.active.line = 5;
  controller.onSelectionChange({ textEditor: editor } as vscode.TextEditorSelectionChangeEvent);
  const blame = await controller.getActiveLineBlame();
  assert.strictEqual(blame?.line, 5);
  assert.strictEqual(blame?.sha, "6".repeat(40));
  controller.dispose();
});

test("GlanceController - renders author, time and message after the line", async () => {
  const { controller, open } = createController();
  const { editor, rendered } = createEditor("/repo/a.ts");
  open(editor);
  await wait(DELAY * 3);
  const text = rendered[rendered.length - 1][0].renderOptions.after;
  assert.strictEqual(text.contentText, "Jane Doe, just now: Add JWT middleware");
  controller.dispose();
});
