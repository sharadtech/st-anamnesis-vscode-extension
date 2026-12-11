import * as vscode from "vscode";
import { getNonce } from "./aiContextPanel";

/**
 * "Account" view at the top of the Anamnesis sidebar: who is signed in (name, API key name), whether
 * the sidebar works against Anamnesis Cloud or locally, this IDE's MCP gateway, and buttons for the
 * MCP Tools & Skills popup, Check Connection, Sync and Settings. extension.ts supplies the snapshot.
 */

export type Light = "green" | "yellow" | "red" | "grey";

export interface AccountSnapshot {
  user?: { name: string; email?: string; role?: string; keyName?: string; userId?: string };
  cloud: { light: Light; title: string; detail: string; server: string };
  mcp: { light: Light; title: string; detail: string };
  pending: number;
  syncing: boolean;
  ide: string;
}

export class AccountViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "anamnesis.account";
  private view: vscode.WebviewView | undefined;

  constructor(private readonly snapshot: () => AccountSnapshot) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.onDidReceiveMessage((m) => {
      const commands: Record<string, string> = {
        tools: "anamnesis.openToolsAndSkills",
        check: "anamnesis.checkConnection",
        sync: "anamnesis.syncLocalData",
        settings: "anamnesis.openSettings",
        status: "anamnesis.showStatus",
      };
      const cmd = m && typeof m === "object" ? commands[String(m.type)] : undefined;
      if (cmd) void vscode.commands.executeCommand(cmd);
    });
    view.onDidChangeVisibility(() => view.visible && this.update());
    this.render();
    this.update();
  }

  /** Repaints with the current snapshot (cheap; called on every status change). */
  update(): void {
    if (!this.view) return;
    void this.view.webview.postMessage({ type: "snapshot", data: this.snapshot() });
  }

  private render(): void {
    if (!this.view) return;
    const nonce = getNonce();
    this.view.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { margin: 0; padding: 8px 12px 10px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); }
  .user { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
  .avatar { flex: none; width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; font-weight: 600; font-size: 12px;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { color: var(--vscode-descriptionForeground); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .who { min-width: 0; flex: 1; }
  .rows { display: grid; gap: 4px; }
  .row { display: flex; gap: 6px; align-items: baseline; cursor: pointer; border-radius: 3px; padding: 2px 4px; margin: 0 -4px; }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; transform: translateY(1px); }
  .green { background: var(--vscode-charts-green, #3fb950); }
  .yellow { background: var(--vscode-charts-yellow, #d29922); }
  .red { background: var(--vscode-charts-red, #f85149); }
  .grey { background: var(--vscode-disabledForeground, #888); }
  .label { font-weight: 600; white-space: nowrap; }
  .detail { color: var(--vscode-descriptionForeground); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .actions { display: flex; gap: 4px; margin-top: 10px; flex-wrap: wrap; }
  button { display: inline-flex; gap: 4px; align-items: center; padding: 3px 8px; border: none; border-radius: 2px; cursor: pointer; font-size: 12px;
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:hover { filter: brightness(1.1); }
  button[hidden] { display: none; }
</style></head>
<body>
  <div class="user">
    <div class="avatar" id="avatar">?</div>
    <div class="who"><div class="name" id="name">Not signed in</div><div class="sub" id="sub"></div></div>
  </div>
  <div class="rows">
    <div class="row" id="cloudRow" title=""><span class="dot grey" id="cloudDot"></span><span class="label" id="cloudTitle">Checking…</span><span class="detail" id="cloudDetail"></span></div>
    <div class="row" id="mcpRow" title=""><span class="dot grey" id="mcpDot"></span><span class="label" id="mcpTitle">MCP</span><span class="detail" id="mcpDetail"></span></div>
  </div>
  <div class="actions">
    <button class="primary" id="tools" title="List the MCP tools and skills Anamnesis provides to AI agents">&#x1F6E0; MCP Tools &amp; Skills</button>
    <button id="sync" hidden title="Upload data saved on this machine to Anamnesis Cloud">Upload local</button>
    <button id="check" title="Check the connection to Anamnesis Cloud">Check</button>
    <button id="settings" title="Anamnesis settings">Settings</button>
  </div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  for (const id of ["tools", "sync", "check", "settings"]) $(id).addEventListener("click", () => vscode.postMessage({ type: id }));
  $("cloudRow").addEventListener("click", () => vscode.postMessage({ type: "check" }));
  $("mcpRow").addEventListener("click", () => vscode.postMessage({ type: "status" }));
  const initials = (n) => (n || "?").split(/\\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.type !== "snapshot") return;
    const d = m.data;
    if (d.user) {
      $("avatar").textContent = initials(d.user.name);
      $("name").textContent = d.user.name;
      $("name").title = [d.user.name, d.user.email, d.user.role ? "Role: " + d.user.role : "", d.user.userId ? "User Id: " + d.user.userId : ""].filter(Boolean).join("\\n");
      $("sub").textContent = d.user.keyName ? "Key: " + d.user.keyName + (d.user.role ? " · " + d.user.role : "") : (d.user.email || "");
      $("sub").title = $("sub").textContent;
    } else {
      $("avatar").textContent = "?";
      $("name").textContent = d.cloud.light === "green" ? "Signed in" : "Working locally";
      $("sub").textContent = "No Anamnesis Cloud account in use";
    }
    for (const k of ["cloud", "mcp"]) {
      $(k + "Dot").className = "dot " + d[k].light;
      $(k + "Title").textContent = d[k].title;
      $(k + "Detail").textContent = d[k].detail;
      $(k + "Row").title = d[k].title + (d[k].detail ? ": " + d[k].detail : "") + (k === "cloud" ? "\\n" + d.cloud.server + "\\nClick to check the connection." : "\\n" + d.ide + "\\nClick for details.");
    }
    $("sync").hidden = !(d.pending > 0 && d.cloud.light === "green") || d.syncing;
    $("sync").textContent = "Upload local (" + d.pending + ")";
  });
})();
</script>
</body></html>`;
  }
}
