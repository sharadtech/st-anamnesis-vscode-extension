import * as fs from "fs";
import * as path from "path";
import type * as vscode from "vscode";
import { getNonce } from "../aiContextPanel";
import { ICONS } from "../icons";
import { appFolder } from "./engine";

/** The page of a diagram tab: the slim bar of the extension, and the diagram application below it. */

export const BAR_CHANNEL = "anamnesis-bar";

export type BarAction = "reload" | "reload-app" | "autosave" | "save" | "older" | "newer" | "newest" | "restore" | "copy" | "pick" | "more" | "retry";
export type FromBar = { action: BarAction } | { action: "started" };

export interface BarState {
  /** Id of the diagram. The IDE gives it back when it opens the tab again after a restart. */
  id: string;
  label: string;
  status: string;
  tone: "good" | "busy" | "warning" | "error";
  /** Set while an earlier version is shown. */
  version?: string;
  canOlder: boolean;
  canNewer: boolean;
  isPicking: boolean;
  isAutosave: boolean;
  /** There are changes that are not stored. */
  canSave: boolean;
  /** Covers the application, for example when the diagram could not be loaded. */
  note?: string;
}

const icon = (body: string) => `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const BUTTONS = {
  reload: ICONS.refresh,
  window: icon('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 5.5h13M10.3 8.2A2.6 2.6 0 1 0 10.6 10M10.6 7.2v1.6H9"/>'),
  save: icon('<path d="M2.5 3.5a1 1 0 0 1 1-1h7.3l2.7 2.7v7.3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM5 2.5v3.2h5V2.5M4.8 13.5V9.3h6.4v4.2"/>'),
  older: icon('<path d="M9.5 3.5 5 8l4.5 4.5"/>'),
  newer: icon('<path d="M6.5 3.5 11 8l-4.5 4.5"/>'),
  pick: icon('<circle cx="8" cy="8" r="4.5"/><path d="M8 1.5v4M8 10.5v4M1.5 8h4M10.5 8h4"/>'),
  more: icon('<path d="M3.5 8h.01M8 8h.01M12.5 8h.01" stroke-width="2.2"/>'),
};

const button = (action: BarAction, title: string, svg: string) => `<button type="button" data-action="${action}" title="${title}" aria-label="${title}">${svg}</button>`;

const CSS = `
  html, body { height: 100%; margin: 0; padding: 0; }
  body { display: flex; flex-direction: column; overflow: hidden; }
  #root { flex: 1; min-height: 0; height: auto; position: relative; }
  #anamnesis-bar { flex: none; display: flex; align-items: center; gap: 2px; height: 30px; padding: 0 6px; box-sizing: border-box;
    font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border, transparent); user-select: none; }
  #anamnesis-bar button { display: inline-flex; align-items: center; justify-content: center; height: 24px; min-width: 24px; padding: 0 4px; border: 0; border-radius: 4px;
    font: inherit; color: inherit; background: transparent; cursor: pointer; }
  #anamnesis-bar button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  #anamnesis-bar button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #anamnesis-bar button:disabled { opacity: 0.4; cursor: default; }
  #anamnesis-bar button[aria-pressed="true"] { background: var(--vscode-inputOption-activeBackground); color: var(--vscode-inputOption-activeForeground); }
  #anamnesis-bar .switch { gap: 6px; padding: 0 6px; white-space: nowrap; }
  #anamnesis-bar .switch i { position: relative; width: 24px; height: 13px; border-radius: 7px; box-sizing: border-box; border: 1px solid currentColor; opacity: 0.6; }
  #anamnesis-bar .switch i::after { content: ""; position: absolute; top: 2px; left: 2px; width: 7px; height: 7px; border-radius: 50%; background: currentColor; transition: left 0.12s; }
  #anamnesis-bar .switch[aria-checked="true"] i { border-color: transparent; background: var(--vscode-button-background); opacity: 1; }
  #anamnesis-bar .switch[aria-checked="true"] i::after { left: 13px; top: 2px; margin: 0; background: var(--vscode-button-foreground); }
  @media (max-width: 620px) { #anamnesis-bar .switch span { display: none; } }
  #anamnesis-bar .text { padding: 0 8px; white-space: nowrap; }
  #anamnesis-bar .address { flex: 0 1 auto; min-width: 60px; justify-content: flex-start; margin: 0 6px; padding: 0 10px; color: var(--vscode-input-foreground);
    background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
  #anamnesis-bar .address span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #anamnesis-bar .space { flex: 1; }
  #anamnesis-bar .status { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 0; max-width: 45%; padding: 0 6px; color: var(--vscode-descriptionForeground); }
  #anamnesis-bar .status[data-tone="warning"] { color: var(--vscode-editorWarning-foreground); }
  #anamnesis-bar .status[data-tone="error"] { color: var(--vscode-errorForeground); }
  #anamnesis-bar [hidden], #anamnesis-note[hidden] { display: none; }
  #anamnesis-note { position: fixed; inset: 30px 0 0; z-index: 9999; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px;
    font-family: var(--vscode-font-family); font-size: 13px; color: var(--vscode-foreground); background: var(--vscode-editor-background); text-align: center; }
  #anamnesis-note button { padding: 4px 14px; border: 0; border-radius: 2px; font: inherit; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
`;

/** A page may ask for the connection to the IDE only once, so the bar takes it and hands it on to the application. */
const SCRIPT = `
(() => {
  const api = acquireVsCodeApi();
  const post = (message) => api.postMessage({ channel: ${JSON.stringify(BAR_CHANNEL)}, ...message });
  let isStarted = false;
  window.acquireVsCodeApi = () => ({
    postMessage: (message) => api.postMessage(message),
    getState: () => api.getState(),
    setState: (state) => {
      api.setState(state);
      // The application keeps its place for the first time when it is on the screen and listens.
      if (!isStarted) { isStarted = true; post({ action: "started" }); }
    },
  });
  const $ = (id) => document.getElementById("anamnesis-" + id);
  document.addEventListener("click", ({ target }) => {
    const button = target.closest?.("#anamnesis-bar [data-action], #anamnesis-note [data-action]");
    if (button) post({ action: button.dataset.action });
  });
  window.addEventListener("message", ({ data }) => {
    if (data?.channel !== ${JSON.stringify(BAR_CHANNEL)}) return;
    const { id, label, status, tone, version, canOlder, canNewer, isPicking, isAutosave, canSave, note } = data.state;
    $("label").textContent = label;
    $("status").textContent = $("status").title = status;
    $("status").dataset.tone = tone;
    $("version").textContent = version ?? "";
    for (const element of document.querySelectorAll("#anamnesis-bar [data-version]")) element.hidden = !version;
    const button = (action) => document.querySelector('#anamnesis-bar [data-action="' + action + '"]');
    button("older").disabled = !canOlder;
    button("newer").disabled = !canNewer;
    button("autosave").setAttribute("aria-checked", String(isAutosave));
    button("save").hidden = isAutosave;
    button("save").disabled = !canSave;
    button("pick").setAttribute("aria-pressed", String(isPicking));
    $("note").hidden = !note;
    $("note-text").textContent = note ?? "";
    const kept = api.getState();
    if (kept?.id !== id) api.setState({ ...kept, id });
  });
})();`;

export function tabHtml(webview: vscode.Webview, uri: (file: string) => vscode.Uri): string {
  const nonce = getNonce();
  const csp =
    `default-src 'none'; script-src ${webview.cspSource} 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; ` +
    `img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource} data:; media-src blob:; connect-src ${webview.cspSource} data: blob:; worker-src blob:`;
  const bar = `
    <div id="anamnesis-bar" role="toolbar" aria-label="Diagram">
      ${button("reload", "Reload diagram: read the stored diagram again", BUTTONS.reload)}
      ${button("reload-app", "Reload app: build the whole page anew", BUTTONS.window)}
      <button type="button" class="switch" role="switch" aria-checked="true" aria-label="Autosave" data-action="autosave" title="Autosave: on, every change is stored in Anamnesis by itself. Off, changes wait for Save"><i></i><span>Autosave</span></button>
      ${button("save", "Save the diagram in Anamnesis", BUTTONS.save)}
      ${button("older", "Earlier version", BUTTONS.older)}
      ${button("newer", "Later version", BUTTONS.newer)}
      <button type="button" class="address" data-action="copy" title="Copy a reference to this diagram for AI"><span id="anamnesis-label"></span></button>
      ${button("pick", "Pick element: click a shape or line to copy its reference and XPath for AI", BUTTONS.pick)}
      <span id="anamnesis-version" class="text" data-version hidden></span>
      <button type="button" class="text" data-action="restore" data-version hidden title="Make this version the newest one. The others are kept">Restore</button>
      <button type="button" class="text" data-action="newest" data-version hidden>Back to newest</button>
      <span class="space"></span>
      <span id="anamnesis-status" class="status" role="status"></span>
      ${button("more", "More actions", BUTTONS.more)}
    </div>
    <div id="anamnesis-note" role="alert" hidden><span id="anamnesis-note-text"></span><button type="button" data-action="retry">Try again</button></div>
    <script nonce="${nonce}">${SCRIPT}</script>`;
  return fs
    .readFileSync(path.join(appFolder(), "index.html"), "utf-8")
    .replace(/(href|src)="\.\/([^"]+)"/g, (_all, name, file) => `${name}="${uri(file)}"`)
    .replace(/<head>/, () => `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace(/<\/head>/, () => `<style>${CSS}</style></head>`)
    .replace(/<body>/, () => `<body>${bar}`);
}
