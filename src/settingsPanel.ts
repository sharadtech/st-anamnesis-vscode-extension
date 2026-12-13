import * as vscode from "vscode";
import { testConnection } from "./api";
import {
  AI_TOOLS_DISABLED_KEY,
  claudeCodeTarget,
  detectIde,
  registerAiTools,
} from "./aiTools";
import { harnessContext, loadHarnessOptions, readBuildDefaults, writeBuildDefaults } from "./build/buildService";
import { autoHarnessOrder, defaultBuildPrompt, effectiveBuildPrompt, resolveSettings } from "./build/defaults";
import type { HarnessId, HarnessSettings } from "./build/types";

/**
 * A graphical editor for the Anamnesis configuration (API Base URL, Client Id,
 * Secret Key, default tag). Opened from the gear icon in the Projects view title.
 *
 * Saves are written to the VS Code `anamnesis.*` configuration scope
 * (Global by default; Workspace if the user picks "Save to Workspace").
 */
export class SettingsPanel {
  public static current: SettingsPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _context: vscode.ExtensionContext;
  /** Section to scroll to once the form is filled ("build" from the BUILD popup's Change defaults). */
  private _section: "build" | undefined;
  private _buildSeq = 0;

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    context: vscode.ExtensionContext,
    section?: "build"
  ) {
    this._panel = panel;
    this._context = context;
    this._section = section;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.onDidReceiveMessage(
      (msg) => this._onMessage(msg),
      null,
      this._disposables
    );
    this._renderHtml(extensionUri);
    this._pushCurrentValues();
  }

  public static createOrShow(
    extensionUri: vscode.Uri,
    context: vscode.ExtensionContext,
    section?: "build"
  ): SettingsPanel {
    const column = vscode.window.activeTextEditor
      ? vscode.ViewColumn.Two
      : vscode.ViewColumn.One;
    if (SettingsPanel.current) {
      SettingsPanel.current._panel.reveal(column);
      SettingsPanel.current._section = section;
      SettingsPanel.current._pushCurrentValues();
      return SettingsPanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      "anamnesisSettings",
      "Anamnesis Settings",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      }
    );
    SettingsPanel.current = new SettingsPanel(panel, extensionUri, context, section);
    return SettingsPanel.current;
  }

  /** Send the current config values so the form is populated on open. */
  private _pushCurrentValues(): void {
    const cfg = vscode.workspace.getConfiguration("anamnesis");
    const ide = detectIde();
    this._panel.webview.postMessage({
      type: "values",
      serverUrl: cfg.get<string>("serverUrl") ?? "",
      clientId: cfg.get<string>("clientId") ?? "",
      secretKey: cfg.get<string>("secretKey") ?? "",
      defaultTag: cfg.get<string>("defaultTag") ?? "",
      targets: this._availableTargets(),
      ideLabel: ide.label,
      ideKind: ide.kind,
      mcpPath: ide.mcpPath,
      skillPath: ide.skillPath,
      claudeMcpPath: claudeCodeTarget().configPath,
      claudeSkillPath: claudeCodeTarget().skillPath,
    });
    void this._pushBuildDefaults();
  }

  /** Build section: harnesses available in this IDE with their live model lists, and the saved defaults. */
  private async _pushBuildDefaults(): Promise<void> {
    const seq = ++this._buildSeq;
    try {
      const ctx = await harnessContext(this._context);
      const options = await loadHarnessOptions(ctx);
      if (seq !== this._buildSeq) return;
      const d = readBuildDefaults();
      const order = autoHarnessOrder(ctx.ide);
      options.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      this._panel.webview.postMessage({
        type: "build",
        ide: ctx.ide,
        ideLabel: detectIde().label,
        harnesses: options,
        values: Object.fromEntries(options.map((o) => [o.id, resolveSettings(o.fields, d.perHarness[o.id])])),
        defaultHarness: d.defaultHarness,
        autoHarness: order.find((h) => options.some((o) => o.id === h && o.available)) ?? "",
        defaultPrompt: effectiveBuildPrompt(d.defaultPrompt, ctx.ide),
        ideDefaultPrompt: defaultBuildPrompt(ctx.ide),
        section: this._section,
      });
      this._section = undefined;
    } catch (err) {
      this._panel.webview.postMessage({ type: "build", error: err instanceof Error ? err.message : String(err) });
    }
  }

  private _availableTargets(): vscode.ConfigurationTarget[] {
    const targets: vscode.ConfigurationTarget[] = [];
    // Always allow Global; allow Workspace only inside a workspace.
    targets.push(vscode.ConfigurationTarget.Global);
    if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
      targets.push(vscode.ConfigurationTarget.Workspace);
    }
    return targets;
  }

  private async _onMessage(msg: any): Promise<void> {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "test") {
      this._panel.webview.postMessage({ type: "testResult", running: true });
      const res = await testConnection(msg.serverUrl, msg.clientId, msg.secretKey);
      this._panel.webview.postMessage({
        type: "testResult",
        running: false,
        ok: res.ok,
        detail: res.detail,
        status: res.status,
      });
      return;
    }

    if (msg.type === "save") {
      const saved = await this._saveSettings(msg);
      this._pushCurrentValues();
      this._panel.webview.postMessage({
        type: "saved",
        ok: saved.ok,
        target: saved.target,
        detail: saved.detail,
      });
      return;
    }

    if (msg.type === "installAiTools") {
      const saved = await this._saveSettings(msg);
      this._pushCurrentValues();
      if (!saved.ok) {
        this._panel.webview.postMessage({
          type: "installResult",
          ok: false,
          detail: saved.detail || "Could not save settings before installing MCP and Skill.",
        });
        return;
      }
      // Client Id / Secret Key are optional: without them the local MCP gateway
      // serves graphs, AI Context and credentials from this machine.
      try {
        await this._context.globalState.update(AI_TOOLS_DISABLED_KEY, false);
        const res = await registerAiTools();
        this._panel.webview.postMessage({
          type: "installResult",
          ok: true,
          ideLabel: res.ideLabel,
          mcpPath: res.mcpPath,
          skillPath: res.skillPath,
          claudeMcpPath: res.claudeCode?.configPath,
          claudeSkillPath: res.claudeCode?.skillPath,
          claudeError: res.claudeCodeError,
          guards: res.guards,
          guardErrors: res.guardErrors,
        });
        const targets = [res.ideLabel, ...(res.claudeCode ? ["Claude Code"] : [])].join(", ");
        const reload = await vscode.window.showInformationMessage(
          `Anamnesis: MCP and skill installed for ${targets}. Reload the window so the IDE picks them up (in Claude Code, run /mcp to reconnect).`,
          "Reload Window"
        );
        if (reload === "Reload Window") {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      } catch (err) {
        this._panel.webview.postMessage({
          type: "installResult",
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async _saveSettings(msg: {
    serverUrl?: string;
    clientId?: string;
    secretKey?: string;
    defaultTag?: string;
    target?: string;
    build?: { defaultHarness?: string; defaultPrompt?: string; perHarness?: Partial<Record<HarnessId, HarnessSettings>> };
  }): Promise<{ ok: boolean; target?: string; detail?: string }> {
    try {
      const cfg = vscode.workspace.getConfiguration("anamnesis");
      const target =
        msg.target === "workspace" && vscode.workspace.workspaceFolders
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;

      await cfg.update("serverUrl", this._normalizeUrl(String(msg.serverUrl ?? "")), target);
      await cfg.update("clientId", this._normalizeStr(String(msg.clientId ?? "")), target);
      await cfg.update("secretKey", this._normalizeStr(String(msg.secretKey ?? "")), target);
      await cfg.update(
        "defaultTag",
        this._normalizeStr(String(msg.defaultTag ?? "")) || "default",
        target
      );
      if (msg.build && typeof msg.build === "object") {
        await writeBuildDefaults(
          {
            defaultHarness: typeof msg.build.defaultHarness === "string" ? msg.build.defaultHarness : undefined,
            defaultPrompt: typeof msg.build.defaultPrompt === "string" ? msg.build.defaultPrompt : undefined,
            perHarness: msg.build.perHarness && typeof msg.build.perHarness === "object" ? msg.build.perHarness : undefined,
          },
          target
        );
      }
      return {
        ok: true,
        target: target === vscode.ConfigurationTarget.Workspace ? "Workspace" : "Global",
      };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private _normalizeUrl(u: string): string {
    return (u || "").trim().replace(/\/+$/, "");
  }
  private _normalizeStr(s: string): string {
    return (s || "").trim();
  }

  private _renderHtml(extensionUri: vscode.Uri): void {
    const webview = this._panel.webview;
    const nonce = getNonce();

    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
    style-src 'unsafe-inline';
    script-src 'nonce-${nonce}';
    connect-src http: https:;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Anamnesis Settings</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100vh; overflow: auto;
      font-family: var(--vscode-font-family, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground, #333);
      background: var(--vscode-editor-background, #fff);
    }
    .wrap { max-width: 640px; margin: 20px auto; padding: 0 20px 60px; }
    h1 { font-size: 18px; margin: 0 0 4px; }
    .sub { color: var(--vscode-descriptionForeground, #666); font-size: 12px; margin-bottom: 18px; }
    .field { margin-bottom: 16px; }
    label { display: block; font-weight: 600; margin-bottom: 4px; }
    .hint { color: var(--vscode-descriptionForeground, #888); font-size: 11px; margin-top: 3px; }
    input[type="text"], input[type="password"] {
      width: 100%; box-sizing: border-box; padding: 6px 8px;
      border: 1px solid var(--vscode-input-border, #ccc);
      background: var(--vscode-input-background, #fff);
      color: var(--vscode-input-foreground, #333);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
    input[type="password"] { letter-spacing: 0.5px; }
    .row { display: flex; gap: 8px; align-items: center; margin-top: 18px; flex-wrap: wrap; }
    button {
      padding: 6px 14px; cursor: pointer; border: none; border-radius: 2px;
      background: var(--vscode-button-background, #0a6f0a);
      color: var(--vscode-button-foreground, #fff); font-size: 13px;
    }
    button:hover { background: var(--vscode-button-hoverBackground, #0a5f0a); }
    button.secondary {
      background: var(--vscode-button-secondaryBackground, #5a5d5a);
      color: var(--vscode-button-secondaryForeground, #fff);
    }
    button:disabled { opacity: 0.5; cursor: default; }
    select {
      padding: 6px 8px;
      border: 1px solid var(--vscode-input-border, #ccc);
      background: var(--vscode-input-background, #fff);
      color: var(--vscode-input-foreground, #333);
      font-size: 12px;
    }
    .status { margin-top: 14px; padding: 8px 10px; border-radius: 3px; font-size: 12px; display: none; }
    .status.ok { display: block; background: rgba(10,111,10,0.12); color: var(--vscode-testing-iconPassed, #0a6f0a); border: 1px solid rgba(10,111,10,0.3); }
    .status.err { display: block; background: rgba(211,47,47,0.12); color: var(--vscode-errorForeground, #d32f2f); border: 1px solid rgba(211,47,47,0.3); }
    .status.info { display: block; background: rgba(0,102,204,0.10); color: var(--vscode-textLink-foreground, #0066cc); border: 1px solid rgba(0,102,204,0.3); }
    .spin { display: inline-block; width: 12px; height: 12px; border-radius: 50%;
      border: 2px solid currentColor; border-top-color: transparent;
      animation: a-spin 0.7s linear infinite; vertical-align: -2px; margin-right: 6px; }
    @keyframes a-spin { to { transform: rotate(360deg); } }
    .target-row { margin-top: 0; }
    .target-row label { display: inline; font-weight: 400; }
    .ide-hint { color: var(--vscode-descriptionForeground, #888); font-size: 11px; margin-top: 10px; }
    h2 { font-size: 15px; margin: 34px 0 4px; padding-top: 18px; border-top: 1px solid var(--vscode-panel-border, #444); }
    select.wide { width: 100%; box-sizing: border-box; }
    textarea { width: 100%; box-sizing: border-box; padding: 6px 8px; min-height: 88px; resize: vertical;
      border: 1px solid var(--vscode-input-border, #ccc); background: var(--vscode-input-background, #fff);
      color: var(--vscode-input-foreground, #333); font-family: var(--vscode-font-family, sans-serif); font-size: 12px; }
    details.harness { border: 1px solid var(--vscode-panel-border, #444); border-radius: 4px; padding: 6px 12px; margin-bottom: 10px; }
    details.harness > summary { cursor: pointer; font-weight: 600; padding: 2px 0; }
    details.harness > summary .tag { font-weight: 400; font-size: 11px; margin-left: 6px; padding: 1px 6px; border-radius: 8px;
      background: var(--vscode-badge-background, #555); color: var(--vscode-badge-foreground, #fff); }
    details.harness .field { margin: 10px 0 0; }
    details.harness label.check { display: flex; gap: 6px; align-items: flex-start; font-weight: 400; }
    details.harness label.check input { margin-top: 2px; }
    details.harness ul.notes { margin: 10px 0 4px; padding-left: 18px; color: var(--vscode-descriptionForeground, #888); font-size: 11px; }
    .unavailable { color: var(--vscode-descriptionForeground, #888); font-size: 12px; margin: 0 0 10px; }
    a.link { color: var(--vscode-textLink-foreground, #0066cc); cursor: pointer; font-weight: 400; font-size: 11px; margin-left: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Anamnesis Configuration</h1>
    <div class="sub">Connection credentials from Anamnesis Settings → View Credentials in the web app. Changes apply immediately and refresh the Projects view.</div>
    <div id="ideHint" class="ide-hint"></div>

    <div class="field">
      <label for="serverUrl">API Base URL</label>
      <input id="serverUrl" type="text" placeholder="https://apigateway.anamnesis.cloud" />
      <div class="hint">Defaults to production. Override for local development, e.g. <code>http://localhost:8080</code> (no trailing slash).</div>
    </div>

    <div class="field">
      <label for="clientId">Client Id</label>
      <input id="clientId" type="text" placeholder="68ad9831c947b9d4008cff3c" />
      <div class="hint">Your company id from Anamnesis Settings → View Credentials → Client Id.</div>
    </div>

    <div class="field">
      <label for="secretKey">Secret Key</label>
      <input id="secretKey" type="password" placeholder="paste secret key from View Credentials" />
      <div class="hint">A named secret key generated in Anamnesis Settings → View Credentials.</div>
    </div>

    <div class="field">
      <label for="defaultTag">Default Tag</label>
      <input id="defaultTag" type="text" placeholder="default" />
      <div class="hint">Graph tag loaded by default when none is selected (e.g. <code>default</code>).</div>
    </div>

    <div id="testStatus" class="status"></div>

    <div class="row">
      <button id="testBtn">Test Connection</button>
      <button id="saveBtn" class="secondary">Save</button>
      <button id="installBtn">Install MCP &amp; Skill</button>
      <div class="target-row">
        <label for="target">Save to:</label>
        <select id="target">
          <option value="global">Global (User settings)</option>
          <option value="workspace">Workspace</option>
        </select>
      </div>
    </div>

    <div id="saveStatus" class="status"></div>
    <div id="installStatus" class="status"></div>

    <h2 id="build">Build</h2>
    <div class="sub">Defaults for the Build button in the AI Context preview. Build then only asks for the Project Workspace folder and opens a new chat with the prompt typed in. These settings are kept per IDE.</div>
    <div id="buildBody"><div class="hint">Looking for Claude Code, Cursor, GitHub Copilot and Codex…</div></div>
    <div class="field" id="promptField" hidden>
      <label for="defaultPrompt">Default Prompt for BUILDING Project <a class="link" id="resetPrompt">Reset to IDE default</a></label>
      <textarea id="defaultPrompt" spellcheck="true"></textarea>
      <div class="hint" id="promptHint">Added to every build prompt, after the fixed part: load the exact AI Context version through Anamnesis MCP, build it in the Project Workspace, and keep its TODO list updated.</div>
    </div>
    <div class="row" id="buildSaveRow" hidden>
      <button id="saveBuildBtn">Save</button>
    </div>
    <div id="buildStatus" class="status"></div>
  </div>
  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const $ = (id) => document.getElementById(id);
      const serverUrl = $("serverUrl");
      const clientId = $("clientId");
      const secretKey = $("secretKey");
      const defaultTag = $("defaultTag");
      const testBtn = $("testBtn");
      const saveBtn = $("saveBtn");
      const installBtn = $("installBtn");
      const target = $("target");
      const testStatus = $("testStatus");
      const saveStatus = $("saveStatus");
      const installStatus = $("installStatus");
      const ideHint = $("ideHint");

      let build = null;
      let buildValues = {};
      const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
      const buildPayload = () =>
        build && !build.error
          ? {
              defaultHarness: $("defaultHarness") ? $("defaultHarness").value : undefined,
              defaultPrompt: $("defaultPrompt").value,
              // Only harnesses available here: settings of the others (e.g. synced from the other IDE) stay as they are.
              perHarness: Object.fromEntries(build.harnesses.filter((h) => h.available).map((h) => [h.id, buildValues[h.id]])),
            }
          : undefined;

      function formPayload(type) {
        return {
          type: type,
          serverUrl: serverUrl.value,
          clientId: clientId.value,
          secretKey: secretKey.value,
          defaultTag: defaultTag.value,
          target: target.value,
          build: buildPayload(),
        };
      }

      function optionHtml(o, cur) {
        return '<option value="' + esc(o.value) + '"' + (o.value === cur ? " selected" : "") + ">" + esc(o.label) + (o.hint ? " · " + esc(o.hint) : "") + "</option>";
      }

      function harnessFields(h) {
        const v = buildValues[h.id];
        let out = "";
        for (const f of h.fields) {
          const id = "b_" + h.id + "_" + f.id;
          const help = f.help ? '<div class="hint">' + esc(f.help) + "</div>" : "";
          if (f.type === "select") {
            out += '<div class="field"><label for="' + id + '">' + esc(f.label) + '</label><select class="wide" id="' + id + '" data-h="' + h.id + '" data-f="' + f.id + '">' +
              f.options.map((o) => optionHtml(o, v[f.id])).join("") + "</select>" + help + "</div>";
          } else if (f.type === "checkbox") {
            out += '<div class="field"><label class="check"><input type="checkbox" data-h="' + h.id + '" data-f="' + f.id + '"' + (v[f.id] ? " checked" : "") + "><span>" + esc(f.label) + help + "</span></label></div>";
          } else if (f.type === "text") {
            out += '<div class="field"><label for="' + id + '">' + esc(f.label) + '</label><input type="text" id="' + id + '" data-h="' + h.id + '" data-f="' + f.id + '" value="' + esc(v[f.id]) + '" placeholder="' + esc(f.placeholder || "") + '">' + help + "</div>";
          } else if (f.type === "params") {
            const ps = f.byModel[v[f.modelField]] || [];
            const cur = v[f.id] && typeof v[f.id] === "object" ? v[f.id] : {};
            const next = {};
            for (const p of ps) {
              const pv = cur[p.id] !== undefined && p.options.some((o) => o.value === cur[p.id]) ? cur[p.id] : p.default;
              next[p.id] = pv;
              out += '<div class="field"><label>' + esc(p.label) + '</label><select class="wide" data-h="' + h.id + '" data-p="' + f.id + '" data-pid="' + esc(p.id) + '" title="' + esc(p.help || "") + '">' +
                p.options.map((o) => optionHtml(o, pv)).join("") + "</select></div>";
            }
            v[f.id] = next; // only the chosen model's parameters are kept
          }
        }
        return out || '<div class="hint">No settings.</div>';
      }

      function drawHarness(id) {
        const h = build.harnesses.find((x) => x.id === id);
        const box = document.querySelector('[data-fields="' + id + '"]');
        if (h && box) box.innerHTML = harnessFields(h);
      }

      function markDefault() {
        const chosen = $("defaultHarness").value === "auto" ? build.autoHarness : $("defaultHarness").value;
        document.querySelectorAll("details.harness").forEach((d) => {
          const tag = d.querySelector(".tag");
          if (tag) tag.hidden = d.getAttribute("data-harness") !== chosen;
        });
      }

      function drawBuild(msg) {
        build = msg;
        const body = $("buildBody");
        if (msg.error) {
          body.innerHTML = '<div class="status err" style="display:block">Could not read the harnesses: ' + esc(msg.error) + "</div>";
          return;
        }
        buildValues = JSON.parse(JSON.stringify(msg.values || {}));
        const avail = msg.harnesses.filter((h) => h.available);
        const missing = msg.harnesses.filter((h) => !h.available);
        const autoLabel = (msg.harnesses.find((h) => h.id === msg.autoHarness) || {}).label;
        let html = '<div class="field"><label for="defaultHarness">Build with</label><select class="wide" id="defaultHarness">' +
          '<option value="auto">Automatic' + (autoLabel ? " (" + esc(autoLabel) + ")" : "") + "</option>" +
          msg.harnesses.map((h) => '<option value="' + h.id + '"' + (h.available ? "" : " disabled") + (h.id === msg.defaultHarness ? " selected" : "") + ">" +
            esc(h.label) + (h.available ? "" : " (not available)") + "</option>").join("") +
          '</select><div class="hint">Automatic picks the first available one for ' + esc(msg.ideLabel || "this IDE") + ": " +
          msg.harnesses.map((h) => esc(h.label)).join(", ") + ".</div></div>";
        html += avail.map((h) =>
          '<details class="harness" data-harness="' + h.id + '"><summary>' + esc(h.label) + ' <span class="tag" hidden>used by Build</span></summary>' +
          '<div class="hint">' + esc(h.summary) + '</div><div data-fields="' + h.id + '"></div>' +
          (h.notes.length ? '<ul class="notes">' + h.notes.map((n) => "<li>" + esc(n) + "</li>").join("") + "</ul>" : "") + "</details>").join("");
        if (missing.length) {
          html += '<div class="unavailable">' + missing.map((h) => "<div>" + esc(h.label) + ": " + esc(h.reason || "not available") + "</div>").join("") + "</div>";
        }
        body.innerHTML = html;
        avail.forEach((h) => drawHarness(h.id));
        if (!avail.some((h) => h.id === msg.defaultHarness)) $("defaultHarness").value = "auto";
        markDefault();
        const open = document.querySelector('details.harness:not([hidden]) .tag:not([hidden])');
        if (open) open.closest("details").open = true;
        $("defaultPrompt").value = msg.defaultPrompt || "";
        $("defaultPrompt").placeholder = msg.ideDefaultPrompt || "";
        $("promptField").hidden = false;
        $("buildSaveRow").hidden = false;
        if (msg.section === "build") $("build").scrollIntoView({ block: "start" });
      }

      document.addEventListener("change", (e) => {
        const t = e.target;
        if (!build || !t || !t.dataset) return;
        if (t.id === "defaultHarness") { markDefault(); return; }
        const h = t.dataset.h;
        if (!h || !buildValues[h]) return;
        if (t.dataset.f) {
          buildValues[h][t.dataset.f] = t.type === "checkbox" ? t.checked : t.value;
          if (t.tagName === "SELECT") drawHarness(h); // a new model has other parameters
        } else if (t.dataset.p) {
          buildValues[h][t.dataset.p] = Object.assign({}, buildValues[h][t.dataset.p], { [t.dataset.pid]: t.value });
        }
      });
      document.addEventListener("input", (e) => {
        const t = e.target;
        if (t && t.dataset && t.dataset.h && t.dataset.f && t.type === "text" && buildValues[t.dataset.h]) buildValues[t.dataset.h][t.dataset.f] = t.value;
      });

      function setRunning(on) {
        testBtn.disabled = on;
        saveBtn.disabled = on;
        installBtn.disabled = on;
        $("saveBuildBtn").disabled = on;
      }

      function showStatus(el, kind, html) {
        el.className = "status " + kind;
        el.innerHTML = html;
      }

      testBtn.addEventListener("click", () => {
        setRunning(true);
        showStatus(testStatus, "info", '<span class="spin"></span>Testing connection...');
        saveStatus.className = "status";
        vscode.postMessage({
          type: "test",
          serverUrl: serverUrl.value,
          clientId: clientId.value,
          secretKey: secretKey.value,
        });
      });

      saveBtn.addEventListener("click", () => {
        setRunning(true);
        showStatus(saveStatus, "info", '<span class="spin"></span>Saving...');
        testStatus.className = "status";
        vscode.postMessage(formPayload("save"));
      });

      $("saveBuildBtn").addEventListener("click", () => {
        setRunning(true);
        showStatus($("buildStatus"), "info", '<span class="spin"></span>Saving...');
        vscode.postMessage(formPayload("save"));
      });
      $("resetPrompt").addEventListener("click", () => {
        if (build && build.ideDefaultPrompt) $("defaultPrompt").value = build.ideDefaultPrompt;
      });

      installBtn.addEventListener("click", () => {
        setRunning(true);
        showStatus(installStatus, "info", '<span class="spin"></span>Installing MCP and Skill for this IDE...');
        testStatus.className = "status";
        saveStatus.className = "status";
        vscode.postMessage(formPayload("installAiTools"));
      });

      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === "values") {
          serverUrl.value = msg.serverUrl || "";
          clientId.value = msg.clientId || "";
          secretKey.value = msg.secretKey || "";
          defaultTag.value = msg.defaultTag || "";
          // Hide workspace option if not available.
          const hasWs = (msg.targets || []).some((t) => t === 2 /* Workspace */);
          target.querySelector('option[value="workspace"]').disabled = !hasWs;
          if (!hasWs) target.value = "global";
          if (ideHint) {
            ideHint.textContent = msg.ideLabel
              ? "Detected IDE: " + msg.ideLabel +
                ". Install MCP & Skill writes for this editor, the other IDE (VS Code / Cursor) if installed, and Claude Code if present." +
                (msg.mcpPath ? " MCP: " + msg.mcpPath + "." : "") +
                (msg.skillPath ? " Skill: " + msg.skillPath + "." : "") +
                (msg.claudeMcpPath ? " Claude Code MCP: " + msg.claudeMcpPath + "." : "") +
                (msg.claudeSkillPath ? " Claude Code skill: " + msg.claudeSkillPath + "." : "")
              : "";
          }
        } else if (msg.type === "build") {
          drawBuild(msg);
        } else if (msg.type === "testResult") {
          if (msg.running) return;
          setRunning(false);
          if (msg.ok) {
            showStatus(testStatus, "ok", "Connected: " + escapeHtml(msg.detail));
          } else {
            showStatus(testStatus, "err", "Failed: " + escapeHtml(msg.detail));
          }
        } else if (msg.type === "saved") {
          setRunning(false);
          const el = $("buildStatus").className.indexOf("info") >= 0 ? $("buildStatus") : saveStatus;
          if (msg.ok) {
            showStatus(el, "ok", "Saved to " + escapeHtml(msg.target) + " settings." + (el === saveStatus ? " Projects view refreshed." : ""));
          } else {
            showStatus(el, "err", "Could not save: " + escapeHtml(msg.detail || "unknown error"));
          }
        } else if (msg.type === "installResult") {
          setRunning(false);
          if (msg.ok) {
            showStatus(
              installStatus,
              "ok",
              "Installed MCP and Skill for " + escapeHtml(msg.ideLabel) +
                ".<br>MCP: " + escapeHtml(msg.mcpPath) +
                "<br>Skill: " + escapeHtml(msg.skillPath) +
                (msg.claudeMcpPath
                  ? "<br>Claude Code MCP: " + escapeHtml(msg.claudeMcpPath) +
                    "<br>Claude Code skill: " + escapeHtml(msg.claudeSkillPath)
                  : "") +
                (msg.claudeError ? "<br>Claude Code not updated: " + escapeHtml(msg.claudeError) : "") +
                (msg.guards && msg.guards.length
                  ? "<br>Rules that keep agents from reading exported credentials: " + escapeHtml(msg.guards.join(", "))
                  : "") +
                (msg.guardErrors && msg.guardErrors.length ? "<br>Not applied: " + escapeHtml(msg.guardErrors.join("; ")) : "") +
                "<br>Reload the window if the agent does not see the tools yet."
            );
          } else {
            showStatus(installStatus, "err", "Install failed: " + escapeHtml(msg.detail || "unknown error"));
          }
        }
      });

      function escapeHtml(s) {
        return String(s)
          .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      }
    })();
  </script>
</body>
</html>`;
  }

  public dispose(): void {
    SettingsPanel.current = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const d = this._disposables.pop();
      if (d) d.dispose();
    }
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
