import * as fs from "fs";
import * as vscode from "vscode";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { claudeCodeTarget, detectIde } from "./aiTools";
import { escapeHtml, getNonce } from "./aiContextPanel";
import { getCredentialsMcpInfo } from "./credentialsMcpServer";
import { getModeState } from "./mode";

/**
 * "MCP Tools and Skills" popup: the tools this IDE's gateway serves right now (live tools/list on the
 * `anamnesis`, `anamnesis-credentials` and `anamnesis-diagram` endpoints, so cloud tools are included when connected) and the
 * Anamnesis skill files installed for this IDE and for Claude Code.
 */

interface ToolInfo {
  name: string;
  description: string;
  params: Array<{ name: string; type: string; required: boolean; description: string }>;
}

interface ServerInfo {
  server: string;
  url: string;
  tools: ToolInfo[];
  error?: string;
}

interface SkillInfo {
  owner: string;
  path: string;
  installed: boolean;
  name?: string;
  description?: string;
}

async function listTools(url: string, token: string): Promise<ToolInfo[]> {
  const client = new Client({ name: "anamnesis-tools-panel", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return tools.map((t) => {
      const schema = (t.inputSchema ?? {}) as { properties?: Record<string, any>; required?: string[] };
      const required = new Set(schema.required ?? []);
      return {
        name: t.name,
        description: t.description ?? "",
        params: Object.entries(schema.properties ?? {}).map(([name, p]) => ({
          name,
          type: p?.enum ? p.enum.join(" | ") : p?.type === "array" ? `${p.items?.type ?? "any"}[]` : String(p?.type ?? "any"),
          required: required.has(name),
          description: String(p?.description ?? ""),
        })),
      };
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}

function readSkill(owner: string, file: string): SkillInfo {
  try {
    const raw = fs.readFileSync(file, "utf-8");
    const fm = /^---\n([\s\S]*?)\n---/.exec(raw)?.[1] ?? "";
    const field = (k: string) => new RegExp(`^${k}:\\s*(.*)$`, "m").exec(fm)?.[1]?.trim();
    return { owner, path: file, installed: true, name: field("name"), description: field("description") };
  } catch {
    return { owner, path: file, installed: false };
  }
}

export class ToolsPanel {
  private static current: ToolsPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  private constructor(private readonly panel: vscode.WebviewPanel) {
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.onMessage(m), null, this.disposables);
  }

  static async show(): Promise<void> {
    if (ToolsPanel.current) {
      ToolsPanel.current.panel.reveal(vscode.ViewColumn.Active);
      await ToolsPanel.current.load();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "anamnesisTools",
      "Anamnesis: MCP Tools and Skills",
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    ToolsPanel.current = new ToolsPanel(panel);
    ToolsPanel.current.render();
    await ToolsPanel.current.load();
  }

  private async load(): Promise<void> {
    const info = getCredentialsMcpInfo();
    const ide = detectIde();
    const skills = [readSkill(ide.label, ide.skillPath), readSkill("Claude Code", claudeCodeTarget().skillPath)];
    const state = getModeState();
    const servers: ServerInfo[] = [];
    if (!info) {
      servers.push({ server: "anamnesis", url: "", tools: [], error: "This IDE's MCP gateway is not running." });
    } else {
      for (const [server, url] of [
        ["anamnesis", info.graphUrl],
        ["anamnesis-credentials", info.url],
        ["anamnesis-diagram", info.diagramUrl],
      ] as const) {
        try {
          servers.push({ server, url, tools: await listTools(url, info.token) });
        } catch (err) {
          servers.push({ server, url, tools: [], error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    void this.panel.webview.postMessage({
      type: "data",
      servers,
      skills,
      ide: ide.label,
      mode: state.mode,
    });
  }

  private async onMessage(m: any): Promise<void> {
    if (!m || typeof m !== "object") return;
    if (m.type === "refresh") await this.load();
    if (m.type === "open" && typeof m.path === "string") {
      await vscode.window.showTextDocument(vscode.Uri.file(m.path), { preview: true });
    }
    if (m.type === "install") {
      await vscode.commands.executeCommand("anamnesis.registerAiTools");
      await this.load();
    }
  }

  private render(): void {
    const nonce = getNonce();
    this.panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml("MCP Tools and Skills")}</title>
<style>
  body { margin: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  .wrap { max-width: 980px; margin: 0 auto; padding: 16px 24px 48px; }
  header { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 20px; margin: 0 auto 0 0; }
  h2 { font-size: 15px; margin: 24px 0 8px; display: flex; gap: 8px; align-items: baseline; }
  h2 .count { color: var(--vscode-descriptionForeground); font-weight: normal; font-size: 12px; }
  .sub { color: var(--vscode-descriptionForeground); margin: 6px 0 0; }
  input[type=search] { padding: 4px 8px; min-width: 240px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
  button { padding: 4px 10px; cursor: pointer; border: none; border-radius: 2px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); font-size: 12px; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .tool, .skill { border: 1px solid var(--vscode-panel-border, #444); border-radius: 4px; padding: 8px 12px; margin: 6px 0; }
  .tool summary { cursor: pointer; }
  .tool code.name { font-family: var(--vscode-editor-font-family); font-weight: 600; }
  .desc { color: var(--vscode-descriptionForeground); margin: 6px 0 0; line-height: 1.45; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; font-size: 12px; }
  th, td { border: 1px solid var(--vscode-panel-border, #444); padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: var(--vscode-editor-inactiveSelectionBackground, rgba(127,127,127,0.2)); }
  .req { color: var(--vscode-charts-orange, #d18616); font-size: 11px; }
  .err { color: var(--vscode-errorForeground); }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .row { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
  .badge { font-size: 11px; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
</style></head>
<body><div class="wrap">
  <header>
    <h1>MCP Tools and Skills</h1>
    <input type="search" id="q" placeholder="Filter tools and skills">
    <button id="refresh">Refresh</button>
    <button id="install" class="primary" title="Write the MCP config and skill for this IDE and Claude Code">Install MCP &amp; Skill</button>
  </header>
  <p class="sub" id="sub">Loading…</p>
  <div id="servers"></div>
  <h2>Skills</h2>
  <div id="skills"></div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let data = null;
  $("refresh").addEventListener("click", () => { $("sub").textContent = "Loading…"; vscode.postMessage({ type: "refresh" }); });
  $("install").addEventListener("click", () => vscode.postMessage({ type: "install" }));
  $("q").addEventListener("input", draw);
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-open]");
    if (t) vscode.postMessage({ type: "open", path: t.getAttribute("data-open") });
  });
  function match(...fields) {
    const q = $("q").value.trim().toLowerCase();
    if (!q) return true;
    const hay = fields.join(" ").toLowerCase();
    return q.split(/\\s+/).every((w) => hay.includes(w));
  }
  function draw() {
    if (!data) return;
    const total = data.servers.reduce((n, s) => n + s.tools.length, 0);
    $("sub").textContent = data.ide + " · " + (data.mode === "cloud" ? "answered by Anamnesis Cloud through this IDE's gateway" : "local mode: answered from this machine") + " · " + total + " tools";
    $("servers").innerHTML = data.servers.map((s) => {
      const tools = s.tools.filter((t) => match(s.server, t.name, t.description, t.params.map((p) => p.name).join(" ")));
      const body = s.error
        ? '<p class="err">' + esc(s.error) + "</p>"
        : tools.map((t) => '<details class="tool"><summary><code class="name">' + esc(t.name) + "</code> " +
            (t.params.length ? '<span class="muted">(' + t.params.map((p) => esc(p.name) + (p.required ? "" : "?")).join(", ") + ")</span>" : "") +
            '<p class="desc">' + esc(t.description) + "</p></summary>" +
            (t.params.length ? "<table><tr><th>Parameter</th><th>Type</th><th>Description</th></tr>" + t.params.map((p) =>
              "<tr><td><code>" + esc(p.name) + "</code>" + (p.required ? ' <span class="req">required</span>' : "") + "</td><td>" + esc(p.type) + "</td><td>" + esc(p.description) + "</td></tr>").join("") + "</table>" : '<p class="muted">No parameters.</p>') +
            "</details>").join("") || '<p class="muted">No tools match.</p>';
      return '<h2>' + esc(s.server) + ' <span class="count">' + tools.length + " of " + s.tools.length + " tools · " + esc(s.url) + "</span></h2>" + body;
    }).join("");
    $("skills").innerHTML = data.skills.filter((k) => match(k.owner, k.name || "", k.description || "", k.path)).map((k) =>
      '<div class="skill"><div class="row"><div><b>' + esc(k.name || "anamnesis") + "</b> " +
      '<span class="badge">' + esc(k.owner) + "</span> " + (k.installed ? "" : '<span class="err">not installed</span>') + "</div>" +
      (k.installed ? '<button data-open="' + esc(k.path) + '">Open</button>' : "") + "</div>" +
      (k.description ? '<p class="desc">' + esc(k.description) + "</p>" : "") +
      '<p class="muted">' + esc(k.path) + "</p></div>").join("") || '<p class="muted">No skills match.</p>';
  }
  window.addEventListener("message", (e) => {
    if (e.data && e.data.type === "data") { data = e.data; draw(); }
  });
})();
</script>
</body></html>`;
  }

  private dispose(): void {
    ToolsPanel.current = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
