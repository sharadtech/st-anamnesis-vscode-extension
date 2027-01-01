import { getNonce } from "../aiContextPanel";
import { ICONS } from "../icons";

/**
 * The page of the accordion "AI Diagrams". It looks and behaves like a tree of the IDE. It is a page of our own because
 * the IDE lets an extension neither edit a name inside of a tree nor put a text box into one.
 */

/** A row is named `diagram:<id>` or `project:<key>`. */
export interface DiagramLine {
  id: string;
  diagramId: string;
  name: string;
  detail: string;
  tooltip: string;
  /** It waits on this machine for the cloud. */
  isLocal: boolean;
}

export interface ProjectLine {
  id: string;
  name: string;
  detail: string;
  tooltip: string;
  diagrams: DiagramLine[];
}

export interface MessageLine {
  icon: "info" | "error" | "filter";
  text: string;
  detail: string;
  /** What a click copies. */
  example?: string;
}

export interface ListState {
  projects: ProjectLine[];
  messages: MessageLine[];
  filter: string;
}

export type ToList =
  | ({ type: "state" } & ListState)
  /** Selects a row, or begins to edit its name, as soon as it is there. */
  | { type: "select" | "edit"; id: string }
  | { type: "find" }
  | { type: "collapse" };

/** What a menu of the list gives to a command, and the list itself as well. */
export type RowTarget = { diagramId: string } | { projectName: string };

export type FromList =
  | { type: "ready" }
  | { type: "command"; command: "open" | "copy" | "delete" | "new" | "example"; target?: RowTarget }
  | { type: "rename"; id: string; name: string }
  | { type: "filter"; text: string };

const CSS = `
  html, body { height: 100%; }
  body { margin: 0; padding: 0; display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground); user-select: none; }
  #find { flex: none; display: flex; gap: 2px; padding: 4px 8px; }
  #find[hidden] { display: none; }
  #tree { flex: 1; min-height: 0; overflow: auto; }
  input { min-width: 0; flex: 1; box-sizing: border-box; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, transparent)); }
  input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #find input { height: 24px; padding: 2px 6px; }
  .row { position: relative; display: flex; align-items: center; height: 22px; padding: 0 8px 0 4px; white-space: nowrap; cursor: pointer; outline: none; }
  .row.diagram { padding-left: 24px; }
  .row.message { padding-left: 20px; cursor: default; }
  .row.message.example { cursor: pointer; }
  .row:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-list-hoverForeground, inherit); }
  .row[aria-selected="true"] { background: var(--vscode-list-inactiveSelectionBackground); color: var(--vscode-list-inactiveSelectionForeground, inherit); }
  #tree:focus-within .row[aria-selected="true"] { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground, inherit); }
  .row:focus-visible { outline: 1px solid var(--vscode-list-focusOutline, var(--vscode-focusBorder)); outline-offset: -1px; }
  .twistie { flex: none; width: 16px; height: 16px; transition: none; }
  .row[aria-expanded="true"] .twistie { transform: rotate(90deg); }
  .icon { flex: none; width: 16px; height: 16px; margin-right: 6px; }
  .name { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
  .detail { flex: 1 1 0; min-width: 0; margin-left: 8px; font-size: 0.9em; opacity: 0.7; overflow: hidden; text-overflow: ellipsis; }
  .row.message .icon.error { color: var(--vscode-errorForeground); }
  .actions { flex: none; display: none; gap: 2px; margin-left: 4px; }
  .row:hover .actions, .row:focus-within .actions, .row[aria-selected="true"] .actions { display: flex; }
  button { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 2px; border: 0; border-radius: 4px; color: inherit; background: transparent; cursor: pointer; }
  button:hover { background: var(--vscode-toolbar-hoverBackground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .row.editing { cursor: default; }
  .row.editing input { height: 20px; padding: 0 3px; user-select: text; }
  .row.editing input[aria-invalid="true"] { outline-color: var(--vscode-inputValidation-errorBorder); }
  .problem { position: absolute; z-index: 1; left: 24px; right: 8px; top: 21px; padding: 3px 6px; white-space: normal; font-size: 12px; color: var(--vscode-inputValidation-errorForeground, var(--vscode-foreground));
    background: var(--vscode-inputValidation-errorBackground, var(--vscode-editorWidget-background)); border: 1px solid var(--vscode-inputValidation-errorBorder); }
`;

const SCRIPT = `
(() => {
  const ICONS = ${JSON.stringify(Object.fromEntries((["add", "chevron", "copy", "desktop", "diagram", "edit", "error", "filter", "folder", "info", "remove"] as const).map((name) => [name, ICONS[name]])))};
  const api = acquireVsCodeApi();
  const post = (message) => api.postMessage(message);
  const tree = document.getElementById("tree");
  const find = document.getElementById("find");
  const box = find.querySelector("input");
  const kept = api.getState() ?? {};
  /** Projects that the user closed. While a filter is on all are open at first, and closing one is not kept. */
  const closed = new Set(kept.closed);
  const closedInFilter = new Set();
  let selected = kept.selected;
  let state = { projects: [], messages: [], filter: "" };
  let isLoaded = false;
  /** The row that is to be selected or edited, when it is not in the list yet. */
  let wanted;
  let editing;
  let filterTimer;

  const closedNow = () => (state.filter ? closedInFilter : closed);
  const keep = () => api.setState({ closed: [...closed], selected });
  const rows = () => [...tree.querySelectorAll(".row[data-id]")];
  const rowOf = (id) => rows().find((row) => row.dataset.id === id);
  const lineOf = (id) => state.projects.flatMap((project) => [project, ...project.diagrams]).find((line) => line.id === id);
  const projectOf = (id) => state.projects.find((project) => project.id === id || project.diagrams.some((diagram) => diagram.id === id));
  const targetOf = (line) => (line.diagrams ? { projectName: line.name } : { diagramId: line.diagramId });

  const element = (tag, className, text) => {
    const made = document.createElement(tag);
    if (className) made.className = className;
    if (text !== undefined) made.textContent = text;
    return made;
  };
  const icon = (name, className) => {
    const made = element("span", className);
    made.innerHTML = ICONS[name];
    return made;
  };
  const action = (name, title, run) => {
    const button = element("button");
    button.type = "button";
    button.tabIndex = -1;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.innerHTML = ICONS[name];
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      // The second click of a double click would do it twice.
      if (event.detail < 2) run();
    });
    return button;
  };

  function select(id, isFocused) {
    selected = id;
    keep();
    for (const row of rows()) {
      const isIt = row.dataset.id === id;
      row.setAttribute("aria-selected", String(isIt));
      row.tabIndex = isIt ? 0 : -1;
      if (isIt && isFocused) row.focus();
      if (isIt) row.scrollIntoView({ block: "nearest" });
    }
  }

  function toggle(id, isOpen) {
    const set = closedNow();
    if (isOpen ?? set.has(id)) set.delete(id);
    else set.add(id);
    keep();
    render();
  }

  const open = (line) => (line.diagrams ? toggle(line.id) : post({ type: "command", command: "open", target: targetOf(line) }));

  function rowFor(line) {
    const isProject = Boolean(line.diagrams);
    const target = targetOf(line);
    const row = element("div", "row " + (isProject ? "project" : "diagram"));
    row.dataset.id = line.id;
    row.title = line.tooltip;
    row.setAttribute("role", "treeitem");
    row.setAttribute("aria-level", isProject ? "1" : "2");
    row.setAttribute("aria-label", line.name + ", " + line.detail);
    if (isProject) {
      row.setAttribute("aria-expanded", String(!closedNow().has(line.id)));
      row.append(icon("chevron", "twistie"));
    }
    row.dataset.vscodeContext = JSON.stringify({ webviewSection: isProject ? "diagramProject" : "diagram", preventDefaultContextMenuItems: true, ...target });
    const actions = element("span", "actions");
    const command = (name) => () => post({ type: "command", command: name, target });
    if (isProject) actions.append(action("add", "New Diagram", command("new")), action("edit", "Rename (F2)", () => edit(line.id)));
    else actions.append(action("edit", "Rename (F2)", () => edit(line.id)), action("copy", "Copy Diagram Name for AI", command("copy")), action("remove", "Delete Diagram", command("delete")));
    row.append(icon(isProject ? "folder" : line.isLocal ? "desktop" : "diagram", "icon"), element("span", "name", line.name), element("span", "detail", line.detail), actions);
    row.addEventListener("click", () => {
      if (editing?.id === line.id) return;
      select(line.id, true);
      open(line);
    });
    row.addEventListener("contextmenu", () => editing?.id !== line.id && select(line.id, true));
    return row;
  }

  function rowForMessage({ icon: name, text, detail, example }) {
    const row = element("div", "row message" + (example ? " example" : ""));
    row.title = example ? "Click to copy: " + example : [text, detail].filter(Boolean).join("\\n");
    row.append(icon(name, "icon " + name), element("span", "name", text), element("span", "detail", detail));
    if (example) row.addEventListener("click", () => post({ type: "command", command: "example" }));
    return row;
  }

  function render() {
    if (editing) return; // the end of it does this
    const hadFocus = tree.contains(document.activeElement);
    const top = tree.scrollTop;
    tree.replaceChildren(
      ...state.projects.flatMap((project) => [rowFor(project), ...(closedNow().has(project.id) ? [] : project.diagrams.map(rowFor))]),
      ...state.messages.map(rowForMessage)
    );
    tree.scrollTop = top;
    for (const row of rows()) {
      row.setAttribute("aria-selected", String(row.dataset.id === selected));
      row.tabIndex = -1;
    }
    const inTurn = rowOf(selected) ?? rows()[0];
    if (inTurn) inTurn.tabIndex = 0;
    if (hadFocus) inTurn?.focus({ preventScroll: true });
    reach();
  }

  function reach() {
    if (!wanted || !lineOf(wanted.id)) return;
    const { id, isEdit } = wanted;
    wanted = undefined;
    const project = projectOf(id);
    if (project.id !== id && closedNow().has(project.id)) toggle(project.id, true);
    select(id, false);
    if (isEdit) edit(id);
  }

  // ---------------------------------------------------------------- names

  function problemOf(line, name) {
    if (!name) return "Type a name.";
    const siblings = line.diagrams ? state.projects : projectOf(line.id)?.diagrams ?? [];
    const other = siblings.find((one) => one.id !== line.id && one.name.trim().toLowerCase() === name.toLowerCase());
    return other && (line.diagrams ? 'There is already a project "' : 'This project already has a diagram "') + other.name + '".';
  }

  function edit(id) {
    if (editing) editing.end(true);
    const line = lineOf(id);
    const row = rowOf(id);
    if (!line || !row) return;
    select(id, false);
    const input = element("input");
    input.value = line.name;
    input.maxLength = 200;
    input.spellcheck = false;
    input.setAttribute("aria-label", "Name. Press Enter to confirm or Escape to cancel.");
    const problem = element("div", "problem");
    problem.setAttribute("role", "alert");
    const check = () => {
      const text = problemOf(line, input.value.trim());
      problem.textContent = text ?? "";
      problem.hidden = !text;
      input.setAttribute("aria-invalid", String(Boolean(text)));
      return !text;
    };
    const end = (isKept, isByKey) => {
      if (!editing) return;
      const name = input.value.trim();
      const isGood = check();
      if (isKept && isByKey && !isGood) return;
      editing = undefined;
      if (isKept && isGood && name !== line.name) {
        const shown = lineOf(id);
        if (shown) shown.name = name;
        post({ type: "rename", id, name });
      }
      render();
      if (isByKey) rowOf(id)?.focus();
    };
    editing = { id, end };
    input.addEventListener("input", check);
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
      event.preventDefault();
      end(event.key === "Enter", true);
    });
    input.addEventListener("blur", () => end(true));
    row.classList.add("editing");
    row.removeAttribute("title");
    row.querySelector(".name").remove();
    row.querySelector(".detail").remove();
    row.querySelector(".actions").remove();
    row.append(input, problem);
    problem.hidden = true;
    input.focus();
    input.select();
  }

  // ---------------------------------------------------------------- keys

  tree.addEventListener("keydown", (event) => {
    if (editing || event.metaKey && event.key !== "Backspace" || event.ctrlKey || event.altKey) return;
    const row = event.target.closest(".row[data-id]");
    const line = row && lineOf(row.dataset.id);
    if (!line) return;
    const all = rows();
    const at = all.indexOf(row);
    const go = (to) => to && select(to.dataset.id, true);
    const isOpen = line.diagrams && !closedNow().has(line.id);
    const act = {
      ArrowDown: () => go(all[at + 1]),
      ArrowUp: () => go(all[at - 1]),
      Home: () => go(all[0]),
      End: () => go(all.at(-1)),
      ArrowRight: () => (isOpen ? line.diagrams.length && go(all[at + 1]) : line.diagrams && toggle(line.id, true)),
      ArrowLeft: () => (isOpen ? toggle(line.id, false) : go(rowOf(projectOf(line.id)?.id))),
      Enter: () => open(line),
      " ": () => open(line),
      F2: () => edit(line.id),
      Delete: () => post({ type: "command", command: "delete", target: targetOf(line) }),
      Backspace: () => event.metaKey && post({ type: "command", command: "delete", target: targetOf(line) }),
    }[event.key];
    if (!act) return;
    event.preventDefault();
    act();
  });

  // ---------------------------------------------------------------- filter

  const sendFilter = () => {
    clearTimeout(filterTimer);
    post({ type: "filter", text: box.value });
  };
  const closeFilter = () => {
    box.value = "";
    sendFilter();
    find.hidden = true;
  };
  box.addEventListener("input", () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(sendFilter, 150);
  });
  box.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeFilter();
    else if (event.key === "Enter" || event.key === "ArrowDown") select((rowOf(selected) ?? rows()[0])?.dataset.id, true);
    else return;
    event.preventDefault();
  });
  find.querySelector("button").addEventListener("click", closeFilter);

  // ---------------------------------------------------------------- messages

  window.addEventListener("message", ({ data }) => {
    if (data?.type === "state") {
      if (data.filter !== state.filter) closedInFilter.clear();
      state = data;
      if (document.activeElement !== box && box.value !== data.filter) box.value = data.filter;
      if (!isLoaded || (!data.filter && document.activeElement !== box)) find.hidden = !data.filter;
      isLoaded = true;
      render();
    } else if (data?.type === "select" || data?.type === "edit") {
      wanted = { id: data.id, isEdit: data.type === "edit" };
      if (!editing) reach();
    } else if (data?.type === "collapse") {
      for (const { id } of state.projects) closedNow().add(id);
      keep();
      render();
    } else if (data?.type === "find") {
      find.hidden = false;
      box.focus();
      box.select();
    }
  });
  post({ type: "ready" });
})();`;

export function listHtml(): string {
  const nonce = getNonce();
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI Diagrams</title>
<style>${CSS}</style></head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<div id="find" role="search" hidden><input type="text" spellcheck="false" placeholder="Filter projects and diagrams" aria-label="Filter projects and diagrams"><button type="button" title="Close and clear the filter (Escape)" aria-label="Close and clear the filter">${ICONS.close}</button></div>
<div id="tree" role="tree" aria-label="AI Diagrams"></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}
