import * as vscode from "vscode";
import { getNonce } from "../aiContextPanel";

/** The tab "New Project" of the accordion "AI Diagrams". It asks for the name of the project. */

type FromPage = { type: "create"; name: string } | { type: "cancel" };

let open: { panel: vscode.WebviewPanel; answer: Promise<string | undefined> } | undefined;

/** The name that the user typed, or undefined when the tab was closed. `check` tells what is wrong with a name. */
export function askNewProject(check: (name: string) => Promise<string | undefined>): Promise<string | undefined> {
  if (open) {
    open.panel.reveal();
    return open.answer;
  }
  const panel = vscode.window.createWebviewPanel("anamnesis.diagramProject", "New Project", vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const answer = new Promise<string | undefined>((resolve) => {
    panel.onDidDispose(() => {
      open = undefined;
      resolve(undefined);
    });
    panel.webview.onDidReceiveMessage(async (message: FromPage) => {
      if (message?.type === "cancel") return panel.dispose();
      if (message?.type !== "create") return;
      const name = String(message.name ?? "").trim();
      let problem: string | undefined;
      try {
        problem = await check(name);
      } catch (err) {
        problem = err instanceof Error ? err.message : String(err);
      }
      if (problem) return void panel.webview.postMessage({ type: "problem", text: problem });
      resolve(name);
      panel.dispose();
    });
  });
  open = { panel, answer };
  panel.webview.html = pageHtml();
  return answer;
}

function pageHtml(): string {
  const nonce = getNonce();
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>New Project</title>
<style>
  body { margin: 0; padding: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  form { padding: 16px 18px 28px; max-width: 520px; }
  h1 { margin: 0 0 6px; font-size: 16px; }
  p { margin: 0 0 16px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  label { display: block; margin: 0 0 4px; font-size: 12px; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; padding: 6px 8px; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, transparent)); }
  input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  input[aria-invalid="true"] { border-color: var(--vscode-inputValidation-errorBorder); outline-color: var(--vscode-inputValidation-errorBorder); }
  #problem { min-height: 18px; margin: 6px 0 10px; font-size: 12px; color: var(--vscode-errorForeground); }
  button { padding: 6px 12px; border: 0; border-radius: 2px; font: inherit; font-size: 12px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  button[type="button"] { margin-left: 8px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
</style></head>
<body>
<form novalidate>
  <h1>New Project</h1>
  <p>A folder for your diagrams in the AI Diagrams view.</p>
  <label for="name">Project name</label>
  <input id="name" type="text" maxlength="200" autocomplete="off" spellcheck="false" aria-describedby="problem" autofocus>
  <div id="problem" role="alert"></div>
  <button type="submit">Create Project</button><button type="button" id="cancel">Cancel</button>
</form>
<script nonce="${nonce}">
(() => {
  const api = acquireVsCodeApi();
  const name = document.getElementById("name");
  const tell = (text) => {
    document.getElementById("problem").textContent = text;
    name.setAttribute("aria-invalid", String(Boolean(text)));
  };
  document.querySelector("form").addEventListener("submit", (event) => {
    event.preventDefault();
    api.postMessage({ type: "create", name: name.value });
  });
  const cancel = () => api.postMessage({ type: "cancel" });
  document.getElementById("cancel").addEventListener("click", cancel);
  document.addEventListener("keydown", ({ key }) => key === "Escape" && cancel());
  name.addEventListener("input", () => tell(""));
  window.addEventListener("focus", () => name.focus());
  window.addEventListener("message", ({ data }) => {
    if (data?.type !== "problem") return;
    tell(data.text);
    name.focus();
  });
  name.focus();
})();
</script></body></html>`;
}
