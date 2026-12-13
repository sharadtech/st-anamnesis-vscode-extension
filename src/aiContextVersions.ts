import * as vscode from "vscode";
import {
  AiContextVersionMeta,
  fetchAiContextVersion,
  fetchAiContextVersions,
  restoreAiContextVersion,
} from "./api";
import { MERMAID_RENDER_JS, escapeHtml, getNonce, mermaidExtensionInstalled, renderMarkdown } from "./aiContextPanel";
import { MARKDOWN_TASKS_CSS, MARKDOWN_TASKS_JS } from "./markdownTasks";
import { PAGE_FIND_CSS, PAGE_FIND_JS } from "./pageFind";
import { compactNumber } from "./contextTokens";

/**
 * AI Context versions in the IDE: read-only documents for VS Code's side-by-side diff editor, version
 * pickers, the rendered side-by-side compare panel and restore.
 */

export const AI_CONTEXT_SCHEME = "anamnesis-ai-context";

/** Unsaved editor text shown in a diff (key -> text). */
const drafts = new Map<string, string>();
const versionCache = new Map<string, string>();

const fileLabel = (projectName: string, label: string) =>
  `${projectName.replace(/[\\/:*?"<>|]+/g, "-")} ${label}.md`;

export function versionUri(id: string, projectName: string, version: number): vscode.Uri {
  return vscode.Uri.from({
    scheme: AI_CONTEXT_SCHEME,
    path: `/${fileLabel(projectName, `v${version}`)}`,
    query: new URLSearchParams({ id, v: String(version) }).toString(),
  });
}

export function draftUri(projectName: string, text: string): vscode.Uri {
  const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  drafts.set(key, text);
  return vscode.Uri.from({
    scheme: AI_CONTEXT_SCHEME,
    path: `/${fileLabel(projectName, "your edit")}`,
    query: new URLSearchParams({ draft: key }).toString(),
  });
}

/** Serves version texts (cached: a version never changes) and drafts to the diff editor. */
export class AiContextDocumentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = new URLSearchParams(uri.query);
    const draft = q.get("draft");
    if (draft) return drafts.get(draft) ?? "";
    const id = q.get("id") || "";
    const v = Number(q.get("v"));
    const key = `${id}@${v}`;
    const hit = versionCache.get(key);
    if (hit !== undefined) return hit;
    const row = await fetchAiContextVersion(id, v);
    versionCache.set(key, row.context);
    return row.context;
  }
}

const SOURCE_LABEL: Record<string, string> = {
  mcp: "MCP",
  ide: "IDE",
  portal: "Web",
  sync: "Sync",
  restore: "Restore",
  legacy: "Before versioning",
  api: "API",
};

export function relativeTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(iso).toLocaleDateString();
}

/** "2 h ago · MCP merge · ≈12.4k" */
export function versionDescription(v: AiContextVersionMeta): string {
  const how = [SOURCE_LABEL[v.source] ?? v.source, v.mode && v.mode !== "legacy" ? v.mode : ""].filter(Boolean).join(" ");
  return [relativeTime(v.createdAt), how, `≈${compactNumber(v.tokens)}`].filter(Boolean).join(" · ");
}

export function versionTooltip(v: AiContextVersionMeta, latest: number): string {
  return [
    `Version ${v.version}${v.version === latest ? " (latest)" : ""}`,
    v.createdAt ? `Saved ${new Date(v.createdAt).toLocaleString()}` : "",
    `From: ${SOURCE_LABEL[v.source] ?? v.source}${v.mode ? ` (${v.mode})` : ""}`,
    `≈${v.tokens.toLocaleString("en-US")} tokens · ${v.size.toLocaleString("en-US")} characters`,
    v.changeSummary ? `Change: ${v.changeSummary}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Opens VS Code's side-by-side diff of two versions (older on the left). */
export async function diffVersions(id: string, projectName: string, a: number, b: number): Promise<void> {
  const [left, right] = a <= b ? [a, b] : [b, a];
  await vscode.commands.executeCommand(
    "vscode.diff",
    versionUri(id, projectName, left),
    versionUri(id, projectName, right),
    `${projectName}: v${left} ↔ v${right}`,
    { preview: false }
  );
}

/** Diff of a version against unsaved text (the editor's conflict dialog). */
export async function diffWithDraft(id: string, projectName: string, version: number, text: string): Promise<void> {
  await vscode.commands.executeCommand(
    "vscode.diff",
    versionUri(id, projectName, version),
    draftUri(projectName, text),
    `${projectName}: v${version} ↔ your edit`,
    { preview: false }
  );
}

interface VersionPick extends vscode.QuickPickItem {
  version: number;
}

const toPick = (v: AiContextVersionMeta, latest: number): VersionPick => ({
  label: `v${v.version}${v.version === latest ? "  (latest)" : ""}`,
  description: versionDescription(v),
  detail: v.changeSummary || undefined,
  version: v.version,
});

/** Lets the user pick exactly two versions (preselected: `preselect`). */
export async function pickTwoVersions(
  id: string,
  projectName: string,
  preselect: number[] = []
): Promise<[number, number] | undefined> {
  const list = await fetchAiContextVersions(id);
  if (list.versions.length < 2) {
    vscode.window.showInformationMessage(`Anamnesis: "${projectName}" has only one version so far.`);
    return undefined;
  }
  const qp = vscode.window.createQuickPick<VersionPick>();
  qp.title = `Compare versions of "${projectName}" (newest ${list.versionsKept} kept)`;
  qp.placeholder = "Select two versions, then press Enter";
  qp.canSelectMany = true;
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  qp.items = list.versions.map((v) => toPick(v, list.latestVersion));
  const wanted = preselect.length ? preselect : list.versions.slice(0, 2).map((v) => v.version);
  qp.selectedItems = qp.items.filter((i) => wanted.includes(i.version));
  return new Promise((resolve) => {
    let done = false;
    const hint = "Select two versions, then press Enter";
    qp.onDidChangeSelection((sel) => {
      qp.placeholder = sel.length === 2 ? hint : `${hint} (${sel.length} selected)`;
    });
    qp.onDidAccept(() => {
      if (qp.selectedItems.length !== 2) {
        qp.placeholder = `Select exactly two versions (${qp.selectedItems.length} selected)`;
        return;
      }
      done = true;
      const [x, y] = qp.selectedItems.map((i) => i.version);
      resolve([x, y]);
      qp.hide();
    });
    qp.onDidHide(() => {
      qp.dispose();
      if (!done) resolve(undefined);
    });
    qp.show();
  });
}

/** Previous version number of `version` (or of the latest), if any. */
export async function previousVersion(id: string, version?: number): Promise<[number, number] | undefined> {
  const list = await fetchAiContextVersions(id);
  const target = version ?? list.latestVersion;
  const older = list.versions.filter((v) => v.version < target).sort((a, b) => b.version - a.version)[0];
  return older ? [older.version, target] : undefined;
}

export async function latestVersionOf(id: string): Promise<number> {
  return (await fetchAiContextVersions(id)).latestVersion;
}

/** Confirms and saves an older version's text as the new latest version. */
export async function confirmRestore(id: string, projectName: string, version: number): Promise<boolean> {
  const ok = await vscode.window.showWarningMessage(
    `Restore v${version} of "${projectName}"?`,
    { modal: true, detail: "Its text becomes the new latest version. Nothing is deleted: the current text stays in the history." },
    "Restore"
  );
  if (ok !== "Restore") return false;
  const saved = await restoreAiContextVersion(id, version);
  vscode.window.showInformationMessage(
    saved.saveStatus === "unchanged"
      ? `Anamnesis: v${version} of "${projectName}" equals the latest text; nothing to restore.`
      : `Anamnesis: restored v${version} of "${projectName}" as v${saved.version}.`
  );
  return true;
}

// ---------------------------------------------------------------- rendered side-by-side panel

export class AiContextComparePanel {
  private static current: AiContextComparePanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private versions: AiContextVersionMeta[] = [];
  private latest = 0;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private id: string,
    private projectName: string,
    private left: number,
    private right: number,
    private readonly onRestored: () => void
  ) {
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.onMessage(m), null, this.disposables);
  }

  static async show(id: string, projectName: string, a: number, b: number, onRestored: () => void): Promise<void> {
    const [left, right] = a <= b ? [a, b] : [b, a];
    const cur = AiContextComparePanel.current;
    if (cur) {
      Object.assign(cur, { id, projectName, left, right });
      cur.panel.reveal(vscode.ViewColumn.Active);
      await cur.load();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "anamnesisAiContextCompare",
      `${projectName}: v${left} ↔ v${right}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    AiContextComparePanel.current = new AiContextComparePanel(panel, id, projectName, left, right, onRestored);
    AiContextComparePanel.current.render();
    await AiContextComparePanel.current.load();
  }

  private async load(): Promise<void> {
    try {
      const list = await fetchAiContextVersions(this.id);
      this.versions = list.versions;
      this.latest = list.latestVersion;
      const [l, r] = await Promise.all([
        fetchAiContextVersion(this.id, this.left),
        fetchAiContextVersion(this.id, this.right),
      ]);
      this.panel.title = `${this.projectName}: v${this.left} ↔ v${this.right}`;
      const side = (v: typeof l) => {
        const rendered = renderMarkdown(v.context);
        return {
          version: v.version,
          meta: versionTooltip(v, this.latest).replace(/\n/g, " · "),
          html: rendered.html,
          hasMermaid: rendered.hasMermaid,
        };
      };
      const left = side(l);
      const right = side(r);
      this.panel.webview.postMessage({
        type: "show",
        projectName: this.projectName,
        latest: this.latest,
        options: this.versions.map((v) => ({ version: v.version, label: `v${v.version} · ${versionDescription(v)}` })),
        left,
        right,
        mermaid: (left.hasMermaid || right.hasMermaid) && mermaidExtensionInstalled(),
        mermaidSkipped: (left.hasMermaid || right.hasMermaid) && !mermaidExtensionInstalled(),
      });
    } catch (err) {
      this.panel.webview.postMessage({ type: "error", detail: err instanceof Error ? err.message : String(err) });
    }
  }

  private async onMessage(m: any): Promise<void> {
    if (!m || typeof m !== "object") return;
    if (m.type === "select") {
      if (m.side === "left") this.left = Number(m.version);
      else this.right = Number(m.version);
      await this.load();
    } else if (m.type === "swap") {
      [this.left, this.right] = [this.right, this.left];
      await this.load();
    } else if (m.type === "textDiff") {
      await diffVersions(this.id, this.projectName, this.left, this.right);
    } else if (m.type === "restore") {
      if (await confirmRestore(this.id, this.projectName, Number(m.version))) {
        this.onRestored();
        this.right = await latestVersionOf(this.id);
        await this.load();
      }
    }
  }

  private render(): void {
    const nonce = getNonce();
    const mermaid = mermaidExtensionInstalled();
    const csp = mermaid
      ? `default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}' https://cdn.jsdelivr.net; worker-src blob:;`
      : `default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    const mermaidScript = mermaid
      ? `<script src="https://cdn.jsdelivr.net/npm/mermaid@10.9.3/dist/mermaid.min.js"></script>`
      : "";
    this.panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(this.projectName)}</title>
<style>
  html, body { height: 100%; }
  body { margin: 0; display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  .bar { display: flex; gap: 8px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--vscode-panel-border, #444); }
  .bar h1 { font-size: 14px; margin: 0 auto 0 0; font-weight: 600; }
  .cols { flex: 1; display: grid; grid-template-columns: 1fr 1fr; min-height: 0; }
  .col { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--vscode-panel-border, #444); }
  .col:last-child { border-right: none; }
  .head { padding: 8px 12px; border-bottom: 1px solid var(--vscode-panel-border, #444); background: var(--vscode-sideBar-background); }
  .head .meta { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 4px; }
  .head .row { display: flex; gap: 6px; align-items: center; }
  .scroll { flex: 1; overflow: auto; padding: 4px 16px 32px; }
  select { color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border: 1px solid var(--vscode-dropdown-border, transparent); padding: 3px 4px; max-width: 100%; flex: 1; }
  button { padding: 4px 10px; cursor: pointer; border: none; border-radius: 2px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); font-size: 12px; white-space: nowrap; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button[hidden] { display: none; }
  .md pre { overflow: auto; padding: 10px 12px; background: var(--vscode-textCodeBlock-background, rgba(127,127,127,0.15)); }
  .md code { font-family: var(--vscode-editor-font-family, monospace); }
  .md table { border-collapse: collapse; width: 100%; margin: 0.8em 0; }
  .md th, .md td { border: 1px solid var(--vscode-panel-border, #444); padding: 5px 7px; vertical-align: top; text-align: left; }
  .md th { background: var(--vscode-editor-inactiveSelectionBackground, rgba(127,127,127,0.2)); }
  .md .table-wrap { overflow-x: auto; }
  .md blockquote { margin: 0.6em 0; padding-left: 12px; border-left: 3px solid var(--vscode-textBlockQuote-border, #888); }
  .note { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 4px 12px; }
  .err { color: var(--vscode-errorForeground); padding: 12px; }
  ${MARKDOWN_TASKS_CSS}
  ${PAGE_FIND_CSS}
</style>
${mermaidScript}
</head><body>
  <div class="bar">
    <h1 id="title">${escapeHtml(this.projectName)}</h1>
    <label><input type="checkbox" id="sync" checked> Sync scroll</label>
    <button id="swap" title="Swap the two sides">Swap</button>
    <button id="diff" class="primary" title="Open the text diff in VS Code's diff editor">Text diff</button>
  </div>
  <div id="note" class="note"></div>
  <div class="cols">
    ${["left", "right"]
      .map(
        (s) => `<div class="col">
      <div class="head"><div class="row"><select id="${s}Sel"></select><button id="${s}Restore" hidden>Restore</button></div><div class="meta" id="${s}Meta"></div></div>
      <div class="scroll" id="${s}Scroll"><div class="md" id="${s}Md"></div></div>
    </div>`
      )
      .join("")}
  </div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  ${MARKDOWN_TASKS_JS}
  ${PAGE_FIND_JS}
  let latest = 0, syncing = false;
  for (const s of ["left", "right"]) {
    $(s + "Sel").addEventListener("change", (e) => vscode.postMessage({ type: "select", side: s, version: Number(e.target.value) }));
    $(s + "Restore").addEventListener("click", () => vscode.postMessage({ type: "restore", version: Number($(s + "Sel").value) }));
    $(s + "Scroll").addEventListener("scroll", () => {
      if (!$("sync").checked || syncing) return;
      const a = $(s + "Scroll"), b = $((s === "left" ? "right" : "left") + "Scroll");
      const ratio = a.scrollTop / Math.max(1, a.scrollHeight - a.clientHeight);
      syncing = true;
      b.scrollTop = ratio * (b.scrollHeight - b.clientHeight);
      requestAnimationFrame(() => { syncing = false; });
    });
  }
  $("swap").addEventListener("click", () => vscode.postMessage({ type: "swap" }));
  $("diff").addEventListener("click", () => vscode.postMessage({ type: "textDiff" }));
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === "error") { $("note").className = "err"; $("note").textContent = msg.detail; return; }
    if (msg.type !== "show") return;
    latest = msg.latest;
    $("title").textContent = msg.projectName + ": v" + msg.left.version + " \\u2194 v" + msg.right.version;
    $("note").className = "note";
    $("note").textContent = msg.mermaidSkipped ? "Mermaid diagrams are shown as code. Install a Mermaid markdown extension to render them." : "";
    for (const s of ["left", "right"]) {
      const side = msg[s];
      const sel = $(s + "Sel");
      sel.innerHTML = "";
      for (const o of msg.options) {
        const opt = document.createElement("option");
        opt.value = String(o.version);
        opt.textContent = o.label + (o.version === latest ? " (latest)" : "");
        opt.selected = o.version === side.version;
        sel.appendChild(opt);
      }
      $(s + "Meta").textContent = side.meta;
      $(s + "Md").innerHTML = side.html;
      window.anamnesisFind.refresh();
      $(s + "Restore").hidden = side.version === latest;
    }
    if (msg.mermaid && window.mermaid) {
      const dark = document.body.classList.contains("vscode-dark") || document.body.classList.contains("vscode-high-contrast");
      window.mermaid.initialize({ startOnLoad: false, securityLevel: "loose", theme: dark ? "dark" : "default" });
      ${MERMAID_RENDER_JS}
    }
  });
})();
</script>
</body></html>`;
  }

  private dispose(): void {
    AiContextComparePanel.current = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
