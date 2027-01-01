import * as path from "path";
import * as vscode from "vscode";
import { relativeTime } from "../aiContextVersions";
import {
  diagramConflictOf,
  DiagramRow,
  diagramsSupported,
  DiagramVersionMeta,
  fetchDiagram,
  fetchDiagrams,
  fetchDiagramVersion,
  fetchDiagramVersions,
  isLocalId,
  resetDiagramSupport,
} from "../api";
import { getCredentialsMcpInfo, getGatewayIdentity } from "../credentialsMcpServer";
import { getModeState } from "../mode";
import { TreeFilter } from "../treeFilter";
import { filtered, localSuffix } from "../treeItems";
import { DiagramLine, FromList, listHtml, ListState, MessageLine, ProjectLine, ToList } from "./diagramList";
import { activeTab, DIAGRAM_VIEW, diagramSerializer, openDiagram } from "./diagramPanel";
import {
  addDiagram,
  fetchShown,
  flushTab,
  isOpenHere,
  onDiagramEvent,
  onDiagramSetting,
  onUnsaved,
  readDraft,
  referenceOf,
  removeDiagram,
  renameDiagram,
  restoreRevision,
  uploadDrafts,
  watchDiagrams,
} from "./diagramStore";
import { diagramAppVersion, engine, explain } from "./engine";
import { createPreview } from "./previewPage";
import { forgetProject, keepProject, projectFolders, projectKey, PROJECTS_KEY, renameFolder } from "./projectFolders";
import { askNewProject } from "./projectPanel";
import { pullDiagramSettings, resetDiagramSettingsSync, syncDiagramSettings, watchDiagramSettings } from "./settingsSync";

/** The accordion "AI Diagrams" of the sidebar, and the commands for diagrams. */

const VIEW = "anamnesis.aiDiagrams";
const VERSION_SCHEME = "anamnesis-diagram";
export const DIAGRAM_EXAMPLE = "Use Anamnesis to draw the architecture of this project";

const UNTITLED = "Untitled";
const MAX_NAME = 200;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const authorOf = (source?: string) => (source === "mcp" ? "AI" : source === "restore" ? "restored" : "you");
const labelOf = (row: Pick<DiagramRow, "projectName" | "name">) => `${row.projectName} / ${row.name}`;
const fileNameOf = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "diagram";

function lineOf(row: DiagramRow): DiagramLine {
  return {
    id: diagramLine(row._id),
    diagramId: row._id,
    name: row.name,
    detail: detailsOf(row),
    tooltip: [
      labelOf(row),
      `${plural(row.pages, "page")} · ${plural(row.shapes, "shape")} · ${plural(row.lines, "line")} · revision ${row.revision}`,
      row.updatedAt && `Changed ${new Date(row.updatedAt).toLocaleString()} by ${authorOf(row.updatedSource)}`,
      row.appVersion && `Diagram app ${row.appVersion}`,
    ]
      .filter(Boolean)
      .join("\n"),
    isLocal: isLocalId(row._id),
  };
}

const diagramLine = (id: string) => `diagram:${id}`;
const projectLine = (name: string) => `project:${projectKey(name)}`;
const compareNames = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

function detailsOf(row: DiagramRow): string {
  const draft = isOpenHere(row._id) ? undefined : readDraft(row._id);
  const waiting = draft ? (draft.isHeld ? " · changes not saved" : " · changes not uploaded yet") : localSuffix(row._id);
  return `${plural(row.pages, "page")} · ${[authorOf(row.updatedSource), relativeTime(row.updatedAt)].filter(Boolean).join(", ")}${waiting}`;
}

/** The folders of the user with their diagrams, by name. A diagram that an agent put into another project brings that one. */
function projectsOf(folders: string[], rows: DiagramRow[]): ProjectLine[] {
  const projects = new Map(folders.map((name) => [projectKey(name), { name, rows: [] as DiagramRow[] }]));
  for (const row of rows) {
    const key = projectKey(row.projectName);
    const project = projects.get(key) ?? { name: row.projectName, rows: [] };
    project.rows.push(row);
    projects.set(key, project);
  }
  return [...projects.values()]
    .sort((a, b) => compareNames(a.name, b.name))
    .map(({ name, rows: own }) => {
      const detail = own.length ? plural(own.length, "diagram") : "empty";
      return { id: projectLine(name), name, detail, tooltip: `${name}: ${detail}`, diagrams: own.sort((a, b) => compareNames(a.name, b.name)).map(lineOf) };
    });
}

/** The accordion. Its page is in diagramList.ts. */
export class DiagramsView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private isReady = false;
  private waiting: ToList[] = [];
  private lastLoad = 0;

  constructor(
    readonly filter: TreeFilter,
    private readonly rename: (id: string, name: string) => Promise<void>
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.isReady = false;
    this.filter.attach(view, VIEW);
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.onDidReceiveMessage((message: FromList) => void this.receive(message));
    // Shows what other machines did, and how long ago the changes were.
    view.onDidChangeVisibility(() => {
      if (!view.visible) return;
      pullDiagramSettings();
      this.refresh();
    });
    view.webview.html = listHtml();
  }

  refresh(): void {
    if (this.isReady) void this.show();
  }

  /** Selects a row. One that the filter hides, or that is new, is shown too. */
  async reveal(id: string, type: "select" | "edit" = "select"): Promise<void> {
    if (this.filter.active && !(await this.load()).projects.some((project) => project.id === id || project.diagrams.some((diagram) => diagram.id === id))) this.filter.clear();
    this.send({ type, id });
  }

  async edit(id: string): Promise<void> {
    await this.focus();
    await this.reveal(id, "edit");
  }

  async focus(): Promise<void> {
    await vscode.commands.executeCommand(`${VIEW}.focus`);
  }

  async find(): Promise<void> {
    await this.focus();
    this.send({ type: "find" });
  }

  collapse(): void {
    this.send({ type: "collapse" });
  }

  private send(message: ToList): void {
    if (this.isReady) void this.view?.webview.postMessage(message);
    else this.waiting.push(message);
  }

  private async show(): Promise<void> {
    const load = ++this.lastLoad;
    const state = await this.load();
    if (load === this.lastLoad) this.send({ type: "state", ...state });
  }

  async load(): Promise<ListState> {
    const filter = this.filter.active ? this.filter.text.trim() : "";
    const message = (icon: MessageLine["icon"], text: string, detail = "", example?: string): ListState => ({ projects: [], messages: [{ icon, text, detail, example }], filter });
    try {
      const rows = await fetchDiagrams();
      const folders = projectFolders();
      // A word of the filter may be in the name of the project or in what stands beside a diagram.
      const projects = projectsOf(
        folders.filter((name) => this.filter.matches(name)),
        filtered(this.filter, rows, (row) => [labelOf(row), detailsOf(row)])
      );
      const state: ListState =
        !rows.length && !folders.length
          ? message("info", "No diagrams yet", `Press + for a project, or ask your AI chat: "${DIAGRAM_EXAMPLE}"`, DIAGRAM_EXAMPLE)
          : projects.length
            ? { projects, messages: [], filter }
            : message("filter", this.filter.noMatchText());
      if (!diagramsSupported()) state.messages.push({ icon: "info", text: "Kept on this machine", detail: "Anamnesis Cloud does not store diagrams yet. They are uploaded when it does." });
      return state;
    } catch (err) {
      return message("error", "Could not load diagrams", err instanceof Error ? err.message : String(err));
    }
  }

  private async receive(message: FromList): Promise<void> {
    if (message.type === "ready") {
      this.isReady = true;
      await this.show();
      for (const one of this.waiting.splice(0)) this.send(one);
    } else if (message.type === "command") {
      await vscode.commands.executeCommand(LIST_COMMANDS[message.command], message.target);
    } else if (message.type === "filter") {
      this.filter.set(message.text);
    } else if (message.type === "rename") {
      await this.rename(message.id, message.name.trim());
      this.refresh();
    }
  }
}

const LIST_COMMANDS = {
  open: "anamnesis.openDiagram",
  copy: "anamnesis.copyDiagramName",
  delete: "anamnesis.deleteDiagram",
  new: "anamnesis.newDiagram",
  example: "anamnesis.copyDiagramExample",
};

// ---------------------------------------------------------------- questions to the user

/** The diagram of a row, of the tab in front, or one that the user picks. */
async function targetOf(item: unknown): Promise<DiagramRow | undefined> {
  const { diagramId } = (item ?? {}) as { diagramId?: unknown };
  const tab = activeTab();
  if (!diagramId && tab?.stored) return tab.stored;
  const rows = await fetchDiagrams();
  if (diagramId) {
    const row = rows.find(({ _id }) => _id === diagramId);
    if (!row) throw new Error("this diagram does not exist any more.");
    return row;
  }
  if (!rows.length) {
    void vscode.window.showInformationMessage("Anamnesis: there are no diagrams yet.");
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    rows.map((row) => ({ label: labelOf(row), description: relativeTime(row.updatedAt), row })),
    { placeHolder: "Which diagram?" }
  );
  return picked?.row;
}

const projectOf = (item: unknown): string | undefined => {
  const { projectName } = (item ?? {}) as { projectName?: unknown };
  return typeof projectName === "string" ? projectName : undefined;
};

/** The names of the projects in the list. */
const projectNames = async (): Promise<string[]> => projectsOf(projectFolders(), await fetchDiagrams()).map(({ name }) => name);

async function problemOfProject(name: string): Promise<string | undefined> {
  if (!name) return "Type a name for the project.";
  if (name.length > MAX_NAME) return `A name has at most ${MAX_NAME} characters.`;
  const taken = (await projectNames()).find((one) => projectKey(one) === projectKey(name));
  return taken && `There is already a project "${taken}".`;
}

/** Asks for a name in a tab, and adds the project to the list. */
async function newProject(): Promise<string | undefined> {
  const name = await askNewProject(problemOfProject);
  if (name) keepProject(name);
  return name;
}

/** A project of the list, or a new one. */
async function askProject(title: string, current?: string): Promise<string | undefined> {
  const names = (await projectNames()).filter((name) => current === undefined || projectKey(name) !== projectKey(current));
  if (!names.length) return newProject();
  const other = "$(new-folder) New project…";
  const picked = await vscode.window.showQuickPick([...names, other], { title, placeHolder: "Project" });
  return picked === other ? newProject() : picked;
}

async function pickVersion(row: DiagramRow, placeHolder: string): Promise<DiagramVersionMeta | undefined> {
  const { versions } = await fetchDiagramVersions(row._id);
  const earlier = versions.filter(({ revision }) => revision !== row.revision);
  if (!earlier.length) {
    void vscode.window.showInformationMessage(`Anamnesis: no earlier version of "${row.name}" is kept.`);
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    earlier.map((version) => ({
      label: `Revision ${version.revision}`,
      description: [authorOf(version.source), relativeTime(version.createdAt), plural(version.shapes, "shape")].filter(Boolean).join(" · "),
      detail: version.changeSummary || undefined,
      version,
    })),
    { title: labelOf(row), placeHolder }
  );
  return picked?.version;
}

// ---------------------------------------------------------------- commands

/** Stores a new diagram and opens it. When the name is taken, it gets a number: `nameOf(0)` is the name without one. */
async function addAndOpen(projectName: string, nameOf: (n: number) => string, documentOf: (name: string) => string): Promise<string> {
  const own = (await fetchDiagrams()).filter((row) => projectKey(row.projectName) === projectKey(projectName));
  const taken = new Set(own.map((row) => row.name.toLowerCase()));
  for (let n = 0; ; n++) {
    const name = nameOf(n);
    if (taken.has(name.toLowerCase())) continue;
    try {
      const { _id } = await addDiagram({ projectName, name, document: documentOf(name), source: "ide" });
      openDiagram(_id);
      return diagramLine(_id);
    } catch (err) {
      // Another window or an agent took the name meanwhile.
      if (diagramConflictOf(err)?.reason !== "name" || n > 1_000) throw err;
    }
  }
}

/** "Login", "Login 2", "Login 3" */
const numbered = (name: string) => (n: number) => (n ? `${name.slice(0, MAX_NAME - 5)} ${n + 1}` : name.slice(0, MAX_NAME));

/** In the project of a row, of the diagram in front, or in one that the user chooses. The name is changed in the tab or in the list. */
async function newDiagram(item: unknown): Promise<string | undefined> {
  const project = projectOf(item) ?? activeTab()?.stored?.projectName ?? (await askProject("New diagram"));
  return project && addAndOpen(project, (n) => (n ? `${UNTITLED}-${n}` : UNTITLED), (name) => engine().createEmpty(name).document);
}

async function importDiagram(item: unknown): Promise<string | undefined> {
  const [file] = (await vscode.window.showOpenDialog({ title: "Import a diagram", filters: { "Diagrams (JSON, Markdown)": ["json", "md"], "All files": ["*"] } })) ?? [];
  if (!file) return;
  const contents = Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf-8");
  const fileName = path.basename(file.fsPath);
  const { document, summary } = engine().openFile(contents, fileName);
  const project = projectOf(item) ?? (await askProject(`Import ${fileName}`));
  const original = summary.name.trim() || fileName.replace(/(\.arc)?\.\w+$/, "");
  return project && addAndOpen(project, numbered(original), (name) => (name === summary.name ? document : engine().rename(document, name)));
}

async function move(row: DiagramRow): Promise<void> {
  const projectName = await askProject(`Move "${row.name}" to another project`, row.projectName);
  if (!projectName) return;
  await renameDiagram(row._id, { projectName });
  keepProject(row.projectName);
}

async function duplicate(row: DiagramRow): Promise<string> {
  const { document } = await fetchShown(row._id);
  return addAndOpen(row.projectName, numbered(`${row.name.slice(0, MAX_NAME - 10)} copy`), (name) => engine().rename(document, name));
}

/** Without the cloud only a part of the diagrams is known, and the rest would stay behind in the old project. */
function requireAllDiagrams(): void {
  if (getModeState().reason === "unreachable") throw new Error("Anamnesis Cloud cannot be reached at the moment, so projects cannot be renamed or deleted.");
}

const diagramsOf = async (projectName: string): Promise<DiagramRow[]> => (await fetchDiagrams()).filter((row) => projectKey(row.projectName) === projectKey(projectName));

async function renameProject(from: string, to: string): Promise<void> {
  requireAllDiagrams();
  const problem = projectKey(from) === projectKey(to) ? undefined : await problemOfProject(to);
  if (problem) throw new Error(problem);
  for (const row of await diagramsOf(from)) await renameDiagram(row._id, { projectName: to });
  renameFolder(from, to);
}

async function removeProject(item: unknown): Promise<void> {
  const name = projectOf(item) ?? (await vscode.window.showQuickPick(await projectNames(), { title: "Delete a project", placeHolder: "Project" }));
  if (!name) return;
  requireAllDiagrams();
  const rows = await diagramsOf(name);
  const text = rows.length ? `Delete the project "${name}" with ${plural(rows.length, "diagram")} and all of their versions?` : `Delete the project "${name}"?`;
  if ((await vscode.window.showWarningMessage(text, { modal: true }, "Delete")) !== "Delete") return;
  for (const row of rows) await removeDiagram(row._id);
  forgetProject(name);
}

async function remove(row: DiagramRow): Promise<void> {
  const answer = await vscode.window.showWarningMessage(`Delete the diagram "${labelOf(row)}" and all of its versions?`, { modal: true }, "Delete");
  if (answer !== "Delete") return;
  await removeDiagram(row._id);
  keepProject(row.projectName);
}

async function exportDiagram(row: DiagramRow): Promise<void> {
  const { document } = await fetchShown(row._id);
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const kind = await vscode.window.showQuickPick(
    [
      { label: "Markdown", description: "The diagram as text. It can be imported again", extension: "arc.md" },
      { label: "JSON", description: "Everything, also pictures", extension: "json" },
    ],
    { title: `Export ${labelOf(row)}`, placeHolder: "Pictures, PDF and video: Export in the menu of the open diagram" }
  );
  if (!kind) return;
  const name = `${fileNameOf(row.name)}.${kind.extension}`;
  const target = await vscode.window.showSaveDialog({ defaultUri: folder ? vscode.Uri.joinPath(folder, name) : vscode.Uri.file(name), filters: { [kind.label]: [kind.extension.split(".").pop()!] } });
  if (!target) return;
  const text = kind.extension === "json" ? document : engine().toText(document, { detail: "full", isMarkdown: true });
  await vscode.workspace.fs.writeFile(target, Buffer.from(text, "utf-8"));
  void vscode.window.showInformationMessage(`Anamnesis: exported ${path.basename(target.fsPath)}.`);
}

const versionUri = (row: DiagramRow, revision: number) =>
  vscode.Uri.from({ scheme: VERSION_SCHEME, path: `/${fileNameOf(labelOf(row))} revision ${revision}.txt`, query: new URLSearchParams({ id: row._id, revision: String(revision) }).toString() });

async function compare(row: DiagramRow): Promise<void> {
  await flushTab(row._id);
  const newest = await fetchDiagram(row._id);
  const version = await pickVersion(newest, "Compare the newest state with");
  if (!version) return;
  await vscode.commands.executeCommand("vscode.diff", versionUri(newest, version.revision), versionUri(newest, newest.revision), `${newest.name}: revision ${version.revision} ↔ ${newest.revision}`, { preview: false });
}

async function restore(row: DiagramRow): Promise<void> {
  await flushTab(row._id);
  const version = await pickVersion(await fetchDiagram(row._id), "Which version shall be the newest again?");
  if (!version) return;
  await restoreRevision(row._id, version.revision);
  void vscode.window.showInformationMessage(`Anamnesis: "${row.name}" is as it was in revision ${version.revision}. The state before is kept as a version.`);
}

async function copyReference(row: DiagramRow): Promise<void> {
  await vscode.env.clipboard.writeText(referenceOf(row));
  void vscode.window.setStatusBarMessage(`Copied a reference to "${row.name}" for AI`, 3_000);
}

async function openPreview(row: DiagramRow): Promise<void> {
  const gateway = getCredentialsMcpInfo();
  if (!gateway) throw new Error("the MCP gateway of this window is not running.");
  const { document, revision, projectName } = await fetchShown(row._id);
  await vscode.env.openExternal(vscode.Uri.parse(createPreview(gateway.port, { document, elements: [], info: { id: row._id, project: projectName, revision } })));
}

/** The menu "More" of a tab. */
async function moreActions(): Promise<void> {
  const tab = activeTab();
  const row = tab?.stored;
  if (!tab || !row) return;
  const act = (label: string, run: () => Promise<unknown> | Thenable<unknown>) => ({ label, run });
  const picked = await vscode.window.showQuickPick(
    [
      act("$(copy) Copy reference for AI", () => copyReference(row)),
      act("$(list-flat) Copy as text", async () => vscode.env.clipboard.writeText(engine().toText(tab.document ?? "", { isMarkdown: true }))),
      act("$(diff) Compare with an earlier version…", () => compare(row)),
      act("$(discard) Restore an earlier version…", () => restore(row)),
      act("$(folder) Move to another project…", () => move(row)),
      act("$(files) Duplicate", () => duplicate(row)),
      act("$(globe) Open preview in browser", () => openPreview(row)),
      act("$(refresh) Reload app", () => tab.reloadApp()),
      act("$(tools) Open Developer Tools", () => vscode.commands.executeCommand("workbench.action.webview.openDeveloperTools")),
    ],
    { title: labelOf(row), placeHolder: "Copy XPath and Copy for AI of a single shape: right-click it in the diagram" }
  );
  await picked?.run();
}

// ---------------------------------------------------------------- registration

export interface DiagramsPart {
  refresh(): void;
  /** The cloud can be reached: stores what was changed without a connection, and joins the settings. */
  connected(): void;
  /** The settings changed, so the server can be another one. */
  reset(): void;
}

export function registerDiagrams(context: vscode.ExtensionContext): DiagramsPart {
  const filter = new TreeFilter(context.globalState, "aiDiagrams", "diagrams", () => view.refresh());
  const explainToUser = (err: unknown) => {
    const conflict = diagramConflictOf(err);
    const text = conflict?.reason === "name" ? `"${conflict.projectName}" already has a diagram "${conflict.name}".` : explain(err);
    void vscode.window.showErrorMessage(`Anamnesis: ${text}`);
  };
  /** The user typed another name in the list. */
  const rename = async (line: string, name: string) => {
    try {
      const [kind, id] = [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)];
      if (kind === "diagram") return await renameDiagram(id, { name });
      const from = (await projectNames()).find((one) => projectKey(one) === id);
      if (!from) return;
      await renameProject(from, name);
      await view.reveal(projectLine(name));
    } catch (err) {
      explainToUser(err);
    }
  };
  const view = new DiagramsView(filter, rename);

  const command = (id: string, run: (item: unknown) => unknown) =>
    vscode.commands.registerCommand(`anamnesis.${id}`, async (item?: unknown) => {
      try {
        await run(item);
      } catch (err) {
        explainToUser(err);
      }
    });
  /** Shows what the command made, when the list can be seen. */
  const making = (id: string, run: (item: unknown) => Promise<string | undefined>) =>
    command(id, async (item) => {
      const made = await run(item);
      if (made) await view.reveal(made);
    });
  const rowCommand = (id: string, run: (row: DiagramRow) => unknown) =>
    command(id, async (item) => {
      const row = await targetOf(item);
      if (row) await run(row);
    });

  let refreshTimer: NodeJS.Timeout | undefined;
  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => view.refresh(), 200);
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW, view, { webviewOptions: { retainContextWhenHidden: true } }),
    onDiagramEvent(refreshSoon),
    onDiagramSetting((key) => key === PROJECTS_KEY && refreshSoon()),
    onUnsaved(refreshSoon),
    watchDiagramSettings(),
    watchDiagrams({ app: getGatewayIdentity().app, isFocused: () => vscode.window.state.focused, show: ({ id, elements }) => void openDiagram(id, { elements, isByAgent: true }) }),
    vscode.window.registerWebviewPanelSerializer(DIAGRAM_VIEW, diagramSerializer),
    vscode.workspace.registerTextDocumentContentProvider(VERSION_SCHEME, {
      async provideTextDocumentContent(uri) {
        const query = new URLSearchParams(uri.query);
        const { document } = await fetchDiagramVersion(query.get("id") ?? "", Number(query.get("revision")));
        return engine().toText(document, { detail: "full" });
      },
    }),
    command("filterAiDiagrams", () => view.find()),
    command("clearFilterAiDiagrams", () => filter.clear()),
    command("refreshAiDiagrams", () => {
      resetDiagramSupport();
      void syncDiagramSettings();
      view.refresh();
    }),
    command("collapseAiDiagrams", () => view.collapse()),
    command("copyDiagramExample", async () => {
      await vscode.env.clipboard.writeText(DIAGRAM_EXAMPLE);
      void vscode.window.setStatusBarMessage("Copied. Paste it into your AI chat", 3_000);
    }),
    command("newDiagramProject", async () => {
      const name = await newProject();
      if (!name) return;
      await view.focus();
      await view.reveal(projectLine(name));
    }),
    command("renameDiagramProject", async (item) => {
      const name = projectOf(item) ?? (await vscode.window.showQuickPick(await projectNames(), { title: "Rename a project", placeHolder: "Project" }));
      if (name) await view.edit(projectLine(name));
    }),
    command("deleteDiagramProject", removeProject),
    making("newDiagram", newDiagram),
    making("importDiagram", importDiagram),
    rowCommand("openDiagram", (row) => openDiagram(row._id)),
    rowCommand("copyDiagramName", copyReference),
    rowCommand("renameDiagram", (row) => view.edit(diagramLine(row._id))),
    rowCommand("moveDiagram", move),
    rowCommand("duplicateDiagram", async (row) => view.reveal(await duplicate(row))),
    rowCommand("exportDiagram", exportDiagram),
    rowCommand("compareDiagram", compare),
    rowCommand("restoreDiagram", restore),
    rowCommand("deleteDiagram", remove),
    command("diagramActions", moreActions),
    command("reloadDiagram", () => activeTab()?.reload()),
    command("reloadDiagramApp", () => activeTab()?.reloadApp())
  );

  return {
    refresh: () => view.refresh(),
    connected() {
      void syncDiagramSettings();
      void uploadDrafts(isOpenHere).catch((err) => console.error("[Anamnesis] diagram drafts:", err));
    },
    reset() {
      resetDiagramSupport();
      resetDiagramSettingsSync();
    },
  };
}

/** For the status: where diagrams are kept, and with which application. */
export function diagramStatus(): { isFine: boolean; text: string } {
  const version = diagramAppVersion();
  if (!version) return { isFine: false, text: "The diagram app is missing in this installation" };
  const place = !diagramsSupported() ? "Kept on this machine: Anamnesis Cloud does not store diagrams yet" : getModeState().mode === "cloud" ? "Cloud diagrams" : "Local store";
  return { isFine: diagramsSupported(), text: `${place} · diagram app ${version}` };
}
