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
  fetchProjects,
  isLocalId,
  resetDiagramSupport,
} from "../api";
import { getCredentialsMcpInfo, getGatewayIdentity } from "../credentialsMcpServer";
import { getModeState } from "../mode";
import { TreeFilter } from "../treeFilter";
import { filtered, localSuffix, MessageTreeItem, noMatch } from "../treeItems";
import { activeTab, DIAGRAM_VIEW, diagramSerializer, openDiagram } from "./diagramPanel";
import {
  addDiagram,
  fetchShown,
  flushTab,
  isOpenHere,
  onDiagramEvent,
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
import { resetDiagramSettingsSync, syncDiagramSettings, watchDiagramSettings } from "./settingsSync";

/** The accordion "AI Diagrams" of the sidebar, and the commands for diagrams. */

const VIEW = "anamnesis.aiDiagrams";
const VERSION_SCHEME = "anamnesis-diagram";
export const DIAGRAM_EXAMPLE = "Use Anamnesis to draw the architecture of this project";

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const authorOf = (source?: string) => (source === "mcp" ? "AI" : source === "restore" ? "restored" : "you");
const labelOf = (row: Pick<DiagramRow, "projectName" | "name">) => `${row.projectName} / ${row.name}`;
const fileNameOf = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "diagram";

/** A project with its diagrams. There are no empty projects: the first diagram brings one, and the last takes it away. */
export class DiagramProjectTreeItem extends vscode.TreeItem {
  readonly diagrams: DiagramTreeItem[];

  constructor(
    readonly projectName: string,
    rows: DiagramRow[],
    isFiltered: boolean
  ) {
    super(projectName, vscode.TreeItemCollapsibleState.Expanded);
    this.diagrams = rows.map((row) => new DiagramTreeItem(row, this)).sort((a, b) => compareNames(a.row.name, b.row.name));
    // Another id while a filter is on, so that a project which the user has closed shows what was found in it.
    this.id = `project:${projectName.toLowerCase()}${isFiltered ? ":filtered" : ""}`;
    this.contextValue = "diagramProject";
    this.description = plural(rows.length, "diagram");
    this.iconPath = new vscode.ThemeIcon("folder");
    this.tooltip = `${projectName}: ${plural(rows.length, "diagram")}`;
  }
}

export class DiagramTreeItem extends vscode.TreeItem {
  constructor(
    readonly row: DiagramRow,
    readonly parent: DiagramProjectTreeItem
  ) {
    super(row.name, vscode.TreeItemCollapsibleState.None);
    this.id = `diagram:${row._id}`;
    this.contextValue = "diagram";
    this.description = detailsOf(row);
    this.iconPath = new vscode.ThemeIcon(isLocalId(row._id) ? "device-desktop" : "type-hierarchy-sub");
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(labelOf(row));
    tooltip.appendMarkdown(
      `\n\n${plural(row.pages, "page")} · ${plural(row.shapes, "shape")} · ${plural(row.lines, "line")} · revision ${row.revision}\n\n` +
        (row.updatedAt ? `Changed ${new Date(row.updatedAt).toLocaleString()} by ${authorOf(row.updatedSource)}` : "")
    );
    if (row.appVersion) tooltip.appendText(`\nDiagram app ${row.appVersion}`);
    this.tooltip = tooltip;
    this.command = { command: "anamnesis.openDiagram", title: "Open Diagram", arguments: [this] };
  }
}

const compareNames = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

function detailsOf(row: DiagramRow): string {
  const draft = isOpenHere(row._id) ? undefined : readDraft(row._id);
  const waiting = draft ? (draft.isHeld ? " · changes not saved" : " · changes not uploaded yet") : localSuffix(row._id);
  return `${plural(row.pages, "page")} · ${[authorOf(row.updatedSource), relativeTime(row.updatedAt)].filter(Boolean).join(", ")}${waiting}`;
}

/** The projects of the diagrams, by name. The server takes "Shop" and "shop" for the same project. */
function projectsOf(rows: DiagramRow[], isFiltered: boolean): DiagramProjectTreeItem[] {
  const projects = new Map<string, DiagramRow[]>();
  for (const row of rows) {
    const key = row.projectName.toLowerCase();
    projects.set(key, [...(projects.get(key) ?? []), row]);
  }
  return [...projects.values()].map((own) => new DiagramProjectTreeItem(own[0].projectName, own, isFiltered)).sort((a, b) => compareNames(a.projectName, b.projectName));
}

type Item = DiagramProjectTreeItem | DiagramTreeItem | MessageTreeItem;

export class DiagramsProvider implements vscode.TreeDataProvider<Item> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  /** The projects that the tree shows now. */
  projects: DiagramProjectTreeItem[] = [];

  constructor(readonly filter: TreeFilter) {}

  refresh(): void {
    this.changed.fire();
  }

  getTreeItem(element: Item): Item {
    return element;
  }

  getParent(element: Item): Item | undefined {
    return element instanceof DiagramTreeItem ? element.parent : undefined;
  }

  async getChildren(element?: Item): Promise<Item[]> {
    if (element) return element instanceof DiagramProjectTreeItem ? element.diagrams : [];
    try {
      const rows = await fetchDiagrams();
      this.projects = [];
      const early = diagramsSupported()
        ? []
        : [new MessageTreeItem("old-server", "Kept on this machine", "Anamnesis Cloud does not store diagrams yet. They are uploaded when it does.", "info")];
      if (!rows.length) {
        this.filter.report(0, 0);
        const example = new MessageTreeItem("none", "No diagrams yet", `Ask your AI chat: "${DIAGRAM_EXAMPLE}"`, "info");
        example.tooltip = `Click to copy: ${DIAGRAM_EXAMPLE}`;
        example.command = { command: "anamnesis.copyDiagramExample", title: "Copy Example" };
        return [example, ...early];
      }
      // A word of the filter may be in the name of the project or in what stands beside a diagram.
      const shown = filtered(this.filter, rows, (row) => [labelOf(row), detailsOf(row)]);
      this.projects = projectsOf(shown, this.filter.active);
      return [...(shown.length ? this.projects : [noMatch(this.filter)]), ...early];
    } catch (err) {
      return [new MessageTreeItem("load-failed", "Could not load diagrams", err instanceof Error ? err.message : String(err), "error")];
    }
  }
}

// ---------------------------------------------------------------- questions to the user

/** The diagram of a row, of the tab in front, or one that the user picks. */
async function targetOf(item: unknown): Promise<DiagramRow | undefined> {
  if (item instanceof DiagramTreeItem) return item.row;
  const tab = activeTab();
  if (tab?.stored) return tab.stored;
  const rows = await fetchDiagrams();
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

const checkName = (value: string) => (!value.trim() ? "Type a name" : value.trim().length > 200 ? "At most 200 characters" : undefined);

/** The projects of the account and of the diagrams, or a new name. */
async function askProject(title: string, current?: string): Promise<string | undefined> {
  const [graphs, rows] = await Promise.all([fetchProjects().catch(() => ({ projects: [] })), fetchDiagrams().catch(() => [])]);
  const graphNames = graphs.projects.map((project) => String(project.project_name || project.graph_tag || ""));
  const folder = vscode.workspace.workspaceFolders?.[0]?.name;
  const names = [...new Set([...rows.map((row) => row.projectName), ...graphNames, ...(folder ? [folder] : [])])].filter((name) => name && name !== current).sort((a, b) => a.localeCompare(b));
  const other = "$(add) Another project…";
  const picked = await vscode.window.showQuickPick([other, ...names], { title, placeHolder: "Project" });
  if (picked !== other) return picked;
  return (await vscode.window.showInputBox({ title, prompt: "Name of the project", value: folder, validateInput: checkName }))?.trim();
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

/** Stores a new diagram and opens it. Asks for another name when this one is taken. */
async function addAndOpen(projectName: string, name: string, document: string): Promise<void> {
  try {
    const saved = await addDiagram({ projectName, name, document, source: "ide" });
    openDiagram(saved._id);
  } catch (err) {
    if (diagramConflictOf(err)?.reason !== "name") throw err;
    const other = await vscode.window.showInputBox({ title: `"${projectName}" already has a diagram "${name}"`, prompt: "Another name", value: `${name} 2`, validateInput: checkName });
    if (other) await addAndOpen(projectName, other.trim(), engine().rename(document, other.trim()));
  }
}

/** In the project of a row, or in one that the user chooses. */
async function newDiagram(item: unknown): Promise<void> {
  const project = item instanceof DiagramProjectTreeItem ? item.projectName : await askProject("New diagram");
  if (!project) return;
  const name = (await vscode.window.showInputBox({ title: `New diagram in ${project}`, prompt: "Name of the diagram", value: "Architecture", validateInput: checkName }))?.trim();
  if (name) await addAndOpen(project, name, engine().createEmpty(name).document);
}

async function importDiagram(item: unknown): Promise<void> {
  const [file] = (await vscode.window.showOpenDialog({ title: "Import a diagram", filters: { "Diagrams (JSON, Markdown)": ["json", "md"], "All files": ["*"] } })) ?? [];
  if (!file) return;
  const contents = Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf-8");
  const fileName = path.basename(file.fsPath);
  const { document, summary } = engine().openFile(contents, fileName);
  const project = item instanceof DiagramProjectTreeItem ? item.projectName : await askProject(`Import ${fileName}`);
  if (project) await addAndOpen(project, summary.name.trim() || fileName.replace(/(\.arc)?\.\w+$/, ""), document);
}

async function rename(row: DiagramRow): Promise<void> {
  const name = (await vscode.window.showInputBox({ title: `Rename ${labelOf(row)}`, value: row.name, validateInput: checkName }))?.trim();
  if (name && name !== row.name) await renameDiagram(row._id, { name });
}

async function move(row: DiagramRow): Promise<void> {
  const projectName = await askProject(`Move "${row.name}" to another project`, row.projectName);
  if (projectName) await renameDiagram(row._id, { projectName });
}

async function duplicate(row: DiagramRow): Promise<void> {
  const { document } = await fetchShown(row._id);
  const name = (await vscode.window.showInputBox({ title: `Duplicate ${labelOf(row)}`, prompt: "Name of the copy", value: `${row.name} copy`, validateInput: checkName }))?.trim();
  if (name) await addAndOpen(row.projectName, name, engine().rename(document, name));
}

async function remove(row: DiagramRow): Promise<void> {
  const answer = await vscode.window.showWarningMessage(`Delete the diagram "${labelOf(row)}" and all of its versions?`, { modal: true }, "Delete");
  if (answer === "Delete") await removeDiagram(row._id);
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
      act("$(edit) Rename…", () => rename(row)),
      act("$(folder) Move to another project…", () => move(row)),
      act("$(files) Duplicate…", () => duplicate(row)),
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
  const filter = new TreeFilter(context.globalState, "aiDiagrams", "diagrams", () => provider.refresh(), async () => {
    for (const project of provider.projects) await view.reveal(project, { select: false, focus: false, expand: true });
  });
  const provider = new DiagramsProvider(filter);
  const view = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true });
  filter.attach(view, VIEW);

  const command = (id: string, run: (item: unknown) => unknown) =>
    vscode.commands.registerCommand(`anamnesis.${id}`, async (item?: unknown) => {
      try {
        await run(item);
      } catch (err) {
        const conflict = diagramConflictOf(err);
        const text = conflict?.reason === "name" ? `"${conflict.projectName}" already has a diagram "${conflict.name}".` : explain(err);
        void vscode.window.showErrorMessage(`Anamnesis: ${text}`);
      }
    });
  const rowCommand = (id: string, run: (row: DiagramRow) => unknown) =>
    command(id, async (item) => {
      const row = await targetOf(item);
      if (row) await run(row);
    });

  let refreshTimer: NodeJS.Timeout | undefined;
  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => provider.refresh(), 200);
  };

  context.subscriptions.push(
    view,
    // Shows what other machines did, and how long ago the changes were.
    view.onDidChangeVisibility(({ visible }) => visible && provider.refresh()),
    onDiagramEvent(refreshSoon),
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
    command("filterAiDiagrams", () => filter.find()),
    command("savedFilterAiDiagrams", () => filter.prompt()),
    command("clearFilterAiDiagrams", () => filter.clear()),
    command("refreshAiDiagrams", () => {
      resetDiagramSupport();
      provider.refresh();
    }),
    command("copyDiagramExample", async () => {
      await vscode.env.clipboard.writeText(DIAGRAM_EXAMPLE);
      void vscode.window.setStatusBarMessage("Copied. Paste it into your AI chat", 3_000);
    }),
    command("newDiagram", newDiagram),
    command("importDiagram", importDiagram),
    rowCommand("openDiagram", (row) => openDiagram(row._id)),
    rowCommand("copyDiagramName", copyReference),
    rowCommand("renameDiagram", rename),
    rowCommand("moveDiagram", move),
    rowCommand("duplicateDiagram", duplicate),
    rowCommand("exportDiagram", exportDiagram),
    rowCommand("compareDiagram", compare),
    rowCommand("restoreDiagram", restore),
    rowCommand("deleteDiagram", remove),
    command("diagramActions", moreActions),
    command("reloadDiagram", () => activeTab()?.reload()),
    command("reloadDiagramApp", () => activeTab()?.reloadApp())
  );

  return {
    refresh: () => provider.refresh(),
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
