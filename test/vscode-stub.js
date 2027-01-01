// Minimal stand-in for the `vscode` module, enough for the non-UI modules.
const cfg = (globalThis.__anamnesisConfig = globalThis.__anamnesisConfig || {
  serverUrl: "",
  clientId: "",
  secretKey: "",
  defaultTag: "default",
});

class EventEmitter {
  constructor() { this.listeners = []; }
  get event() { return (fn) => { this.listeners.push(fn); return { dispose: () => {} }; }; }
  fire(v) { for (const fn of this.listeners) fn(v); }
  dispose() { this.listeners = []; }
}

class TreeItem {
  constructor(label, collapsibleState = 0) { this.label = label; this.collapsibleState = collapsibleState; }
}
class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
class ThemeColor { constructor(id) { this.id = id; } }
class MarkdownString {
  constructor(value = "") { this.value = value; }
  appendText(text) { this.value += text; return this; }
  appendMarkdown(text) { this.value += text; return this; }
}

/** Records what the code shows, and lets a test choose the answers: globalThis.__anamnesisUi. */
const ui = (globalThis.__anamnesisUi = globalThis.__anamnesisUi || { messages: [], answers: {}, clipboard: "" });
const say = (text) => (ui.messages.push(text), Promise.resolve(undefined));
const none = () => ({ dispose() {} });
class Uri {
  constructor(fsPath) { this.fsPath = fsPath; this.scheme = "file"; }
  static file(p) { return new Uri(p); }
  static parse(p) { return new Uri(p); }
  static joinPath(base, ...parts) { return new Uri(require("path").join(base.fsPath, ...parts)); }
  toString() { return this.fsPath; }
}

module.exports = {
  Uri,
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  ViewColumn: { Active: -1, Beside: -2 },
  TabInputWebview: class TabInputWebview {},
  EventEmitter,
  TreeItem,
  ThemeIcon,
  ThemeColor,
  MarkdownString,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  workspace: {
    fs: {
      writeFile: async (uri, data) => require("fs").writeFileSync(uri.fsPath, data),
      readFile: async (uri) => require("fs").readFileSync(uri.fsPath),
      stat: async (uri) => require("fs").statSync(uri.fsPath),
    },
    getConfiguration: () => ({ get: (k) => cfg[k] }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    registerTextDocumentContentProvider: none,
  },
  window: {
    state: { focused: true },
    activeColorTheme: { kind: 2 },
    onDidChangeWindowState: none,
    onDidChangeActiveColorTheme: none,
    showInformationMessage: say,
    showWarningMessage: (text, ...rest) => (ui.messages.push(text), Promise.resolve(typeof ui.answers.warning === "function" ? ui.answers.warning(text, ...rest) : undefined)),
    showErrorMessage: say,
    setStatusBarMessage: say,
    showSaveDialog: async () => ui.answers.save,
    showOpenDialog: async () => ui.answers.open,
    showQuickPick: async (items, options) => ui.answers.pick?.(await items, options),
    createWebviewPanel: (...args) => ui.createPanel(...args),
    registerWebviewViewProvider: (id, provider) => ((ui.views = { ...ui.views, [id]: provider }), none()),
    registerWebviewPanelSerializer: none,
    createInputBox: () => (globalThis.__anamnesisInputBox?.() ?? { show() {}, hide() {}, dispose() {}, onDidChangeValue() {}, onDidAccept() {}, onDidHide() {} }),
  },
  commands: {
    registerCommand: (id, run) => ((ui.commands = { ...ui.commands, [id]: run }), none()),
    executeCommand: (...args) => (globalThis.__anamnesisExec ? globalThis.__anamnesisExec(...args) : Promise.resolve(undefined)),
  },
  env: {
    clipboard: { writeText: async (text) => void (ui.clipboard = text) },
    openExternal: async (uri) => (say(`open ${uri}`), true),
    appName: "Visual Studio Code", uriScheme: "vscode", appRoot: "/Applications/Visual Studio Code.app" },
};
