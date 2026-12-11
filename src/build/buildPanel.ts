import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { fetchAiContextVersion } from "../api";
import { getNonce } from "../aiContextPanel";
import { detectIde } from "../aiTools";
import { claudeCode } from "./claudeCode";
import { codex } from "./codex";
import { copilot } from "./copilot";
import { cursor } from "./cursor";
import { HarnessAdapter, HarnessContext, bool } from "./harness";
import { buildPrompt, contextFileName, DEFAULT_BUILD_INSTRUCTIONS } from "./prompt";
import type { BuildTarget, ContextSource, HarnessId, HarnessOptions, HarnessSettings } from "./types";

/**
 * "Build with…" popup (AI Context BUILD button): pick a harness and its settings, review the prompt, and open
 * a new chat in that harness with the settings applied and the prompt typed in (not sent).
 */

const ADAPTERS: HarnessAdapter[] = [claudeCode, cursor, copilot, codex];
const CHOICES_KEY = "anamnesis.build.choices";

interface StoredChoices {
  harness?: HarnessId;
  instructions?: string;
  perHarness?: Partial<Record<HarnessId, { settings: HarnessSettings; contextSource: ContextSource }>>;
}

const contextFilePath = (t: BuildTarget) => path.join(os.tmpdir(), "anamnesis-build", contextFileName(t));

export class BuildPanel {
  private static current: BuildPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private harnessCtx!: HarnessContext;
  private options: HarnessOptions[] = [];

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly ext: vscode.ExtensionContext,
    private target: BuildTarget
  ) {
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.onMessage(m), null, this.disposables);
  }

  static async show(ext: vscode.ExtensionContext, target: BuildTarget): Promise<void> {
    const title = `Build ${target.projectName} v${target.version}`;
    if (BuildPanel.current) {
      BuildPanel.current.target = target;
      BuildPanel.current.panel.title = title;
      BuildPanel.current.panel.reveal(vscode.ViewColumn.Active);
      await BuildPanel.current.load();
      return;
    }
    const panel = vscode.window.createWebviewPanel("anamnesisBuild", title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    BuildPanel.current = new BuildPanel(panel, ext, target);
    BuildPanel.current.render();
    await BuildPanel.current.load();
  }

  private async load(): Promise<void> {
    this.harnessCtx = {
      extension: this.ext,
      ide: detectIde().kind === "cursor" ? "cursor" : "vscode",
      commands: new Set(await vscode.commands.getCommands(true)),
    };
    this.options = await Promise.all(
      ADAPTERS.map((a) =>
        a.options(this.harnessCtx).catch(
          (err): HarnessOptions => ({
            id: a.id,
            label: a.id,
            summary: "",
            available: false,
            reason: err instanceof Error ? err.message : String(err),
            fields: [],
            contextSource: "mcp",
            notes: [],
          })
        )
      )
    );
    const stored = this.ext.globalState.get<StoredChoices>(CHOICES_KEY, {});
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({ value: f.uri.fsPath, label: f.name }));
    const wanted = this.target.projectName.toLowerCase();
    const folder =
      folders.find((f) => f.label.toLowerCase() === wanted)?.value ??
      folders.find((f) => wanted.includes(f.label.toLowerCase()) || f.label.toLowerCase().includes(wanted))?.value ??
      folders[0]?.value ??
      "";
    const firstAvailable = this.options.find((o) => o.available)?.id;
    const harness =
      stored.harness && this.options.some((o) => o.id === stored.harness && o.available) ? stored.harness : firstAvailable;
    const defaultInstructions =
      vscode.workspace.getConfiguration("anamnesis.build").get<string>("defaultInstructions", "")?.trim() || DEFAULT_BUILD_INSTRUCTIONS;
    void this.panel.webview.postMessage({
      type: "init",
      target: this.target,
      harnesses: this.options,
      stored: stored.perHarness ?? {},
      harness,
      folders,
      folder,
      instructions: stored.instructions ?? defaultInstructions,
      defaultInstructions,
      ide: this.harnessCtx.ide,
    });
  }

  private promptFor(m: any): string {
    const contextSource: ContextSource = m.contextSource === "file" ? "file" : "mcp";
    return buildPrompt({
      target: this.target,
      contextSource,
      workspaceFolder: String(m.folder ?? ""),
      instructions: String(m.instructions ?? ""),
      contextFile: contextSource === "file" ? contextFilePath(this.target) : undefined,
      ultracode: m.harness === "claude-code" && bool(m.settings?.ultracode),
    });
  }

  private async onMessage(m: any): Promise<void> {
    if (!m || typeof m !== "object") return;
    if (m.type === "preview") {
      void this.panel.webview.postMessage({ type: "prompt", seq: m.seq, prompt: this.promptFor(m) });
      return;
    }
    if (m.type === "cancel") {
      this.panel.dispose();
      return;
    }
    if (m.type !== "open") return;
    const adapter = ADAPTERS.find((a) => a.id === m.harness);
    if (!adapter) return;
    const contextSource: ContextSource = m.contextSource === "file" ? "file" : "mcp";
    const prompt = String(m.prompt ?? "").trim() || this.promptFor(m);
    void this.panel.webview.postMessage({ type: "status", running: true, detail: "Opening…" });
    try {
      if (contextSource === "file") {
        const v = await fetchAiContextVersion(this.target.recordId, this.target.version);
        const file = contextFilePath(this.target);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, v.context, { encoding: "utf-8", mode: 0o600 });
      }
      const stored = this.ext.globalState.get<StoredChoices>(CHOICES_KEY, {});
      await this.ext.globalState.update(CHOICES_KEY, {
        harness: adapter.id,
        instructions: String(m.instructions ?? ""),
        perHarness: { ...(stored.perHarness ?? {}), [adapter.id]: { settings: m.settings ?? {}, contextSource } },
      } satisfies StoredChoices);
      const result = await adapter.open(
        {
          target: this.target,
          harness: adapter.id,
          settings: m.settings ?? {},
          contextSource,
          workspaceFolder: String(m.folder ?? ""),
          instructions: String(m.instructions ?? ""),
          prompt,
        },
        this.harnessCtx
      );
      void vscode.window.showInformationMessage(`Anamnesis: ${result.message}`);
      this.panel.dispose();
    } catch (err) {
      void this.panel.webview.postMessage({
        type: "status",
        running: false,
        error: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private render(): void {
    const nonce = getNonce();
    this.panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Build</title>
<style>
  body { margin: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 16px 24px 40px; }
  h1 { font-size: 20px; margin: 0; }
  .sub { color: var(--vscode-descriptionForeground); margin: 4px 0 16px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; margin-bottom: 16px; }
  .card { text-align: left; border: 1px solid var(--vscode-panel-border, #444); border-radius: 6px; padding: 10px 12px; cursor: pointer; background: transparent; color: inherit; font: inherit; }
  .card:hover:not([disabled]) { background: var(--vscode-list-hoverBackground); }
  .card.selected { border-color: var(--vscode-focusBorder); outline: 1px solid var(--vscode-focusBorder); background: var(--vscode-list-inactiveSelectionBackground); }
  .card[disabled] { opacity: 0.5; cursor: default; }
  .card b { display: block; margin-bottom: 4px; }
  .card span { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  @media (max-width: 760px) { .grid { grid-template-columns: 1fr; } }
  section { border: 1px solid var(--vscode-panel-border, #444); border-radius: 6px; padding: 12px 14px; }
  section h2 { font-size: 13px; margin: 0 0 8px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--vscode-descriptionForeground); }
  label.f { display: block; font-weight: 600; margin: 10px 0 4px; }
  label.c { display: flex; gap: 6px; align-items: flex-start; margin: 10px 0 4px; }
  .help { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 3px; }
  select, input[type=text], textarea { width: 100%; box-sizing: border-box; padding: 5px 7px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
  textarea { resize: vertical; }
  textarea.prompt { min-height: 170px; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
  ul.notes { margin: 10px 0 0; padding-left: 18px; color: var(--vscode-descriptionForeground); font-size: 12px; }
  .row { display: flex; gap: 8px; align-items: center; margin-top: 16px; }
  button.b { padding: 6px 16px; cursor: pointer; border: none; border-radius: 2px; font-size: 13px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.b.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.b:disabled { opacity: 0.5; cursor: default; }
  .status { margin-left: 8px; }
  .status.err { color: var(--vscode-errorForeground); }
  a { color: var(--vscode-textLink-foreground); cursor: pointer; }
  .edited { font-size: 11px; color: var(--vscode-descriptionForeground); margin-left: 6px; font-weight: normal; }
</style></head>
<body><div class="wrap">
  <h1 id="title">Build</h1>
  <div class="sub" id="sub">Choose where to build. A new chat opens with your settings and the prompt typed in; you review it and send.</div>
  <div class="cards" id="cards"></div>
  <div class="grid">
    <section><h2>Settings</h2><div id="fields"></div><ul class="notes" id="notes"></ul></section>
    <section><h2>Prompt</h2>
      <label class="f" for="folder">Build in</label>
      <select id="folder"></select>
      <label class="f" for="source">AI Context</label>
      <select id="source">
        <option value="mcp">Load through Anamnesis MCP (exact version)</option>
        <option value="file">Save to a file the prompt points to</option>
      </select>
      <label class="f" for="instructions">What to do <a id="resetInstr" class="edited">reset</a></label>
      <textarea id="instructions" rows="3"></textarea>
      <label class="f" for="prompt">Prompt <span id="edited" class="edited" hidden>edited · <a id="resetPrompt">regenerate</a></span></label>
      <textarea id="prompt" class="prompt"></textarea>
    </section>
  </div>
  <div class="row">
    <button class="b" id="open">Open</button>
    <button class="b secondary" id="cancel">Cancel</button>
    <span class="status" id="status"></span>
  </div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let init = null, harness = null, values = {}, sources = {}, promptEdited = false, seq = 0;

  function opts(id) { return init.harnesses.find((h) => h.id === id); }
  function fieldDefault(f) { return f.type === "params" ? {} : f.value; }

  function selectHarness(id) {
    harness = id;
    const h = opts(id);
    if (!values[id]) {
      const st = (init.stored[id] && init.stored[id].settings) || {};
      values[id] = {};
      for (const f of h.fields) {
        const s = st[f.id];
        if (f.type === "select") values[id][f.id] = s !== undefined && f.options.some((o) => o.value === s) ? s : f.value;
        else if (f.type === "checkbox") values[id][f.id] = typeof s === "boolean" ? s : f.value;
        else if (f.type === "text") values[id][f.id] = typeof s === "string" ? s : f.value;
        else values[id][f.id] = s && typeof s === "object" ? Object.assign({}, s) : {};
      }
      sources[id] = (init.stored[id] && init.stored[id].contextSource) || h.contextSource;
    }
    $("source").value = sources[id];
    drawCards(); drawFields(); preview();
  }

  function drawCards() {
    $("cards").innerHTML = init.harnesses.map((h) =>
      '<button class="card' + (h.id === harness ? " selected" : "") + '" data-h="' + h.id + '"' + (h.available ? "" : " disabled") + ">" +
      "<b>" + esc(h.label) + "</b><span>" + esc(h.available ? h.summary : h.reason || "Not available") + "</span></button>").join("");
  }

  function paramsFor(f) {
    const model = values[harness][f.modelField];
    return f.byModel[model] || [];
  }

  function drawFields() {
    const h = opts(harness), v = values[harness];
    let html = "";
    for (const f of h.fields) {
      const help = f.help ? '<div class="help">' + esc(f.help) + "</div>" : "";
      if (f.type === "select") {
        html += '<label class="f" for="f_' + f.id + '">' + esc(f.label) + '</label><select id="f_' + f.id + '" data-f="' + f.id + '">' +
          f.options.map((o) => '<option value="' + esc(o.value) + '"' + (o.value === v[f.id] ? " selected" : "") + ">" + esc(o.label) + (o.hint ? " · " + esc(o.hint) : "") + "</option>").join("") + "</select>" + help;
      } else if (f.type === "checkbox") {
        html += '<label class="c"><input type="checkbox" data-f="' + f.id + '"' + (v[f.id] ? " checked" : "") + "><span>" + esc(f.label) + help + "</span></label>";
      } else if (f.type === "text") {
        html += '<label class="f" for="f_' + f.id + '">' + esc(f.label) + '</label><input type="text" id="f_' + f.id + '" data-f="' + f.id + '" value="' + esc(v[f.id]) + '" placeholder="' + esc(f.placeholder || "") + '">' + help;
      } else if (f.type === "params") {
        const ps = paramsFor(f);
        for (const p of ps) {
          const cur = v[f.id][p.id] !== undefined && p.options.some((o) => o.value === v[f.id][p.id]) ? v[f.id][p.id] : p.default;
          v[f.id][p.id] = cur;
          html += '<label class="f">' + esc(p.label) + '</label><select data-p="' + f.id + '" data-pid="' + esc(p.id) + '" title="' + esc(p.help || "") + '">' +
            p.options.map((o) => '<option value="' + esc(o.value) + '"' + (o.value === cur ? " selected" : "") + ">" + esc(o.label) + (o.hint ? " · " + esc(o.hint) : "") + "</option>").join("") + "</select>";
        }
        // Drop values of parameters the chosen model does not have.
        const ids = new Set(ps.map((p) => p.id));
        for (const k of Object.keys(v[f.id])) if (!ids.has(k)) delete v[f.id][k];
      }
    }
    $("fields").innerHTML = html || '<p class="help">No settings for this harness.</p>';
    $("notes").innerHTML = h.notes.map((n) => "<li>" + esc(n) + "</li>").join("");
  }

  function preview() {
    if (promptEdited || !harness) return;
    seq++;
    vscode.postMessage({ type: "preview", seq: seq, harness: harness, settings: values[harness], contextSource: $("source").value, folder: $("folder").value, instructions: $("instructions").value });
  }

  document.addEventListener("click", (e) => {
    const card = e.target.closest("[data-h]");
    if (card && !card.disabled) selectHarness(card.getAttribute("data-h"));
  });
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.f) {
      values[harness][t.dataset.f] = t.type === "checkbox" ? t.checked : t.value;
      if (t.tagName === "SELECT") drawFields();
      preview();
    } else if (t.dataset && t.dataset.p) {
      values[harness][t.dataset.p][t.dataset.pid] = t.value;
      preview();
    }
  });
  document.addEventListener("input", (e) => {
    if (e.target.dataset && e.target.dataset.f && e.target.type === "text") { values[harness][e.target.dataset.f] = e.target.value; preview(); }
  });
  $("source").addEventListener("change", () => { sources[harness] = $("source").value; preview(); });
  $("folder").addEventListener("change", preview);
  $("instructions").addEventListener("input", preview);
  $("prompt").addEventListener("input", () => { promptEdited = true; $("edited").hidden = false; });
  $("resetPrompt").addEventListener("click", () => { promptEdited = false; $("edited").hidden = true; preview(); });
  $("resetInstr").addEventListener("click", () => { $("instructions").value = init.defaultInstructions; preview(); });
  $("cancel").addEventListener("click", () => vscode.postMessage({ type: "cancel" }));
  $("open").addEventListener("click", () => {
    if (!harness) return;
    vscode.postMessage({ type: "open", harness: harness, settings: values[harness], contextSource: $("source").value, folder: $("folder").value, instructions: $("instructions").value, prompt: $("prompt").value });
  });

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m) return;
    if (m.type === "init") {
      init = m; values = {}; sources = {}; promptEdited = false; $("edited").hidden = true;
      const t = m.target;
      $("title").textContent = "Build " + t.projectName + " v" + t.version + (t.version === t.latestVersion ? " (latest)" : " (latest is v" + t.latestVersion + ")");
      $("folder").innerHTML = '<option value="">This workspace (let the agent decide)</option>' + m.folders.map((f) => '<option value="' + esc(f.value) + '"' + (f.value === m.folder ? " selected" : "") + ">" + esc(f.label) + " — " + esc(f.value) + "</option>").join("");
      $("instructions").value = m.instructions;
      if (m.harness) selectHarness(m.harness);
      else { drawCards(); $("fields").innerHTML = '<p class="help">None of the supported harnesses is available in this IDE.</p>'; $("open").disabled = true; }
    } else if (m.type === "prompt") {
      if (m.seq === seq && !promptEdited) $("prompt").value = m.prompt;
    } else if (m.type === "status") {
      $("open").disabled = !!m.running;
      $("status").className = "status" + (m.error ? " err" : "");
      $("status").textContent = m.detail || "";
    }
  });
})();
</script>
</body></html>`;
  }

  private dispose(): void {
    BuildPanel.current = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
