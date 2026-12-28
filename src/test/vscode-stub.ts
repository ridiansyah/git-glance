// Stands in for the `vscode` module, which only exists inside the extension host.
// Bundled through esbuild's --alias, so it holds just what the tested files touch.

export const window: { activeTextEditor: unknown; createTextEditorDecorationType: () => object } = {
  activeTextEditor: undefined,
  createTextEditorDecorationType: () => ({ dispose() {} }),
};

export const workspace = {
  isTrusted: true,
  settings: {} as Record<string, unknown>,
  getConfiguration: () => ({
    get: (key: string, fallback: unknown) =>
      key in workspace.settings ? workspace.settings[key] : fallback,
  }),
};

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };

export const DecorationRangeBehavior = { ClosedClosed: 1 };

export const Uri = { file: (fsPath: string) => ({ scheme: "file", fsPath }) };

export class ThemeColor {
  constructor(public id: string) {}
}

export class Range {
  constructor(
    public start: unknown,
    public end: unknown,
  ) {}
}

export class MarkdownString {
  value = "";
  appendMarkdown(text: string) {
    this.value += text;
  }
}
