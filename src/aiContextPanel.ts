import * as vscode from "vscode";
import {
  aiContextConflictOf,
  aiContextVersioningSupported,
  fetchAiContext,
  fetchAiContextVersion,
  saveAiContext,
  updateAiContext,
} from "./api";
import { tokenLabel } from "./contextTokens";
import { createHash } from "crypto";
import { parseTodos, summarizeTodos, type TodoSummary } from "./contextTodos";
import {
  MARKDOWN_TASKS_CSS,
  MARKDOWN_TASKS_JS,
  SECTION_TOGGLE_HTML,
  TASK_LINE_RE,
  planCardHtml,
  refreshIntervalMs,
  sectionChipHtml,
  shouldAutoRefresh,
  structureKey,
  splitFrontMatter,
  statusOfBox,
  taskItemHtml,
} from "./markdownTasks";
import { diffWithDraft, relativeTime } from "./aiContextVersions";
import { browseFolder, planBuild, startBuild, startChat, toolbarDefaults } from "./build/buildService";
import type { BuildTarget } from "./build/types";
import { ICONS } from "./icons";

export type AiContextPanelMode = "view" | "edit";

const MERMAID_EXTENSION_IDS = [
  "bierner.markdown-mermaid",
  "mermaidchart.vscode-mermaid-chart",
  "vstirbu.vscode-mermaid-preview",
  "tomoyukim.vscode-mermaid-editor",
  "bpruitt-goddard.mermaid-markdown-syntax-highlighting",
];

export class AiContextPanel {
  public static current: AiContextPanel | undefined;
  /** Set on activation: BUILD remembers the Project Workspace per project in global state. */
  public static extension: vscode.ExtensionContext | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private _recordId: string | undefined;
  private _mode: AiContextPanelMode = "edit";
  private _onSaved: (() => void) | undefined;
  /** View mode: show this version instead of the latest. */
  private _version: number | undefined;
  /** Edit mode: version the editor text is based on (sent as baseVersion). */
  private _baseVersion: number | undefined;
  private _projectName = "";
  /** Latest version of the record shown (for BUILD on an older version). */
  private _latest = 0;
  /** Version shown in view mode. */
  private _shown = 0;
  /** Open the BUILD popup once the view is loaded (Build with AI… on a tree row). */
  private _buildOnLoad = false;
  /** Live plan progress: poll timer, what is shown (hashes, TODO summary), Build watch window. */
  private _timer: NodeJS.Timeout | undefined;
  private _hash = "";
  private _structure = "";
  private _summary: TodoSummary = summarizeTodos([]);
  private _watchUntil = 0;
  private _refreshing = false;
  private _followLatest = true;
  private _versioned = false;

  private constructor(panel: vscode.WebviewPanel, recordId: string | undefined, mode: AiContextPanelMode) {
    this._panel = panel;
    this._recordId = recordId;
    this._mode = mode;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    vscode.workspace.onDidChangeConfiguration(
      (e) => {
        if (this._mode === "view" && e.affectsConfiguration("anamnesis.build")) void this._postDefaults();
        if (e.affectsConfiguration("anamnesis.aiContext.autoRefreshSeconds")) this._schedule();
      },
      null,
      this._disposables
    );
    this._panel.webview.onDidReceiveMessage(
      (msg) => this._onMessage(msg),
      null,
      this._disposables
    );
    // Poll only while the preview is visible; refresh at once when it comes back.
    this._panel.onDidChangeViewState(
      () => {
        if (this._panel.visible && this._timer === undefined && this._mode === "view") void this._refresh(false);
        this._schedule();
      },
      null,
      this._disposables
    );
  }

  public static async createOrShow(
    extensionUri: vscode.Uri,
    recordId: string | undefined,
    mode: AiContextPanelMode,
    onSaved?: () => void,
    version?: number,
    openBuild = false
  ): Promise<void> {
    const column = vscode.window.activeTextEditor
      ? vscode.ViewColumn.Two
      : vscode.ViewColumn.One;
    if (AiContextPanel.current) {
      if (AiContextPanel.current._recordId !== recordId) AiContextPanel.current._watchUntil = 0;
      AiContextPanel.current._recordId = recordId;
      AiContextPanel.current._mode = mode;
      AiContextPanel.current._onSaved = onSaved;
      AiContextPanel.current._version = version;
      AiContextPanel.current._buildOnLoad = openBuild && mode === "view";
      AiContextPanel.current._panel.reveal(column);
      AiContextPanel.current._render(extensionUri);
      await AiContextPanel.current._load();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "anamnesisAiContext",
      mode === "view" ? "AI Context" : recordId ? "Edit AI Context" : "New AI Context",
      column,
      // enableFindWidget: Cmd/Ctrl+F (and the Search button) open the IDE's find bar over the page.
      { enableScripts: true, retainContextWhenHidden: true, enableFindWidget: true }
    );
    AiContextPanel.current = new AiContextPanel(panel, recordId, mode);
    AiContextPanel.current._onSaved = onSaved;
    AiContextPanel.current._version = version;
    AiContextPanel.current._buildOnLoad = openBuild && mode === "view";
    AiContextPanel.current._render(extensionUri);
    await AiContextPanel.current._load();
  }

  private _buildTarget(): BuildTarget | undefined {
    if (!this._recordId) return undefined;
    return { recordId: this._recordId, projectName: this._projectName, version: this._shown || this._latest, latestVersion: this._latest };
  }

  /** Toolbar: model and effort that Build and Chat use (Anamnesis Settings → Build). */
  private async _postDefaults(): Promise<void> {
    const ext = AiContextPanel.extension;
    if (!ext) return;
    try {
      const d = await toolbarDefaults(ext);
      this._panel.webview.postMessage({ type: "defaults", ...d });
    } catch (err) {
      this._panel.webview.postMessage({ type: "defaults", model: "", effort: "", note: err instanceof Error ? err.message : String(err) });
    }
  }

  /** BUILD popup: the defaults from Anamnesis Settings → Build, and the Project Workspace to confirm. */
  private async _openBuild(): Promise<void> {
    const target = this._buildTarget();
    const ext = AiContextPanel.extension;
    if (!target || !ext) return;
    this._panel.webview.postMessage({ type: "buildOpen", title: `Build ${target.projectName} v${target.version}` });
    try {
      const plan = await planBuild(ext, target);
      this._panel.webview.postMessage({
        type: "buildPlan",
        summary: plan.summary,
        note: plan.note,
        canStart: !!plan.harness,
        folder: plan.folder,
        todos: plan.todos
          ? `TODO list: ${plan.todos.completed} of ${plan.todos.total} completed. The build keeps it updated, so an interrupted build resumes where it stopped.`
          : "",
        older: target.version !== target.latestVersion ? `Builds v${target.version}; the latest is v${target.latestVersion}.` : "",
      });
    } catch (err) {
      this._panel.webview.postMessage({ type: "buildStatus", error: true, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Remembers what is shown, to detect changes (text hash) and status-only changes (structure hash). */
  private _remember(context: string): void {
    this._hash = sha1(context);
    this._structure = sha1(structureKey(context));
    this._summary = summarizeTodos(parseTodos(context));
  }

  /**
   * Re-reads the shown version. Nothing changes on screen unless the text changed. When only task statuses
   * changed (same structure), the page patches the task rows, chips and card instead of re-rendering.
   */
  private async _refresh(manual: boolean): Promise<void> {
    if (this._mode !== "view" || !this._recordId || this._refreshing) return;
    this._refreshing = true;
    try {
      const row = await fetchAiContext(this._recordId);
      const latest = Number(row.version) || 0;
      const shown = this._shown || latest;
      let context = row.context || "";
      let tokens = row.tokens;
      let info = row.updatedAt ? `updated ${relativeTime(row.updatedAt)}` : "";
      if (shown !== latest && this._versioned) {
        const v = await fetchAiContextVersion(this._recordId, shown);
        context = v.context;
        tokens = v.tokens;
        info = [v.createdAt ? `saved ${relativeTime(v.createdAt)}` : "", v.changeSummary].filter(Boolean).join(" · ");
      }
      this._latest = latest;
      const changed = sha1(context) !== this._hash;
      if (changed) {
        const patch = sha1(structureKey(context)) === this._structure;
        this._remember(context);
        const rendered = renderMarkdown(context);
        this._panel.webview.postMessage({
          type: "update",
          html: rendered.html,
          meta: viewMeta(shown, latest, tokens, context, info),
          patch,
          mermaid: rendered.hasMermaid && mermaidExtensionInstalled(),
        });
        this._onSaved?.(); // sidebar row: TODO counts / tokens
      }
      this._panel.webview.postMessage({
        type: "live",
        checkedAt: Date.now(),
        changed,
        manual,
        newer: this._followLatest && latest > shown ? latest : 0,
      });
    } catch (err) {
      this._panel.webview.postMessage({ type: "live", manual, error: err instanceof Error ? err.message : String(err) });
    } finally {
      this._refreshing = false;
    }
  }

  /** Starts or stops polling (visible panel, plan in progress, setting anamnesis.aiContext.autoRefreshSeconds). */
  private _schedule(): void {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
    const ms = refreshIntervalMs(vscode.workspace.getConfiguration("anamnesis.aiContext").get<number>("autoRefreshSeconds"));
    const on =
      this._mode === "view" &&
      !!this._recordId &&
      shouldAutoRefresh({ visible: this._panel.visible, intervalSeconds: ms / 1000, summary: this._summary, watchUntil: this._watchUntil, now: Date.now() });
    void this._panel.webview.postMessage({ type: "liveState", on, seconds: ms / 1000 });
    if (!on) return;
    this._timer = setTimeout(() => {
      void this._refresh(false).finally(() => this._schedule());
    }, ms);
  }

  private async _load(): Promise<void> {
    if (this._mode === "edit" && !this._recordId) {
      this._panel.title = "New AI Context";
      this._baseVersion = undefined;
      this._panel.webview.postMessage({ type: "record", projectName: "", context: "" });
      return;
    }
    if (!this._recordId) {
      return;
    }
    try {
      const row = await fetchAiContext(this._recordId);
      const projectName = row.projectName || "";
      this._projectName = projectName;
      const latest = Number(row.version) || 0;
      this._latest = latest;
      const versioned = aiContextVersioningSupported(this._recordId) && latest > 0;
      if (this._mode === "view") {
        let context = row.context || "";
        let shown = latest;
        let tokens = row.tokens;
        let info = row.updatedAt ? `updated ${relativeTime(row.updatedAt)}` : "";
        if (this._version !== undefined && this._version !== latest && versioned) {
          const v = await fetchAiContextVersion(this._recordId, this._version);
          context = v.context;
          shown = v.version;
          tokens = v.tokens;
          info = [v.createdAt ? `saved ${relativeTime(v.createdAt)}` : "", v.changeSummary].filter(Boolean).join(" · ");
        }
        this._shown = shown;
        // Opened on the latest version: a newer one saved later is offered, not switched to under the reader.
        this._followLatest = shown === latest;
        this._versioned = versioned;
        this._remember(context);
        this._panel.title = shown && shown !== latest ? `${projectName} v${shown}` : projectName || "AI Context";
        const rendered = renderMarkdown(context);
        this._panel.webview.postMessage({
          type: "view",
          projectName,
          meta: viewMeta(shown, latest, tokens, context, info),
          versioned,
          isLatest: shown === latest,
          version: shown,
          html: rendered.html,
          mermaid: rendered.hasMermaid && mermaidExtensionInstalled(),
          mermaidSkipped: rendered.hasMermaid && !mermaidExtensionInstalled(),
        });
        void this._postDefaults();
        this._schedule();
        if (this._buildOnLoad) {
          this._buildOnLoad = false;
          await this._openBuild();
        }
        return;
      }
      this._panel.title = `Edit ${projectName || "AI Context"}`;
      this._baseVersion = versioned ? latest : undefined;
      this._panel.webview.postMessage({
        type: "record",
        projectName,
        context: row.context || "",
        meta: versioned ? `Editing v${latest}. Saving creates v${latest + 1}; older versions stay in the history.` : "",
      });
    } catch (err) {
      this._panel.webview.postMessage({
        type: "status",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async _onMessage(msg: any): Promise<void> {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "cancel") {
      this._panel.dispose();
      return;
    }
    if (msg.type === "command" && this._recordId) {
      const target = { recordId: this._recordId, projectName: this._projectName, version: Number(msg.version) || undefined };
      switch (msg.command) {
        case "build":
          await this._openBuild();
          return;
        case "chat": {
          const t = this._buildTarget();
          const ext = AiContextPanel.extension;
          if (!t || !ext) return;
          try {
            const result = await startChat(ext, t);
            void vscode.window.showInformationMessage(`Anamnesis: ${result.message}`);
          } catch (err) {
            void vscode.window.showErrorMessage(`Anamnesis: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            this._panel.webview.postMessage({ type: "chatDone" });
          }
          return;
        }
        case "refresh":
          await this._refresh(true);
          this._schedule();
          return;
        case "showLatest":
          this._version = undefined;
          await this._load();
          return;
        case "find":
          // The page's find bar (enableFindWidget); the preview is the active editor after its button click.
          await vscode.commands.executeCommand("editor.action.webvieweditor.showFind");
          return;
        case "buildDefaults":
          await vscode.commands.executeCommand("anamnesis.openSettings", "build");
          return;
        case "buildBrowse": {
          const t = this._buildTarget();
          const folder = t ? await browseFolder(t, String(msg.folder ?? "")) : undefined;
          if (folder) this._panel.webview.postMessage({ type: "buildFolder", folder });
          return;
        }
        case "buildStart": {
          const t = this._buildTarget();
          const ext = AiContextPanel.extension;
          if (!t || !ext) return;
          this._panel.webview.postMessage({ type: "buildStatus", running: true, detail: "Opening…" });
          try {
            const result = await startBuild(ext, t, String(msg.folder ?? ""));
            this._panel.webview.postMessage({ type: "buildStatus", done: true });
            // The agent records progress in this plan: watch it for an hour even before an item starts.
            this._watchUntil = Date.now() + 60 * 60_000;
            this._schedule();
            void vscode.window.showInformationMessage(`Anamnesis: ${result.message}`);
          } catch (err) {
            this._panel.webview.postMessage({ type: "buildStatus", error: true, detail: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        case "edit":
          await vscode.commands.executeCommand("anamnesis.editAiContext", this._recordId);
          return;
        case "history":
        case "compare":
          await vscode.commands.executeCommand("anamnesis.compareAiContextFromPanel", target, msg.command);
          return;
        case "restore":
          await vscode.commands.executeCommand("anamnesis.compareAiContextFromPanel", target, "restore");
          return;
      }
      return;
    }
    if (msg.type !== "save") return;
    const projectName = String(msg.projectName ?? "").trim();
    const context = String(msg.context ?? "");
    const changeSummary = String(msg.changeSummary ?? "").trim();
    if (!projectName) {
      this._panel.webview.postMessage({
        type: "status",
        ok: false,
        detail: "Project name is required.",
      });
      return;
    }
    this._panel.webview.postMessage({ type: "status", running: true });
    await this._save(projectName, context, changeSummary, false);
  }

  /** Saves a new version; on a stale base asks Compare / Save anyway / Cancel. */
  private async _save(projectName: string, context: string, changeSummary: string, force: boolean): Promise<void> {
    try {
      let version: number | undefined;
      if (this._recordId) {
        const saved = await updateAiContext(this._recordId, {
          projectName,
          context,
          baseVersion: this._baseVersion,
          changeSummary,
          force,
        });
        version = saved.version;
        if (saved.saveStatus === "unchanged") {
          vscode.window.showInformationMessage(`Anamnesis: no changes to save for "${projectName}".`);
          this._onSaved?.();
          this._panel.dispose();
          return;
        }
      } else {
        const saved = await saveAiContext({ projectName, context, changeSummary, mode: "replace" });
        this._recordId = String(saved._id || "");
        version = saved.version;
      }
      this._onSaved?.();
      vscode.window.showInformationMessage(
        `Anamnesis: saved AI Context for "${projectName}"${version ? ` as v${version}` : ""}.`
      );
      this._panel.dispose();
    } catch (err) {
      const conflict = aiContextConflictOf(err);
      if (conflict && this._recordId) {
        this._panel.webview.postMessage({ type: "status", ok: false, detail: "" });
        const pick = await vscode.window.showWarningMessage(
          `"${projectName}" was changed meanwhile: you edited v${conflict.baseVersion}, the latest is v${conflict.latestVersion}.`,
          {
            modal: true,
            detail:
              "Compare shows the latest version next to your text. Save as new version keeps your text as the newest version; the other change stays in the history.",
          },
          "Compare",
          "Save as new version"
        );
        if (pick === "Compare") {
          await diffWithDraft(this._recordId, projectName, conflict.latestVersion, context);
          this._panel.webview.postMessage({
            type: "status",
            ok: false,
            detail: `Not saved yet: v${conflict.latestVersion} is newer than the text you edited. Save again to keep your text as a new version.`,
          });
          this._baseVersion = conflict.latestVersion;
          return;
        }
        if (pick === "Save as new version") {
          await this._save(projectName, context, changeSummary, true);
          return;
        }
        this._panel.webview.postMessage({ type: "status", ok: false, detail: "Not saved." });
        return;
      }
      this._panel.webview.postMessage({
        type: "status",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private _render(extensionUri: vscode.Uri): void {
    void extensionUri;
    const nonce = getNonce();
    const mermaid = this._mode === "view" && mermaidExtensionInstalled();
    const csp = mermaid
      ? `default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}' https://cdn.jsdelivr.net; worker-src blob:;`
      : `default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    const mermaidScript = mermaid
      ? `<script src="https://cdn.jsdelivr.net/npm/mermaid@10.9.3/dist/mermaid.min.js"></script>`
      : "";
    const body = this._mode === "view" ? viewBody() : editBody();
    const script = this._mode === "view" ? viewScript(mermaid) : editScript();
    this._panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AI Context</title>
  <style>
    body { margin: 0; font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    .wrap { max-width: 860px; margin: 20px auto; padding: 0 20px 48px; }
    h1 { font-size: 22px; font-weight: 600; margin: 0 0 16px; }
    .md h1, .md h2, .md h3 { margin: 1.1em 0 0.4em; }
    .md p { line-height: 1.5; }
    .md pre { overflow: auto; padding: 10px 12px; background: var(--vscode-textCodeBlock-background, rgba(127,127,127,0.15)); }
    .md code { font-family: var(--vscode-editor-font-family, monospace); }
    .md ul, .md ol { padding-left: 1.4em; }
    .md blockquote { margin: 0.6em 0; padding-left: 12px; border-left: 3px solid var(--vscode-textBlockQuote-border, #888); }
    .md table { border-collapse: collapse; width: 100%; margin: 0.8em 0; }
    .md th, .md td { border: 1px solid var(--vscode-panel-border, #444); padding: 6px 8px; vertical-align: top; text-align: left; }
    .md th { background: var(--vscode-editor-inactiveSelectionBackground, rgba(127,127,127,0.2)); font-weight: 600; }
    .md td.align-center, .md th.align-center { text-align: center; }
    .md td.align-right, .md th.align-right { text-align: right; }
    .md .table-wrap { overflow-x: auto; }
    .note { color: var(--vscode-descriptionForeground); font-size: 12px; margin-top: 16px; }
    .sub { color: var(--vscode-descriptionForeground); margin-bottom: 16px; }
    label { display: block; font-weight: 600; margin: 14px 0 6px; }
    input, textarea { width: 100%; box-sizing: border-box; padding: 6px 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
    textarea { min-height: 280px; resize: vertical; }
    .row { display: flex; gap: 8px; margin-top: 16px; }
    button { padding: 6px 14px; cursor: pointer; border: none; border-radius: 2px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); font-size: 13px; }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    button:disabled { opacity: 0.5; cursor: default; }
    .status { margin-top: 12px; min-height: 1.2em; }
    .status.err { color: var(--vscode-errorForeground); }
    .mermaid { margin: 12px 0; }
    .metaRow { margin: -8px 0 10px; }
    .metaRow .sub { margin: 0; }
    button[hidden], .toolbar [hidden] { display: none !important; }
    .toolbar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 0 0 18px; padding: 6px 8px; border-radius: 6px;
      background: var(--vscode-editorWidget-background, rgba(127,127,127,0.08));
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border, rgba(127,127,127,0.35))); }
    .toolbar .spacer { flex: 1; }
    .toolbar .sep { width: 1px; align-self: stretch; margin: 2px 2px; background: var(--vscode-panel-border, rgba(127,127,127,0.35)); }
    button.icon { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 28px; padding: 0; border-radius: 4px;
      background: var(--vscode-button-secondaryBackground, rgba(127,127,127,0.18)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      border: 1px solid var(--vscode-button-border, rgba(127,127,127,0.35)); }
    button.icon:hover, button.lbl.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(127,127,127,0.3)); }
    button.icon:focus-visible, button.lbl:focus-visible, .chip:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    button.icon svg, button.lbl svg, .chip svg { width: 16px; height: 16px; flex: none; }
    button.lbl { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: 4px; font-weight: 600;
      border: 1px solid var(--vscode-button-border, transparent); }
    button.lbl:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
    button.lbl.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border-color: var(--vscode-button-border, rgba(127,127,127,0.35)); }
    .chip { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 9px; border-radius: 13px; cursor: pointer; font-size: 12px;
      border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.35)); color: var(--vscode-foreground);
      background: var(--vscode-badge-background, rgba(127,127,127,0.2)); background: color-mix(in srgb, var(--vscode-badge-background, #616161) 35%, transparent); }
    .chip:hover { border-color: var(--vscode-focusBorder); }
    .chip .k { color: var(--vscode-descriptionForeground); }
    .chip b { font-weight: 600; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dlg-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.35); display: flex; align-items: flex-start; justify-content: center; padding-top: 12vh; z-index: 10; }
    .dlg-backdrop[hidden] { display: none; }
    .dlg { width: min(520px, calc(100vw - 32px)); box-sizing: border-box; padding: 16px 18px; border-radius: 6px;
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); color: var(--vscode-editorWidget-foreground, var(--vscode-foreground));
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border, #444)); box-shadow: 0 6px 24px var(--vscode-widget-shadow, rgba(0,0,0,0.4)); }
    .dlg h2 { font-size: 15px; margin: 0 0 6px; }
    .dlg .sum { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .dlg .sum a { color: var(--vscode-textLink-foreground); cursor: pointer; margin-left: 6px; white-space: nowrap; }
    .dlg .dnote { font-size: 12px; margin-top: 6px; color: var(--vscode-editorWarning-foreground, #c90); }
    .dlg .dnote:empty, .dlg .hint:empty { display: none; }
    .dlg label { margin: 14px 0 4px; }
    .dlg .browse { display: flex; gap: 6px; }
    .dlg .browse input { flex: 1; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
    .dlg .browse button { display: inline-flex; gap: 4px; align-items: center; white-space: nowrap; }
    .dlg .hint { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 6px; }
    .dlg .row { align-items: center; }
    .dlg .dstatus { font-size: 12px; margin-left: 4px; }
    .dlg .dstatus.err { color: var(--vscode-errorForeground); }
    ${MARKDOWN_TASKS_CSS}
    .live { color: var(--vscode-descriptionForeground); }
    .live.on { color: var(--vscode-charts-green, #2ea043); }
    .newer { margin: -6px 0 12px; padding: 6px 10px; border-radius: 4px; font-size: 12px;
      background: var(--vscode-editorInfo-background, rgba(0,120,212,0.12)); border: 1px solid var(--vscode-editorInfo-border, rgba(0,120,212,0.35)); }
    .newer[hidden] { display: none; }
    .newer a { color: var(--vscode-textLink-foreground); margin-left: 4px; }
    button.icon.spinning svg { animation: anm-spin 0.9s linear infinite; }
    @keyframes anm-spin { to { transform: rotate(360deg); } }
  </style>
  ${mermaidScript}
</head>
<body>
  <div class="wrap">
    ${body}
  </div>
  <script nonce="${nonce}">
    ${script}
  </script>
</body>
</html>`;
  }

  public dispose(): void {
    AiContextPanel.current = undefined;
    if (this._timer) clearTimeout(this._timer);
    this._timer = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const d = this._disposables.pop();
      if (d) d.dispose();
    }
  }
}

function viewBody(): string {
  return `<h1 id="title"></h1>
    <div class="metaRow">
      <span id="meta" class="sub"></span><span id="live" class="live" aria-live="polite"></span>
    </div>
    <div id="newerBar" class="newer" hidden><span id="newerText"></span><a id="showLatest" href="#">Show it</a></div>
    <div class="toolbar" role="toolbar" aria-label="AI Context actions">
      ${iconButton("editBtn", "edit", "Edit", true)}
      ${iconButton("historyBtn", "history", "Compare versions…", true)}
      ${iconButton("compareBtn", "compare", "Compare rendered with the previous version", true)}
      ${iconButton("restoreBtn", "restore", "Restore this version (saves its text as the new latest version)", true)}
      ${iconButton("findBtn", "search", "Find in this AI Context (Cmd+F / Ctrl+F)", false)}
      ${iconButton("refreshBtn", "refresh", "Refresh: re-read this AI Context (plan progress)", false)}
      <span class="spacer"></span>
      <span class="chip" id="modelChip" role="button" tabindex="0" hidden title="Default AI model for Build and Chat. Click to change (Anamnesis Settings → Build).">${ICONS.sparkle}<span class="k">Model</span><b id="modelName"></b></span>
      <span class="chip" id="effortChip" role="button" tabindex="0" hidden title="Default effort for Build and Chat. Click to change (Anamnesis Settings → Build).">${ICONS.settings}<span class="k">Effort</span><b id="effortName"></b></span>
      <span class="sep"></span>
      <button id="buildBtn" class="lbl" title="Build: asks for the Project Workspace, then opens a new chat with the build prompt typed in">${ICONS.build}Build</button>
      <button id="chatBtn" class="lbl secondary" title="Chat: opens a new chat with this AI Context loaded through Anamnesis MCP">${ICONS.chat}Chat</button>
    </div>
    <div id="md" class="md"></div>
    <div id="note" class="note"></div>
    <div id="buildDlg" class="dlg-backdrop" hidden>
      <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
        <h2 id="dlgTitle">Build</h2>
        <div class="sum"><span id="dlgSummary">Loading…</span><a id="dlgDefaults" title="Anamnesis Settings → Build">Change defaults</a></div>
        <div id="dlgNote" class="dnote"></div>
        <label for="dlgFolder">Project Workspace</label>
        <div class="browse">
          <input id="dlgFolder" type="text" spellcheck="false" placeholder="Folder to build in (empty: the current workspace)" />
          <button id="dlgBrowse" class="secondary" title="Choose a folder">${ICONS.folder}Browse…</button>
        </div>
        <div id="dlgOlder" class="hint"></div>
        <div id="dlgTodos" class="hint"></div>
        <div class="row">
          <button id="dlgStart">START</button>
          <button id="dlgCancel" class="secondary">Cancel</button>
          <span id="dlgStatus" class="dstatus"></span>
        </div>
      </div>
    </div>`;
}

function iconButton(id: string, icon: keyof typeof ICONS, label: string, hidden: boolean, cls = ""): string {
  const title = escapeHtml(label);
  return `<button id="${id}" class="icon ${cls}" title="${title}" aria-label="${title}"${hidden ? " hidden" : ""}>${ICONS[icon]}</button>`;
}

function editBody(): string {
  return `<h1>AI Context</h1>
    <div class="sub">Save project context for the Anamnesis agent. The project name is the key used later to fetch this text.</div>
    <label for="projectName">Project name</label>
    <input id="projectName" type="text" placeholder="st-ck-client" />
    <label for="aiContext">AI Context</label>
    <textarea id="aiContext" placeholder="Architecture notes, conventions, and constraints the agent should follow for this project."></textarea>
    <label for="changeSummary">Change summary <span class="sub">(optional, shown in the version history)</span></label>
    <input id="changeSummary" type="text" placeholder="What changed in this version" />
    <div id="editMeta" class="note"></div>
    <div class="row">
      <button id="saveBtn">Save</button>
      <button id="cancelBtn" class="secondary">Cancel</button>
    </div>
    <div id="status" class="status"></div>`;
}

function viewScript(mermaid: boolean): string {
  const runMermaid = mermaid
    ? `if (msg.mermaid && window.mermaid) {
            const dark = document.body.classList.contains("vscode-dark") || document.body.classList.contains("vscode-high-contrast");
            window.mermaid.initialize({ startOnLoad: false, securityLevel: "loose", theme: dark ? "dark" : "default" });
            ${MERMAID_RENDER_JS}
          }`
    : "";
  return `(function () {
      const vscode = acquireVsCodeApi();
      ${MARKDOWN_TASKS_JS}
      const title = document.getElementById("title");
      const md = document.getElementById("md");
      const note = document.getElementById("note");
      const meta = document.getElementById("meta");
      let version = 0;
      const cmd = (command) => vscode.postMessage({ type: "command", command: command, version: version });
      document.getElementById("editBtn").addEventListener("click", () => cmd("edit"));
      document.getElementById("buildBtn").addEventListener("click", () => cmd("build"));
      document.getElementById("historyBtn").addEventListener("click", () => cmd("history"));
      document.getElementById("compareBtn").addEventListener("click", () => cmd("compare"));
      document.getElementById("restoreBtn").addEventListener("click", () => cmd("restore"));
      document.getElementById("findBtn").addEventListener("click", () => { showAllTasks(); cmd("find"); });
      const refreshBtn = document.getElementById("refreshBtn");
      refreshBtn.addEventListener("click", () => {
        refreshBtn.classList.add("spinning");
        refreshBtn.disabled = true;
        cmd("refresh");
      });
      let liveOn = false, liveSeconds = 0, checkedAt = 0, liveNote = "";
      function paintLive() {
        const el = $("live");
        let text = liveNote;
        if (!text && liveOn) {
          const ago = checkedAt ? Math.round((Date.now() - checkedAt) / 1000) : -1;
          text = "Live" + (ago < 0 ? "" : ago < 5 ? " · checked just now" : " · checked " + ago + " s ago");
        }
        el.textContent = text ? " · " + text : "";
        el.className = "live" + (liveOn && !liveNote ? " on" : "");
        el.title = liveOn ? "Plan progress refreshes every " + liveSeconds + " s while this preview is visible and the plan is in progress (setting anamnesis.aiContext.autoRefreshSeconds)." : "";
      }
      setInterval(paintLive, 5000);
      function drawMermaid(msg) {
        ${runMermaid}
      }
      /** Status-only change: patch task rows, section chips and the plan card (diagrams stay as they are). */
      function patchTasks(tmp) {
        const oldRows = md.querySelectorAll("li.task"), newRows = tmp.querySelectorAll("li.task");
        const oldSec = md.querySelectorAll(".sec"), newSec = tmp.querySelectorAll(".sec");
        const oldCard = md.querySelector(".plan-card"), newCard = tmp.querySelector(".plan-card");
        if (oldRows.length !== newRows.length || oldSec.length !== newSec.length || !oldCard !== !newCard) return false;
        oldRows.forEach((o, i) => {
          const n = newRows[i];
          if (o.className === n.className && o.innerHTML === n.innerHTML) return;
          const changedStatus = o.className.replace(" next", "") !== n.className.replace(" next", "");
          o.className = n.className;
          o.innerHTML = n.innerHTML;
          if (changedStatus) {
            o.classList.add("flash");
            setTimeout(() => o.classList.remove("flash"), 1700);
          }
        });
        oldSec.forEach((o, i) => {
          for (const sel of [".sec-chip", ".sec-bar"]) {
            const a = o.querySelector(sel), b = newSec[i].querySelector(sel);
            if (a && b) a.outerHTML = b.outerHTML;
          }
        });
        if (oldCard && newCard) {
          for (const sel of [".plan-count", ".plan-bar"]) {
            const a = oldCard.querySelector(sel), b = newCard.querySelector(sel);
            if (a && b) a.outerHTML = b.outerHTML;
          }
        }
        return true;
      }
      const titleOf = (h) => { const s = h.querySelector(":scope > span:not(.sec-chip):not(.sec-bar)"); return s ? s.textContent : h.textContent; };
      function applyUpdate(msg) {
        if (msg.meta) meta.textContent = msg.meta;
        const filter = md.getAttribute("data-filter") || "all";
        const tmp = document.createElement("div");
        tmp.innerHTML = msg.html || "";
        if (!(msg.patch && patchTasks(tmp))) {
          // Full re-render, keeping the reader's place: scroll, filter, collapsed sections.
          const scroller = document.scrollingElement || document.documentElement;
          const top = scroller.scrollTop;
          const collapsed = Array.from(md.querySelectorAll(".sec.collapsed")).map(titleOf);
          md.innerHTML = msg.html || "";
          md.querySelectorAll(".sec").forEach((h) => {
            if (collapsed.includes(titleOf(h))) {
              const t = h.querySelector(".sec-toggle");
              if (t) t.click();
            }
          });
          drawMermaid(msg);
          scroller.scrollTop = top;
        }
        md.setAttribute("data-filter", filter);
        md.querySelectorAll(".tf").forEach((b) => b.classList.toggle("on", b.getAttribute("data-filter") === filter));
      }
      const $ = (id) => document.getElementById(id);
      $("showLatest").addEventListener("click", (e) => { e.preventDefault(); cmd("showLatest"); });
      $("chatBtn").addEventListener("click", () => { $("chatBtn").disabled = true; cmd("chat"); });
      for (const id of ["modelChip", "effortChip"]) {
        $(id).addEventListener("click", () => cmd("buildDefaults"));
        $(id).addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); cmd("buildDefaults"); } });
      }
      const dlg = $("buildDlg");
      let canStart = false, starting = false;
      function setStatus(text, err) { $("dlgStatus").textContent = text || ""; $("dlgStatus").className = "dstatus" + (err ? " err" : ""); }
      function closeDlg() { dlg.hidden = true; starting = false; $("buildBtn").focus(); }
      function start() {
        if (!canStart || starting) return;
        starting = true; $("dlgStart").disabled = true;
        vscode.postMessage({ type: "command", command: "buildStart", version: version, folder: $("dlgFolder").value });
      }
      $("dlgCancel").addEventListener("click", closeDlg);
      $("dlgStart").addEventListener("click", start);
      $("dlgBrowse").addEventListener("click", () => cmd2("buildBrowse", { folder: $("dlgFolder").value }));
      $("dlgDefaults").addEventListener("click", () => cmd2("buildDefaults"));
      $("dlgFolder").addEventListener("keydown", (e) => { if (e.key === "Enter") start(); });
      dlg.addEventListener("click", (e) => { if (e.target === dlg && !starting) closeDlg(); });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !dlg.hidden && !starting) closeDlg(); });
      function cmd2(command, extra) { vscode.postMessage(Object.assign({ type: "command", command: command, version: version }, extra || {})); }
      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === "buildOpen") {
          $("dlgTitle").textContent = msg.title;
          $("dlgSummary").textContent = "Loading…";
          $("dlgNote").textContent = ""; $("dlgTodos").textContent = ""; $("dlgOlder").textContent = "";
          setStatus(""); canStart = false; starting = false; $("dlgStart").disabled = true;
          dlg.hidden = false;
          return;
        }
        if (msg.type === "buildPlan") {
          $("dlgSummary").textContent = msg.summary || "";
          $("dlgNote").textContent = msg.note || "";
          $("dlgFolder").value = msg.folder || "";
          $("dlgTodos").textContent = msg.todos || "";
          $("dlgOlder").textContent = msg.older || "";
          canStart = !!msg.canStart; $("dlgStart").disabled = !canStart;
          $("dlgFolder").focus(); $("dlgFolder").select();
          return;
        }
        if (msg.type === "buildFolder") { $("dlgFolder").value = msg.folder; return; }
        if (msg.type === "chatDone") { $("chatBtn").disabled = false; return; }
        if (msg.type === "defaults") {
          $("modelName").textContent = msg.model || "";
          $("effortName").textContent = msg.effort || "";
          $("modelChip").hidden = !msg.model;
          $("effortChip").hidden = !msg.effort;
          const via = msg.harness ? " Used by " + msg.harness + "." : "";
          $("modelChip").title = "Default AI model for Build and Chat." + via + (msg.note ? " " + msg.note : "") + " Click to change (Anamnesis Settings → Build).";
          $("effortChip").title = "Default effort for Build and Chat." + via + " Click to change (Anamnesis Settings → Build).";
          $("buildBtn").title = "Build" + (msg.harness ? " with " + msg.harness : "") + ": asks for the Project Workspace, then opens a new chat with the build prompt typed in";
          $("chatBtn").title = "Chat" + (msg.harness ? " with " + msg.harness : "") + ": opens a new chat with this AI Context loaded through Anamnesis MCP";
          return;
        }
        if (msg.type === "buildStatus") {
          if (msg.done) { closeDlg(); setStatus(""); $("dlgStart").disabled = false; return; }
          if (msg.running) { setStatus(msg.detail); return; }
          starting = false; $("dlgStart").disabled = !canStart;
          setStatus(msg.detail, !!msg.error);
          if (dlg.hidden) dlg.hidden = false;
          return;
        }
        if (msg.type === "liveState") {
          liveOn = !!msg.on;
          liveSeconds = msg.seconds || 0;
          paintLive();
          return;
        }
        if (msg.type === "live") {
          refreshBtn.classList.remove("spinning");
          refreshBtn.disabled = false;
          if (msg.error) {
            liveNote = "Could not refresh: " + msg.error;
          } else {
            checkedAt = msg.checkedAt || Date.now();
            liveNote = msg.manual && !liveOn ? (msg.changed ? "Refreshed just now" : "No changes") : "";
          }
          if (msg.newer) {
            $("newerText").textContent = "v" + msg.newer + " is available. ";
            $("newerBar").hidden = false;
          }
          paintLive();
          return;
        }
        if (msg.type === "update") {
          applyUpdate(msg);
          return;
        }
        if (msg.type !== "view") return;
        $("newerBar").hidden = true;
        version = msg.version || 0;
        title.textContent = msg.projectName || "";
        meta.textContent = msg.meta || "";
        document.getElementById("editBtn").hidden = !msg.isLatest;
        document.getElementById("historyBtn").hidden = !msg.versioned;
        document.getElementById("compareBtn").hidden = !msg.versioned || (msg.isLatest && version <= 1);
        document.getElementById("restoreBtn").hidden = !msg.versioned || msg.isLatest;
        md.innerHTML = msg.html || "";
        note.textContent = msg.mermaidSkipped
          ? "Mermaid diagrams are shown as code. Install a Mermaid markdown extension to render them."
          : "";
        drawMermaid(msg);
      });
    })();`;
}

function editScript(): string {
  return `(function () {
      const vscode = acquireVsCodeApi();
      const projectName = document.getElementById("projectName");
      const aiContext = document.getElementById("aiContext");
      const saveBtn = document.getElementById("saveBtn");
      const cancelBtn = document.getElementById("cancelBtn");
      const status = document.getElementById("status");
      const changeSummary = document.getElementById("changeSummary");
      const editMeta = document.getElementById("editMeta");
      function setRunning(on) {
        saveBtn.disabled = on;
        cancelBtn.disabled = on;
      }
      saveBtn.addEventListener("click", function () {
        setRunning(true);
        status.className = "status";
        status.textContent = "Saving...";
        vscode.postMessage({
          type: "save",
          projectName: projectName.value,
          context: aiContext.value,
          changeSummary: changeSummary.value,
        });
      });
      cancelBtn.addEventListener("click", function () {
        vscode.postMessage({ type: "cancel" });
      });
      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === "record") {
          projectName.value = msg.projectName || "";
          aiContext.value = msg.context || "";
          editMeta.textContent = msg.meta || "";
          setRunning(false);
          status.textContent = "";
        } else if (msg.type === "status") {
          if (msg.running) return;
          setRunning(false);
          status.className = msg.detail ? "status err" : "status";
          status.textContent = msg.detail === undefined ? "Could not save." : msg.detail;
        }
      });
    })();`;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

/** Header line: version, tokens, TODO progress, saved / updated. */
function viewMeta(shown: number, latest: number, tokens: number | undefined, context: string, info: string): string {
  return [
    shown ? `v${shown}${shown === latest ? " (latest)" : ` · latest is v${latest}`}` : "",
    tokenLabel(tokens),
    todoLabel(context),
    info,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "TODO 5/12 completed" for an AI Context with a TODO list (build progress), else "". */
function todoLabel(text: string): string {
  const s = summarizeTodos(parseTodos(text));
  if (!s.total) return "";
  return `TODO ${s.completed}/${s.total} completed${s.inProgress ? ` (${s.inProgress} in progress)` : ""}`;
}

/**
 * Webview JS that renders every `.mermaid` block one at a time with its own id. `mermaid.run` on several
 * diagrams that share node names (e.g. two versions side by side) draws them into the first one.
 * Each diagram is parsed first: an invalid one is replaced in place by an error box (Mermaid's message and
 * the source) instead of Mermaid's "Syntax error in text" graphic, which `render` appends to <body>.
 */
export const MERMAID_RENDER_JS = `(async () => {
        let n = 0;
        for (const el of document.querySelectorAll(".mermaid")) {
          if (el.getAttribute("data-processed")) continue;
          el.setAttribute("data-processed", "true");
          const src = el.textContent || "";
          const id = "anm" + Date.now().toString(36) + "x" + n++;
          try {
            await window.mermaid.parse(src);
            const r = await window.mermaid.render(id, src);
            el.innerHTML = r.svg;
          } catch (e) {
            for (const x of [id, "d" + id, "i" + id]) { const left = document.getElementById(x); if (left) left.remove(); }
            const box = document.createElement("div");
            box.className = "mermaid-error";
            const title = document.createElement("div");
            title.className = "mermaid-error-title";
            title.textContent = "This Mermaid diagram could not be drawn";
            const msg = document.createElement("pre");
            msg.textContent = String((e && e.message) || e).split("\\n").slice(0, 4).join("\\n");
            const code = document.createElement("pre");
            code.className = "mermaid-src";
            code.textContent = src;
            box.append(title, msg, code);
            el.replaceWith(box);
          }
        }
        document.querySelectorAll('body > div[id^="danm"]').forEach((d) => d.remove());
      })();`;

export function mermaidExtensionInstalled(): boolean {
  return MERMAID_EXTENSION_IDS.some((id) => !!vscode.extensions.getExtension(id));
}

export function renderMarkdown(source: string): { html: string; hasMermaid: boolean } {
  const mermaidBlocks: string[] = [];
  const codeBlocks: string[] = [];
  const normalized = source.replace(/\r\n/g, "\n");
  // TODO lists: same parser as get_build_progress, so the "Next" item is the one a build continues from.
  const todos = parseTodos(normalized);
  const summary = summarizeTodos(todos);
  const nextId = summary.next ? (summary.next.kind === "frontmatter" ? `fm:${summary.next.id}` : summary.next.id) : undefined;
  const fm = splitFrontMatter(normalized);
  const card = planCardHtml(fm, todos.filter((t) => t.kind === "frontmatter"), summary, nextId, inlineMarkdown);
  let text = fm.body;
  text = text.replace(/```mermaid[ \t]*\n([\s\S]*?)```/g, (_m, body: string) => {
    mermaidBlocks.push(String(body).replace(/\n$/, ""));
    return `\n\n@@MERMAID${mermaidBlocks.length - 1}@@\n\n`;
  });
  text = text.replace(/(```|~~~)([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)\1/g, (_m, _fence: string, lang: string, body: string) => {
    const label = lang ? ` class="language-${escapeHtml(lang)}"` : "";
    codeBlocks.push(`<pre><code${label}>${escapeHtml(String(body).replace(/\n$/, ""))}</code></pre>`);
    return `\n\n@@CODE${codeBlocks.length - 1}@@\n\n`;
  });
  const lines = escapeHtml(text).split("\n");
  const out: string[] = card ? [card] : [];
  let i = 0;
  // Headings: per-section TODO counts (a section runs to the next heading of the same or a higher level).
  const sections: { level: number; total: number; completed: number; inProgress: number }[] = [];
  const open: number[] = [];
  let checkbox = 0;
  const flushParagraph = (buf: string[]) => {
    if (!buf.length) return;
    out.push(`<p>${inlineMarkdown(buf.join(" "))}</p>`);
    buf.length = 0;
  };
  const paragraph: string[] = [];
  while (i < lines.length) {
    const line = lines[i];
    const mermaid = /^@@MERMAID(\d+)@@$/.exec(line.trim());
    const code = /^@@CODE(\d+)@@$/.exec(line.trim());
    if (mermaid) {
      flushParagraph(paragraph);
      const raw = mermaidBlocks[Number(mermaid[1])] || "";
      out.push(`<div class="mermaid">${escapeHtml(raw)}</div>`);
      i += 1;
      continue;
    }
    if (code) {
      flushParagraph(paragraph);
      out.push(codeBlocks[Number(code[1])] || "");
      i += 1;
      continue;
    }
    if (!line.trim()) {
      flushParagraph(paragraph);
      i += 1;
      continue;
    }
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    if (heading) {
      flushParagraph(paragraph);
      const level = heading[1].length + 1;
      while (open.length && sections[open[open.length - 1]].level >= level) open.pop();
      const k = sections.push({ level, total: 0, completed: 0, inProgress: 0 }) - 1;
      open.push(k);
      out.push(`<h${level} class="sec@@SECC${k}@@" data-level="${level}">@@SECA${k}@@<span>${inlineMarkdown(heading[2])}</span>@@SECB${k}@@</h${level}>`);
      i += 1;
      continue;
    }
    if (TASK_LINE_RE.test(line)) {
      flushParagraph(paragraph);
      const items: string[] = [];
      while (i < lines.length && TASK_LINE_RE.test(lines[i])) {
        const m = TASK_LINE_RE.exec(lines[i])!;
        const status = statusOfBox(m[2]);
        checkbox += 1;
        for (const k of open) {
          sections[k].total += 1;
          if (status === "completed") sections[k].completed += 1;
          if (status === "in_progress") sections[k].inProgress += 1;
        }
        items.push(
          taskItemHtml(status, inlineMarkdown(m[3]), { next: nextId === `todo-${checkbox}`, indent: Math.floor(m[1].replace(/\t/g, "  ").length / 2) })
        );
        i += 1;
      }
      out.push(`<ul class="tasks">${items.join("")}</ul>`);
      continue;
    }
    if (/^---+$/.test(line.trim()) || /^\*\*\*+$/.test(line.trim())) {
      flushParagraph(paragraph);
      out.push("<hr>");
      i += 1;
      continue;
    }
    if (line.startsWith("&gt; ")) {
      flushParagraph(paragraph);
      const quote: string[] = [];
      while (i < lines.length && lines[i].startsWith("&gt; ")) {
        quote.push(lines[i].slice(5));
        i += 1;
      }
      out.push(`<blockquote><p>${inlineMarkdown(quote.join(" "))}</p></blockquote>`);
      continue;
    }
    if (/^[-*] /.test(line) || /^\d+\. /.test(line)) {
      flushParagraph(paragraph);
      const ordered = /^\d+\. /.test(line);
      const items: string[] = [];
      const pattern = ordered ? /^\d+\. (.*)$/ : /^[-*] (.*)$/;
      while (i < lines.length && pattern.test(lines[i]) && !TASK_LINE_RE.test(lines[i])) {
        const match = pattern.exec(lines[i]);
        items.push(`<li>${inlineMarkdown(match ? match[1] : "")}</li>`);
        i += 1;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }
    if (isMarkdownTableStart(lines, i)) {
      flushParagraph(paragraph);
      const headers = splitTableRow(line);
      const align = splitTableRow(lines[i + 1]).map(tableAlign);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i]) && !isTableSeparator(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      out.push(renderTable(headers, align, rows));
      continue;
    }
    paragraph.push(line);
    i += 1;
  }
  flushParagraph(paragraph);
  const html = out
    .join("\n")
    .replace(/@@SEC([ABC])(\d+)@@/g, (_m, part: string, n: string) => {
      const s = sections[Number(n)];
      if (!s || !s.total) return "";
      if (part === "C") return " has-tasks";
      return part === "A" ? SECTION_TOGGLE_HTML : sectionChipHtml(s);
    });
  return { html, hasMermaid: mermaidBlocks.length > 0 };
}

function isMarkdownTableStart(lines: string[], index: number): boolean {
  const header = lines[index] || "";
  const separator = lines[index + 1] || "";
  if (!isTableRow(header) || !isTableSeparator(separator)) {
    return false;
  }
  const headerCount = splitTableRow(header).length;
  return headerCount > 0 && splitTableRow(separator).length === headerCount;
}

function isTableRow(line: string): boolean {
  return line.includes("|") && line.trim().length > 0;
}

function isTableSeparator(line: string): boolean {
  if (!line.includes("|") && !/^:?-{3,}:?$/.test(line.trim())) {
    return false;
  }
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/\\\|/g, "@@PIPE@@");
  let cells = trimmed.split("|").map((cell) => cell.replace(/@@PIPE@@/g, "|").trim());
  if (trimmed.startsWith("|")) {
    cells = cells.slice(1);
  }
  if (trimmed.endsWith("|")) {
    cells = cells.slice(0, -1);
  }
  return cells;
}

function tableAlign(cell: string): "left" | "center" | "right" {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

function renderTable(headers: string[], align: Array<"left" | "center" | "right">, rows: string[][]): string {
  const width = Math.max(headers.length, ...rows.map((row) => row.length), 1);
  const head = Array.from({ length: width }, (_, col) => {
    const cls = align[col] && align[col] !== "left" ? ` class="align-${align[col]}"` : "";
    return `<th${cls}>${inlineMarkdown(headers[col] || "")}</th>`;
  }).join("");
  const body = rows
    .map((row) => {
      const cells = Array.from({ length: width }, (_, col) => {
        const cls = align[col] && align[col] !== "left" ? ` class="align-${align[col]}"` : "";
        return `<td${cls}>${inlineMarkdown(row[col] || "")}</td>`;
      }).join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function inlineMarkdown(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
