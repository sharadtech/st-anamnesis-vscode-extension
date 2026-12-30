import * as path from "path";
import * as vscode from "vscode";
import { GraphPanel } from "./graphPanel";
import { SettingsPanel } from "./settingsPanel";
import { PromptsPanel } from "./promptsPanel";
import { CredentialsPanel } from "./credentialsPanel";
import { CredentialsViewPanel } from "./credentialsViewPanel";
import { AiContextPanel } from "./aiContextPanel";
import { AccountSnapshot, AccountViewProvider } from "./accountView";
import { ToolsPanel } from "./toolsPanel";
import { migrateBuildSettings } from "./build/buildService";
import { installCompanionsCommand, installCompanionsOnStartup } from "./companions";
import { TreeFilter } from "./treeFilter";
import { filtered, localSuffix, MessageTreeItem, noMatch } from "./treeItems";
import { tokenLabel, tokenTooltip } from "./contextTokens";
import {
  AI_CONTEXT_SCHEME,
  AiContextComparePanel,
  AiContextDocumentProvider,
  confirmRestore,
  diffVersions,
  pickTwoVersions,
  previousVersion,
  latestVersionOf,
  versionDescription,
  versionTooltip,
} from "./aiContextVersions";
import {
  fetchProjects,
  deleteGraph,
  fetchCredentialSets,
  deleteCredentialSet,
  setCredentialSetLocked,
  fetchAiContexts,
  fetchDiagrams,
  diagramsSupported,
  fetchAiContextVersions,
  fetchAiContext,
  deleteAiContext,
  aiContextVersioningSupported,
  resetAiContextVersioningSupport,
  CredentialSetRow,
  AiContextRow,
  AiContextVersionMeta,
  config,
  projectTagsOf,
  isLocalId,
} from "./api";
import {
  describeReason,
  getModeState,
  initModeMonitor,
  modeReady,
  ModeState,
  onDidChangeMode,
  probe,
} from "./mode";
import { announce, isOpenHere, moveDraft } from "./diagram/diagramStore";
import { DiagramsPart, diagramStatus, registerDiagrams } from "./diagram/diagramsView";
import { setExtensionFolder } from "./diagram/engine";
import { counts as localCounts, pendingCount as localPendingCount, isEmpty as localStoreEmpty, localRoot } from "./localStore";
import { ConflictKind, syncLocalToCloud } from "./sync";
import { generateAndUpload } from "./generate";
import {
  registerAiTools,
  unregisterAiTools,
  syncAiToolsSilently,
  gatewayIdentity,
  setGatewayPort,
  AI_TOOLS_DISABLED_KEY,
} from "./aiTools";
import {
  checkGatewayHealth,
  GatewayHealth,
  getCredentialsMcpInfo,
  getGatewayIdentity,
  setCredentialExportTtl,
  setGatewayIdentity,
  startCredentialsMcpServer,
  stopCredentialsMcpServer,
} from "./credentialsMcpServer";
import { deleteAllExports, deleteOwnExports, sweepExpired } from "./credentialsExport";


// ---- Sidebar tree views (Knowledge Graphs, Project Prompts, Credentials, AI Context) ----
// Who is signed in and cloud / local status are shown in the Account view above them (accountView.ts).

class ProjectTreeItem extends vscode.TreeItem {
  constructor(
    public readonly tag: string,
    public readonly shared: boolean,
    label: string,
    detail: string,
    public readonly local = false
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = shared ? "sharedProject" : "ownedProject";
    this.description = detail;
    this.iconPath = new vscode.ThemeIcon(shared ? "cloud-download" : local ? "device-desktop" : "repo");
    this.tooltip =
      `Project: ${label}\nTag: ${tag}\n${detail}${shared ? "\nShared (read-only)" : ""}` +
      (local ? `\nStored on this machine (${localRoot()})` : "");
    this.command = {
      command: "anamnesis.openGraphForTag",
      title: "Open Graph",
      arguments: [tag],
    };
  }
}

class ProjectPromptTreeItem extends vscode.TreeItem {
  constructor(
    public readonly tag: string,
    label: string,
    detail: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "promptProject";
    this.description = detail;
    this.iconPath = new vscode.ThemeIcon("comment-discussion");
    this.tooltip = `Project: ${label}\nTag: ${tag}\nClick to view prompts`;
    this.command = {
      command: "anamnesis.openProjectPrompts",
      title: "Open Project Prompts",
      arguments: [tag],
    };
  }
}

type AnamnesisTreeItem = MessageTreeItem | ProjectTreeItem;
type ProjectPromptsTreeItem = MessageTreeItem | ProjectPromptTreeItem;
type CredentialsTreeItem = MessageTreeItem | CredentialSetTreeItem;
type AiContextTreeItem = MessageTreeItem | AiContextRecordTreeItem | AiContextVersionTreeItem;

export class AiContextRecordTreeItem extends vscode.TreeItem {
  /**
   * A plain row unless its history is open: the IDE's find box never hides a row that can be expanded and was
   * not opened yet (AbstractTree `defaultFindVisibility`), so expandable rows would make Filter useless.
   */
  constructor(public readonly row: AiContextRow, versioned: boolean, historyOpen = false) {
    super(
      row.projectName,
      versioned && historyOpen ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None
    );
    const tokens = typeof row.tokens === "number" ? row.tokens : 0;
    const chars = typeof row.size === "number" ? row.size : String(row.context ?? "").length;
    const version = Number(row.version) || 0;
    // The IDE keeps the expanded state per id, so a row that turns expandable needs an id of its own.
    this.id = `aiContext:${row._id}${versioned && historyOpen ? ":history" : ""}`;
    this.contextValue = "aiContext";
    this.description = [tokenLabel(tokens), version ? `v${version}` : ""].filter(Boolean).join(" · ") + localSuffix(row._id);
    this.iconPath = new vscode.ThemeIcon("note");
    this.tooltip = new vscode.MarkdownString(
      [
        `**${row.projectName}**${version ? ` · v${version}` : ""}`,
        "",
        tokenTooltip(tokens, chars).split("\n").join("  \n"),
        "",
        row.updatedAt ? `Updated ${new Date(row.updatedAt).toLocaleString()}` : "",
        versioned ? "Click to view · the clock button lists the versions" : "Click to view",
      ]
        .filter((l, i, all) => l || all[i - 1])
        .join("\n")
    );
    this.command = {
      command: "anamnesis.openAiContext",
      title: "View AI Context",
      arguments: [row._id],
    };
  }

  get recordId(): string {
    return this.row._id;
  }

  get projectName(): string {
    return this.row.projectName;
  }
}

class AiContextVersionTreeItem extends vscode.TreeItem {
  constructor(
    public readonly recordId: string,
    public readonly projectName: string,
    public readonly meta: AiContextVersionMeta,
    public readonly latest: number
  ) {
    super(`v${meta.version}${meta.version === latest ? " (latest)" : ""}`, vscode.TreeItemCollapsibleState.None);
    this.id = `aiContext:${recordId}:v${meta.version}`;
    this.contextValue = meta.version === latest ? "aiContextVersionLatest" : "aiContextVersion";
    this.description = versionDescription(meta);
    this.tooltip = versionTooltip(meta, latest);
    this.iconPath = new vscode.ThemeIcon(meta.version === latest ? "circle-filled" : "history");
    this.command = {
      command: "anamnesis.viewAiContextVersion",
      title: "View Version",
      arguments: [this],
    };
  }

  get version(): number {
    return this.meta.version;
  }
}

class CredentialSetTreeItem extends vscode.TreeItem {
  constructor(
    public readonly credentialId: string,
    public readonly setName: string,
    detail: string,
    public readonly locked: boolean
  ) {
    super(setName, vscode.TreeItemCollapsibleState.None);
    this.contextValue = locked ? "credentialSetLocked" : "credentialSet";
    this.description = locked ? `${detail} · locked` : detail;
    this.iconPath = new vscode.ThemeIcon(locked ? "lock" : "key");
    this.tooltip = locked
      ? `Credential set: ${setName}\n${detail}\nLocked. Click to view.`
      : `Credential set: ${setName}\n${detail}\nClick to edit`;
    this.command = {
      command: "anamnesis.openCredentialSet",
      title: locked ? "View Credential Set" : "Open Credential Set",
      arguments: [credentialId, locked],
    };
  }
}

class ProjectsProvider implements vscode.TreeDataProvider<AnamnesisTreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(readonly filter: TreeFilter) {}

  refresh(): void {
    this._onDidChange.fire();
  }

  getTreeItem(element: AnamnesisTreeItem): AnamnesisTreeItem {
    return element;
  }

  async getChildren(element?: AnamnesisTreeItem): Promise<AnamnesisTreeItem[]> {
    if (element) {
      return [];
    }
    try {
      const { projects } = await fetchProjects();
      const seen = new Set<string>();
      const items: ProjectTreeItem[] = [];
      for (const p of projects) {
        const tag = (p.graph_tag as string) || (p.project_name as string);
        if (!tag || seen.has(tag)) continue;
        if (typeof p.nodes !== "number") continue;
        seen.add(tag);
        const nodes = p.nodes as number;
        const edges = p.edges as number;
        const commit = p.built_at_commit ? String(p.built_at_commit).slice(0, 8) : "-";
        const shared = p.shared === true;
        const isLocal = p.local === true;
        const stats = `${nodes}n / ${edges}e / ${commit}`;
        const detail = shared ? `${stats} · shared` : isLocal ? `${stats} · local` : stats;
        items.push(new ProjectTreeItem(tag, shared, tag, detail, isLocal));
      }
      if (!items.length) {
        this.filter.report(0, 0);
        return [
          new MessageTreeItem(
            "none",
            "No knowledge graphs yet",
            "Right-click a folder → Create Knowledge Graph",
            "info"
          ),
        ];
      }
      const shown = filtered(this.filter, items, (i) => [i.tag, String(i.description ?? "")]);
      return shown.length ? shown : [noMatch(this.filter)];
    } catch (err) {
      vscode.window.showWarningMessage(
        `Anamnesis: could not load knowledge graphs: ${err instanceof Error ? err.message : err}`
      );
      return [
        new MessageTreeItem(
          "load-failed",
          "Could not load knowledge graphs",
          err instanceof Error ? err.message : String(err),
          "error"
        ),
      ];
    }
  }
}

class ProjectPromptsProvider implements vscode.TreeDataProvider<ProjectPromptsTreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(readonly filter: TreeFilter) {}

  refresh(): void {
    this._onDidChange.fire();
  }

  getTreeItem(element: ProjectPromptsTreeItem): ProjectPromptsTreeItem {
    return element;
  }

  async getChildren(element?: ProjectPromptsTreeItem): Promise<ProjectPromptsTreeItem[]> {
    if (element) {
      return [];
    }
    try {
      const { projects } = await fetchProjects();
      const seen = new Set<string>();
      const items: ProjectPromptTreeItem[] = [];
      for (const p of projects) {
        const tag = (p.graph_tag as string) || (p.project_name as string);
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        const shared = p.shared === true;
        const detail = shared ? "shared project" : p.local === true ? "view prompts · local" : "view prompts";
        items.push(new ProjectPromptTreeItem(tag, tag, detail));
      }
      if (items.length === 0) {
        this.filter.report(0, 0);
        return [
          new MessageTreeItem(
            "none",
            "No projects yet",
            "Create a knowledge graph first",
            "info"
          ),
        ];
      }
      const shown = filtered(this.filter, items, (i) => [i.tag, String(i.description ?? "")]);
      return shown.length ? shown : [noMatch(this.filter)];
    } catch (err) {
      vscode.window.showWarningMessage(
        `Anamnesis: could not load projects: ${err instanceof Error ? err.message : err}`
      );
      return [
        new MessageTreeItem(
          "load-failed",
          "Could not load projects",
          err instanceof Error ? err.message : String(err),
          "error"
        ),
      ];
    }
  }
}

let projectsProvider: ProjectsProvider;
let projectPromptsProvider: ProjectPromptsProvider;
let credentialsProvider: CredentialsProvider;
let aiContextProvider: AiContextProvider;
let diagrams: DiagramsPart | undefined;
let accountView: AccountViewProvider | undefined;

export class AiContextProvider implements vscode.TreeDataProvider<AiContextTreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  /** Records whose versions are listed below them. */
  private readonly _historyOpen = new Set<string>();
  /** The last list, used once more when only the history of a record is opened or closed. */
  private _rows: AiContextRow[] = [];
  private _reuseRows = false;
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(readonly filter: TreeFilter) {}

  refresh(): void {
    this._reuseRows = false;
    this._onDidChange.fire();
  }

  /** Lists the versions below a record, or makes it a plain row again. */
  setHistoryOpen(item: AiContextRecordTreeItem, open: boolean): AiContextRecordTreeItem {
    if (open) this._historyOpen.add(item.recordId);
    else this._historyOpen.delete(item.recordId);
    this._reuseRows = this._rows.length > 0;
    this._onDidChange.fire();
    return new AiContextRecordTreeItem(item.row, aiContextVersioningSupported(item.recordId), open);
  }

  getTreeItem(element: AiContextTreeItem): AiContextTreeItem {
    return element;
  }

  /** Records are top level (needed by TreeView.reveal). */
  getParent(): undefined {
    return undefined;
  }

  async getChildren(element?: AiContextTreeItem): Promise<AiContextTreeItem[]> {
    if (element instanceof AiContextRecordTreeItem) {
      return this.versionItems(element);
    }
    if (element) {
      return [];
    }
    try {
      const rows = this._reuseRows ? this._rows : await fetchAiContexts();
      this._reuseRows = false;
      this._rows = rows;
      if (!rows.length) {
        this.filter.report(0, 0);
        return [
          new MessageTreeItem(
            "none",
            "No AI Context yet",
            "Click + to add project context",
            "info"
          ),
        ];
      }
      const items = rows.map(
        (row: AiContextRow) =>
          new AiContextRecordTreeItem(row, aiContextVersioningSupported(row._id), this._historyOpen.has(row._id))
      );
      const shown = filtered(this.filter, items, (i) => [i.projectName, String(i.description ?? "")]);
      return shown.length ? shown : [noMatch(this.filter)];
    } catch (err) {
      vscode.window.showWarningMessage(
        `Anamnesis: could not load AI Context: ${err instanceof Error ? err.message : err}`
      );
      return [
        new MessageTreeItem(
          "load-failed",
          "Could not load AI Context",
          err instanceof Error ? err.message : String(err),
          "error"
        ),
      ];
    }
  }

  private async versionItems(record: AiContextRecordTreeItem): Promise<AiContextTreeItem[]> {
    try {
      const list = await fetchAiContextVersions(record.recordId);
      return list.versions.map(
        (v) => new AiContextVersionTreeItem(record.recordId, record.projectName, v, list.latestVersion)
      );
    } catch (err) {
      if (!aiContextVersioningSupported(record.recordId)) {
        // Older cloud: show the rows as plain (non-expandable) records from now on.
        setTimeout(() => this.refresh(), 0);
      }
      return [
        new MessageTreeItem("versions-failed", "Versions not available", err instanceof Error ? err.message : String(err), "warning"),
      ];
    }
  }
}

class CredentialsProvider implements vscode.TreeDataProvider<CredentialsTreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(readonly filter: TreeFilter) {}

  refresh(): void {
    this._onDidChange.fire();
  }

  getTreeItem(element: CredentialsTreeItem): CredentialsTreeItem {
    return element;
  }

  async getChildren(element?: CredentialsTreeItem): Promise<CredentialsTreeItem[]> {
    if (element) {
      return [];
    }
    try {
      const rows = await fetchCredentialSets();
      if (!rows.length) {
        this.filter.report(0, 0);
        return [
          new MessageTreeItem(
            "none",
            "No credentials yet",
            "Click + to add a credential set",
            "info"
          ),
        ];
      }
      const items = rows.map((row: CredentialSetRow) => {
        const id = String(row._id ?? "");
        const count = Number(row.keyCount ?? 0);
        const tags = projectTagsOf(row);
        const tag = tags.length ? ` · ${tags.join(", ")}` : "";
        const detail = `${count} key${count === 1 ? "" : "s"}${tag}${localSuffix(id)}`;
        return new CredentialSetTreeItem(id, row.name, detail, row.locked === true);
      });
      const shown = filtered(this.filter, items, (i) => [i.setName, String(i.description ?? "")]);
      return shown.length ? shown : [noMatch(this.filter)];
    } catch (err) {
      vscode.window.showWarningMessage(
        `Anamnesis: could not load credentials: ${err instanceof Error ? err.message : err}`
      );
      return [
        new MessageTreeItem(
          "load-failed",
          "Could not load credentials",
          err instanceof Error ? err.message : String(err),
          "error"
        ),
      ];
    }
  }
}

async function setCredentialLock(
  item: CredentialSetTreeItem | undefined,
  locked: boolean
): Promise<void> {
  if (!(item instanceof CredentialSetTreeItem)) {
    vscode.window.showWarningMessage("Anamnesis: no credential set selected.");
    return;
  }
  try {
    await setCredentialSetLocked(item.credentialId, locked);
    credentialsProvider.refresh();
    CredentialsPanel.current?.syncLock(item.credentialId, locked);
    CredentialsViewPanel.current?.syncLock(item.credentialId, locked);
    vscode.window.showInformationMessage(
      locked
        ? `Anamnesis: locked credentials "${item.setName}".`
        : `Anamnesis: unlocked credentials "${item.setName}".`
    );
  } catch (err) {
    vscode.window.showErrorMessage(
      `Anamnesis: could not update lock: ${err instanceof Error ? err.message : err}`
    );
  }
}

export function activate(context: vscode.ExtensionContext): void {
  // One MCP gateway per IDE app, so this IDE's agents use this IDE's settings.
  setGatewayIdentity({ ...gatewayIdentity(), version: String(context.extension.packageJSON.version ?? "") });
  setGatewayPort(context);
  setExtensionFolder(context.extensionPath);

  // BUILD defaults live in Anamnesis Settings (anamnesis.build.*); companion extensions are installed silently.
  AiContextPanel.extension = context;
  void migrateBuildSettings(context);
  const companionLog = (line: string) => console.log(`[Anamnesis] ${line}`);
  installCompanionsOnStartup(context, companionLog);

  // Credential sets given to agents live in expiring env files (~/.anamnesis/credentials): sweep on start
  // (crash leftovers) and every minute; this window's files are deleted on shutdown (deactivate).
  const exportTtl = () =>
    setCredentialExportTtl(vscode.workspace.getConfiguration("anamnesis.credentials").get<number>("exportTtlMinutes"));
  exportTtl();
  const sweep = () => {
    try {
      sweepExpired();
    } catch (err) {
      console.log(`[Anamnesis] credentials sweep: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  sweep();
  const sweepTimer = setInterval(sweep, 60_000);
  sweepTimer.unref?.();
  context.subscriptions.push(
    { dispose: () => clearInterval(sweepTimer) },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("anamnesis.credentials.exportTtlMinutes")) exportTtl();
    }),
    vscode.commands.registerCommand("anamnesis.deleteExportedCredentials", () => {
      try {
        const deleted = deleteAllExports().filter((f) => f.endsWith(".env"));
        void vscode.window.showInformationMessage(
          deleted.length
            ? `Anamnesis: deleted ${deleted.length} exported credential file${deleted.length === 1 ? "" : "s"} (${deleted.join(", ")}).`
            : "Anamnesis: no exported credential files on disk."
        );
      } catch (err) {
        void vscode.window.showErrorMessage(`Anamnesis: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.installCompanions", () => installCompanionsCommand(context, companionLog))
  );

  // Account view (user, key, cloud / local, MCP) above the trees.
  accountView = new AccountViewProvider(accountSnapshot);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(AccountViewProvider.viewId, accountView));

  // Each tree gets a text filter (title-bar Filter / Clear Filter buttons).
  const filterFor = (key: string, noun: string, refresh: () => void) =>
    new TreeFilter(context.globalState, key, noun, refresh);
  const projectsFilter = filterFor("projects", "knowledge graphs", () => projectsProvider.refresh());
  const promptsFilter = filterFor("prompts", "projects", () => projectPromptsProvider.refresh());
  const credentialsFilter = filterFor("credentials", "credential sets", () => credentialsProvider.refresh());
  const aiContextFilter = filterFor("aiContext", "AI Context records", () => aiContextProvider.refresh());

  projectsProvider = new ProjectsProvider(projectsFilter);
  const treeView = vscode.window.createTreeView("anamnesis.projects", {
    treeDataProvider: projectsProvider,
    showCollapseAll: false,
  });
  projectsFilter.attach(treeView, "anamnesis.projects");
  context.subscriptions.push(treeView);

  projectPromptsProvider = new ProjectPromptsProvider(promptsFilter);
  const promptsTreeView = vscode.window.createTreeView("anamnesis.projectPrompts", {
    treeDataProvider: projectPromptsProvider,
    showCollapseAll: false,
  });
  promptsFilter.attach(promptsTreeView, "anamnesis.projectPrompts");
  context.subscriptions.push(promptsTreeView);

  credentialsProvider = new CredentialsProvider(credentialsFilter);
  const credentialsTreeView = vscode.window.createTreeView("anamnesis.aiCredentials", {
    treeDataProvider: credentialsProvider,
    showCollapseAll: false,
  });
  credentialsFilter.attach(credentialsTreeView, "anamnesis.aiCredentials");
  context.subscriptions.push(credentialsTreeView);

  aiContextProvider = new AiContextProvider(aiContextFilter);
  const aiContextTreeView = vscode.window.createTreeView("anamnesis.aiContext", {
    treeDataProvider: aiContextProvider,
    showCollapseAll: true,
  });
  aiContextFilter.attach(aiContextTreeView, "anamnesis.aiContext");
  context.subscriptions.push(
    aiContextTreeView,
    aiContextTreeView.onDidCollapseElement(({ element }) => {
      if (element instanceof AiContextRecordTreeItem) aiContextProvider.setHistoryOpen(element, false);
    })
  );

  diagrams = registerDiagrams(context);

  for (const [cap, filter] of [
    ["Projects", projectsFilter],
    ["Prompts", promptsFilter],
    ["Credentials", credentialsFilter],
    ["AiContext", aiContextFilter],
  ] as const) {
    context.subscriptions.push(
      // Filter button: the IDE's find box inside the view. Saved Filter (... menu): the extension's filter.
      vscode.commands.registerCommand(`anamnesis.filter${cap}`, () => filter.find()),
      vscode.commands.registerCommand(`anamnesis.savedFilter${cap}`, () => filter.prompt()),
      vscode.commands.registerCommand(`anamnesis.clearFilter${cap}`, () => filter.clear())
    );
  }

  // ---- AI Context versions: diff documents, compare, restore, MCP tools popup
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(AI_CONTEXT_SCHEME, new AiContextDocumentProvider()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("anamnesis")) resetAiContextVersioningSupport();
    }),
    vscode.commands.registerCommand("anamnesis.openToolsAndSkills", () => ToolsPanel.show()),
    // BUILD: open a new chat in Claude Code / Cursor / Copilot / Codex with the prompt typed in.
    vscode.commands.registerCommand(
      "anamnesis.buildAiContext",
      (
        item?:
          | AiContextRecordTreeItem
          | AiContextVersionTreeItem
          | { recordId: string; projectName: string; version?: number; latestVersion?: number }
      ) =>
        withVersionErrors(async () => {
          let recordId: string | undefined;
          let version: number | undefined;
          let latestVersion: number | undefined;
          if (item instanceof AiContextVersionTreeItem) {
            recordId = item.recordId;
            version = item.version;
            latestVersion = item.latest;
          } else if (item instanceof AiContextRecordTreeItem) {
            recordId = item.recordId;
            version = latestVersion = Number(item.row.version) || 0;
          } else if (item && typeof item === "object" && item.recordId) {
            ({ recordId, version, latestVersion } = item);
          }
          if (!recordId) {
            vscode.window.showWarningMessage("Anamnesis: open an AI Context record, then press Build.");
            return;
          }
          if (!latestVersion) latestVersion = Number((await fetchAiContext(recordId)).version) || 0;
          // The BUILD popup lives in the AI Context preview: open that version there with the popup shown.
          const shown = version || latestVersion;
          await AiContextPanel.createOrShow(
            context.extensionUri,
            recordId,
            "view",
            () => aiContextProvider.refresh(),
            shown && shown !== latestVersion ? shown : undefined,
            true
          );
        })
    ),
    vscode.commands.registerCommand("anamnesis.viewAiContextVersion", async (item?: AiContextVersionTreeItem) => {
      if (!(item instanceof AiContextVersionTreeItem)) return;
      await AiContextPanel.createOrShow(context.extensionUri, item.recordId, "view", () => aiContextProvider.refresh(), item.version);
    }),
    vscode.commands.registerCommand("anamnesis.showAiContextHistory", async (item?: AiContextRecordTreeItem) => {
      if (!(item instanceof AiContextRecordTreeItem)) return;
      if (!aiContextVersioningSupported(item.recordId)) {
        vscode.window.showInformationMessage("Anamnesis: this server does not keep versions of AI Context.");
        return;
      }
      const opened = aiContextProvider.setHistoryOpen(item, true);
      await aiContextTreeView.reveal(opened, { expand: true, focus: true, select: true });
    }),
    vscode.commands.registerCommand(
      "anamnesis.compareAiContextVersions",
      (item?: AiContextRecordTreeItem | AiContextVersionTreeItem) =>
        withVersionErrors(async () => {
          const target = versionTarget(item);
          if (!target) return;
          const picked = await pickTwoVersions(target.id, target.projectName, target.version ? [target.version] : []);
          if (picked) await diffVersions(target.id, target.projectName, picked[0], picked[1]);
        })
    ),
    vscode.commands.registerCommand(
      "anamnesis.compareAiContextWithPrevious",
      (item?: AiContextRecordTreeItem | AiContextVersionTreeItem) =>
        withVersionErrors(async () => {
          const target = versionTarget(item);
          if (!target) return;
          const pair = await previousVersion(target.id, target.version);
          if (!pair) {
            vscode.window.showInformationMessage(`Anamnesis: no earlier version of "${target.projectName}" is kept.`);
            return;
          }
          await diffVersions(target.id, target.projectName, pair[0], pair[1]);
        })
    ),
    vscode.commands.registerCommand("anamnesis.compareAiContextWithLatest", (item?: AiContextVersionTreeItem) =>
      withVersionErrors(async () => {
        if (!(item instanceof AiContextVersionTreeItem)) return;
        await diffVersions(item.recordId, item.projectName, item.version, await latestVersionOf(item.recordId));
      })
    ),
    vscode.commands.registerCommand(
      "anamnesis.compareAiContextRendered",
      (item?: AiContextRecordTreeItem | AiContextVersionTreeItem) =>
        withVersionErrors(async () => {
          const target = versionTarget(item);
          if (!target) return;
          const latest = await latestVersionOf(target.id);
          const pair =
            target.version && target.version !== latest
              ? ([target.version, latest] as [number, number])
              : await previousVersion(target.id, target.version);
          if (!pair) {
            vscode.window.showInformationMessage(`Anamnesis: "${target.projectName}" has only one version so far.`);
            return;
          }
          await AiContextComparePanel.show(target.id, target.projectName, pair[0], pair[1], () => aiContextProvider.refresh());
        })
    ),
    // From the AI Context panel's buttons (not in the command palette).
    vscode.commands.registerCommand(
      "anamnesis.compareAiContextFromPanel",
      (t: { recordId: string; projectName: string; version?: number }, action: "history" | "compare" | "restore") =>
        withVersionErrors(async () => {
          if (!t?.recordId) return;
          const latest = await latestVersionOf(t.recordId);
          if (action === "restore" && t.version) {
            if (await confirmRestore(t.recordId, t.projectName, t.version)) {
              aiContextProvider.refresh();
              await AiContextPanel.createOrShow(context.extensionUri, t.recordId, "view", () => aiContextProvider.refresh());
            }
            return;
          }
          if (action === "history") {
            const picked = await pickTwoVersions(t.recordId, t.projectName, t.version && t.version !== latest ? [t.version, latest] : []);
            if (picked) await diffVersions(t.recordId, t.projectName, picked[0], picked[1]);
            return;
          }
          const pair =
            t.version && t.version !== latest
              ? ([t.version, latest] as [number, number])
              : await previousVersion(t.recordId, latest);
          if (pair) await AiContextComparePanel.show(t.recordId, t.projectName, pair[0], pair[1], () => aiContextProvider.refresh());
        })
    ),
    vscode.commands.registerCommand("anamnesis.restoreAiContextVersion", (item?: AiContextVersionTreeItem) =>
      withVersionErrors(async () => {
        if (!(item instanceof AiContextVersionTreeItem)) return;
        if (await confirmRestore(item.recordId, item.projectName, item.version)) aiContextProvider.refresh();
      })
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openGraph", async () => {
      const tag = await pickTag();
      if (tag) {
        await GraphPanel.createOrShow(context.extensionUri, tag);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openGraphForTag", async (tag?: string) => {
      const t = tag || (await pickTag());
      if (t) {
        await GraphPanel.createOrShow(context.extensionUri, t);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openGraphForFile", async (uri?: vscode.Uri) => {
      const relPath = relativizeUri(uri);
      const tag = await pickTag();
      if (tag) {
        await GraphPanel.createOrShow(context.extensionUri, tag, relPath);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.refresh", () => {
      projectsProvider.refresh();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.refreshPrompts", () => {
      projectPromptsProvider.refresh();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.addCredentials", async () => {
      await CredentialsPanel.createOrShow(context.extensionUri, undefined, () => {
        credentialsProvider.refresh();
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.refreshCredentials", () => {
      credentialsProvider.refresh();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.addAiContext", async () => {
      await AiContextPanel.createOrShow(context.extensionUri, undefined, "edit", () => {
        aiContextProvider.refresh();
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.refreshAiContext", () => {
      aiContextProvider.refresh();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openAiContext", async (id?: string) => {
      if (!id) {
        vscode.window.showWarningMessage("Anamnesis: no AI Context record selected.");
        return;
      }
      await AiContextPanel.createOrShow(context.extensionUri, id, "view");
    })

  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.copyAiContextName",
      async (item?: AiContextRecordTreeItem) => {
        const name = item instanceof AiContextRecordTreeItem ? item.projectName.trim() : "";
        if (!name) {
          vscode.window.showWarningMessage("Anamnesis: no AI Context name to copy.");
          return;
        }
        await vscode.env.clipboard.writeText(name);
        vscode.window.showInformationMessage(`Anamnesis: copied AI Context name "${name}".`);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.editAiContext",
      async (item?: AiContextRecordTreeItem | string) => {
        const id = typeof item === "string" ? item : item?.recordId;
        if (!id) {
          vscode.window.showWarningMessage("Anamnesis: no AI Context record selected.");
          return;
        }
        await AiContextPanel.createOrShow(context.extensionUri, id, "edit", () => {
          aiContextProvider.refresh();
        });
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.deleteAiContext",
      async (item?: AiContextRecordTreeItem) => {
        const id = item instanceof AiContextRecordTreeItem ? item.recordId : "";
        const name = item instanceof AiContextRecordTreeItem ? item.projectName : "this record";
        if (!id) {
          return;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Delete AI Context for "${name}"?`,
          { modal: true },
          "Delete"
        );
        if (confirm !== "Delete") {
          return;
        }
        try {
          await deleteAiContext(id);
          vscode.window.showInformationMessage(`Anamnesis: deleted AI Context "${name}".`);
          aiContextProvider.refresh();
        } catch (err) {
          vscode.window.showErrorMessage(
            `Anamnesis: delete failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openCredentialSet", async (id?: string, locked?: boolean) => {
      if (!id) {
        vscode.window.showWarningMessage("Anamnesis: no credential set selected.");
        return;
      }
      const onSaved = () => {
        credentialsProvider.refresh();
      };
      if (locked === true) {
        CredentialsPanel.closeIf(id);
        await CredentialsViewPanel.createOrShow(context.extensionUri, id);
        return;
      }
      await CredentialsPanel.createOrShow(context.extensionUri, id, onSaved);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.copyCredentialSetName",
      async (item?: CredentialSetTreeItem) => {
        const name = item instanceof CredentialSetTreeItem ? item.setName.trim() : "";
        if (!name) {
          vscode.window.showWarningMessage("Anamnesis: no credential name to copy.");
          return;
        }
        await vscode.env.clipboard.writeText(name);
        vscode.window.showInformationMessage(`Anamnesis: copied credential name "${name}".`);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.lockCredentialSet",
      async (item?: CredentialSetTreeItem) => {
        await setCredentialLock(item, true);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.unlockCredentialSet",
      async (item?: CredentialSetTreeItem) => {
        await setCredentialLock(item, false);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.deleteCredentialSet",
      async (item?: CredentialSetTreeItem | string) => {
        const id = typeof item === "string" ? item : item?.credentialId;
        const name = item instanceof CredentialSetTreeItem ? item.setName : "this credential set";
        if (!id) {
          return;
        }
        if (item instanceof CredentialSetTreeItem && item.locked) {
          vscode.window.showWarningMessage(
            "Anamnesis: unlock this credential set before deleting it."
          );
          return;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Delete credential set "${name}"?\nThis cannot be undone.`,
          { modal: true },
          "Delete"
        );
        if (confirm !== "Delete") {
          return;
        }
        try {
          await deleteCredentialSet(id);
          vscode.window.showInformationMessage(`Anamnesis: deleted credentials "${name}".`);
          CredentialsViewPanel.closeIf(id);
          credentialsProvider.refresh();
        } catch (err) {
          vscode.window.showErrorMessage(
            `Anamnesis: delete failed: ${err instanceof Error ? err.message : err}`
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openProjectPrompts", async (tag?: string) => {
      if (!tag) {
        vscode.window.showWarningMessage("Anamnesis: no project selected.");
        return;
      }
      await PromptsPanel.createOrShow(context.extensionUri, tag);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.openSettings", (section?: unknown) => {
      SettingsPanel.createOrShow(context.extensionUri, context, section === "build" ? "build" : undefined);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.createGraph", async (uri?: vscode.Uri) => {
      const folderUri = await resolveFolderUri(uri);
      if (!folderUri) {
        return;
      }
      try {
        const { projectName, savedTo } = await generateAndUpload(folderUri, context.extensionPath);
        refreshAllViews();
        const where =
          savedTo === "local"
            ? " and saved on this machine (local mode). It uploads automatically when Anamnesis Cloud is reachable"
            : "";
        const view = await vscode.window.showInformationMessage(
          `Anamnesis: knowledge graph created for "${projectName}"${where}.`,
          "View Knowledge Graph"
        );
        if (view === "View Knowledge Graph") {
          await GraphPanel.createOrShow(context.extensionUri, projectName);
        }
      } catch (err) {
        vscode.window.showErrorMessage(
          `Anamnesis: create failed: ${err instanceof Error ? err.message : err}`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.viewGraph", async (uri?: vscode.Uri) => {
      const folderUri = await resolveFolderUri(uri);
      if (!folderUri) {
        return;
      }
      const projectName = path.basename(folderUri.fsPath);
      await GraphPanel.createOrShow(context.extensionUri, projectName);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.viewPrompts", async (uri?: vscode.Uri) => {
      const folderUri = await resolveFolderUri(uri);
      if (!folderUri) {
        return;
      }
      const projectName = path.basename(folderUri.fsPath);
      await PromptsPanel.createOrShow(context.extensionUri, projectName);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "anamnesis.deleteProject",
      async (item?: ProjectTreeItem | string) => {
        const tag = typeof item === "string" ? item : item?.tag;
        if (!tag || tag === "configure" || tag === "none") {
          return;
        }
        if (item instanceof ProjectTreeItem && item.shared) {
          vscode.window.showWarningMessage(
            `Anamnesis: "${tag}" is a shared project and cannot be deleted.`
          );
          return;
        }
        const isLocal = item instanceof ProjectTreeItem && item.local;
        const confirm = await vscode.window.showWarningMessage(
          isLocal
            ? `Delete the local knowledge graph for "${tag}"?\nIt is stored on this machine and has not been uploaded. This cannot be undone.`
            : `Delete the knowledge graph for "${tag}" from Anamnesis Cloud?\nThis removes the graph from Redis and the repository record. This cannot be undone.`,
          { modal: true },
          "Delete"
        );
        if (confirm !== "Delete") {
          return;
        }
        try {
          const res = await deleteGraph(tag);
          vscode.window.showInformationMessage(
            `Anamnesis: deleted ${tag} (removed: ${res.deleted.join(", ") || "nothing"}).`
          );
          projectsProvider.refresh();
          if (GraphPanel.current && GraphPanel.current.tag === tag) {
            GraphPanel.current.dispose();
          }
        } catch (err) {
          vscode.window.showErrorMessage(
            `Anamnesis: delete failed: ${err instanceof Error ? err.message : err}`
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.registerAiTools", async () => {
      await context.globalState.update(AI_TOOLS_DISABLED_KEY, false);
      await runRegisterAiTools();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.unregisterAiTools", async () => {
      try {
        await context.globalState.update(AI_TOOLS_DISABLED_KEY, true);
        const res = unregisterAiTools();
        if (!res.mcpRemoved && !res.skillRemoved) {
          vscode.window.showInformationMessage("Anamnesis: AI tools were not registered.");
          return;
        }
        vscode.window.showInformationMessage(
          `Anamnesis: removed the AI tools (MCP + skill) from ${res.ideLabel}. Reload the window to apply.` +
            (res.claudeCodeKeptFor.length ? ` Claude Code keeps them, because they are still installed in ${res.claudeCodeKeptFor.join(" and ")}.` : "")
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Anamnesis: failed to remove AI tools: ${err instanceof Error ? err.message : err}`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("anamnesis")) {
        projectsProvider.refresh();
        projectPromptsProvider.refresh();
        credentialsProvider.refresh();
        aiContextProvider.refresh();
        diagrams?.reset();
        diagrams?.refresh();
        if (GraphPanel.current) {
          GraphPanel.current.refresh();
        }
        void syncAiToolsIfEnabled(context);
      }
    })
  );

  // Bottom right: Anamnesis Cloud connectivity, then this IDE's MCP gateway.
  statusItem = vscode.window.createStatusBarItem("anamnesis.cloud", vscode.StatusBarAlignment.Right, 101);
  statusItem.name = "Anamnesis Cloud";
  statusItem.command = "anamnesis.checkConnection";
  mcpItem = vscode.window.createStatusBarItem("anamnesis.mcp", vscode.StatusBarAlignment.Right, 100);
  mcpItem.name = "Anamnesis MCP Tools";
  mcpItem.command = "anamnesis.showStatus";
  context.subscriptions.push(statusItem, mcpItem);
  updateStatus();
  statusItem.show();
  mcpItem.show();
  // Keep the pending-item count and the gateway health fresh.
  const statusTimer = setInterval(() => void refreshGatewayHealth(), 15_000);
  context.subscriptions.push({ dispose: () => clearInterval(statusTimer) });

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.showStatus", () => showStatusDetails()),
    vscode.commands.registerCommand("anamnesis.restartMcpGateway", async () => {
      gatewayHealth = undefined;
      gatewayError = undefined;
      updateStatus();
      try {
        await stopCredentialsMcpServer();
        await startCredentialsMcpServer();
        await syncAiToolsIfEnabled(context);
        await refreshGatewayHealth();
        vscode.window.showInformationMessage(
          `Anamnesis: MCP gateway restarted for ${getGatewayIdentity().label}. In Claude Code, run /mcp if it does not reconnect.`
        );
      } catch (err) {
        gatewayError = err instanceof Error ? err.message : String(err);
        await refreshGatewayHealth();
        vscode.window.showErrorMessage(`Anamnesis: could not restart the MCP gateway: ${gatewayError}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anamnesis.checkConnection", async () => {
      statusItem.text = "$(sync~spin) Anamnesis Cloud";
      const state = await probe();
      updateStatus();
      void refreshGatewayHealth();
      if (state.mode === "cloud") {
        const ran = await runSync(true);
        if (!ran) {
          vscode.window.showInformationMessage(`Anamnesis: connected to Anamnesis Cloud. ${state.detail}`);
        }
      } else {
        vscode.window.showWarningMessage(
          `Anamnesis: local mode. ${describeReason(state.reason)}. ${state.detail}`
        );
      }
    }),
    vscode.commands.registerCommand("anamnesis.syncLocalData", async () => {
      const state = await probe();
      if (state.mode !== "cloud") {
        vscode.window.showWarningMessage(
          `Anamnesis: cannot sync. ${describeReason(state.reason)}. Local data stays on this machine.`
        );
        return;
      }
      const ran = await runSync(true);
      if (!ran) {
        vscode.window.showInformationMessage("Anamnesis: nothing to sync. The local store is empty.");
      }
    }),
    onDidChangeMode((state) => {
      updateStatus();
      void refreshGatewayHealth();
      refreshAllViews();
      if (state.mode === "cloud") {
        diagrams?.connected();
        void runSync(false);
      } else if (state.reason === "unreachable") {
        vscode.window.showWarningMessage(
          "Anamnesis: Anamnesis Cloud is unreachable. Switched to local mode: changes are saved on this machine and upload automatically when the connection returns."
        );
      }
    })
  );

  // The local MCP gateway serves agents in both modes, so start it regardless
  // of credentials, then refresh every MCP config (VS Code, Cursor, Claude Code).
  void initModeMonitor(context).then((state) => {
    updateStatus();
    refreshAllViews();
    if (state.mode === "cloud") {
      diagrams?.connected();
      void runSync(false);
    }
  });
  void startCredentialsMcpServer()
    .then(() => {
      setGatewayPort(context);
      return syncAiToolsIfEnabled(context);
    })
    .catch((err) => {
      gatewayError = err instanceof Error ? err.message : String(err);
      console.error("Anamnesis: could not start local MCP gateway:", gatewayError);
    })
    .finally(() => void refreshGatewayHealth());
}

let statusItem: vscode.StatusBarItem;
let mcpItem: vscode.StatusBarItem;
let gatewayHealth: GatewayHealth | undefined;
let syncing = false;

/** Record id / name / version for version commands, from a record row, a version row or nothing. */
function versionTarget(
  item: AiContextRecordTreeItem | AiContextVersionTreeItem | undefined
): { id: string; projectName: string; version?: number } | undefined {
  if (item instanceof AiContextVersionTreeItem) {
    return { id: item.recordId, projectName: item.projectName, version: item.version };
  }
  if (item instanceof AiContextRecordTreeItem) {
    return { id: item.recordId, projectName: item.projectName };
  }
  vscode.window.showWarningMessage("Anamnesis: select an AI Context record or version in the AI Context view.");
  return undefined;
}

async function withVersionErrors(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    vscode.window.showErrorMessage(`Anamnesis: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function refreshAllViews(): void {
  projectsProvider?.refresh();
  projectPromptsProvider?.refresh();
  credentialsProvider?.refresh();
  aiContextProvider?.refresh();
  diagrams?.refresh();
  GraphPanel.current?.refresh();
  accountView?.update();
}

// ---- Status bar (bottom right): Anamnesis Cloud + this IDE's MCP gateway ----

type Light = "green" | "yellow" | "red" | "grey";
const DOT: Record<Light, string> = { green: "🟢", yellow: "🟡", red: "🔴", grey: "⚪" };

interface StatusRow {
  service: string;
  light: Light;
  status: string;
  servedBy: string;
}

function paint(item: vscode.StatusBarItem, light: Light): void {
  item.color = light === "green" ? new vscode.ThemeColor("charts.green") : undefined;
  item.backgroundColor =
    light === "yellow"
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : light === "red"
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : undefined;
}

type GatewaySlot = GatewayHealth["app"] | GatewayHealth["shared"];

function gatewayState(slot: GatewaySlot | undefined): { light: Light; status: string } {
  if (!slot) {
    return gatewayError
      ? { light: "red", status: `Not running: ${gatewayError}` }
      : { light: "grey", status: "Starting…" };
  }
  if (slot.role === "down") return { light: "red", status: "Not running" };
  if (slot.role === "unavailable") return { light: "red", status: `Port ${slot.port} is used by another program` };
  if (slot.peer?.mode === "local") {
    const reason = describeReason(slot.peer.reason as ModeState["reason"]);
    return { light: "yellow", status: `Local store${reason ? ` (${reason})` : ""}` };
  }
  if (slot.peer?.mode === "cloud") return { light: "green", status: "Cloud" };
  return { light: "green", status: "Running (busy)" };
}

function servedByLabel(slot: GatewaySlot | undefined): string {
  if (!slot?.port) return "—";
  const where = `127.0.0.1:${slot.port}`;
  if (slot.role === "owner") return `this window · ${where}`;
  if (slot.peer) return `${slot.peer.ide}${slot.peer.pid ? ` (pid ${slot.peer.pid})` : ""} · ${where}`;
  return `another window · ${where}`;
}

function statusRows(): StatusRow[] {
  const state = getModeState();
  const pending = localPendingCount();
  const cloudLight: Light = state.mode === "cloud" ? "green" : state.reason === "auth-failed" ? "red" : "yellow";
  const rows: StatusRow[] = [
    {
      service: "Anamnesis Cloud",
      light: cloudLight,
      status: state.mode === "cloud" ? "Connected" : `Local mode: ${describeReason(state.reason)}`,
      servedBy: config().serverUrl || "not configured",
    },
    {
      service: "Sidebar: graphs, prompts, AI Context, credentials, diagrams",
      light: state.mode === "cloud" ? "green" : "yellow",
      status:
        state.mode === "cloud"
          ? `Cloud${pending ? ` (+${pending} local item(s) to upload)` : ""}`
          : `Local store (${pending} item(s) to upload later)`,
      servedBy: state.mode === "cloud" ? "Anamnesis Cloud" : localRoot(),
    },
  ];
  const app = gatewayHealth?.app;
  const appState = gatewayState(app);
  rows.push(
    {
      service: "MCP anamnesis (graphs + AI Context)",
      light: appState.light,
      status: appState.status === "Cloud" ? "Cloud relay" : appState.status,
      servedBy: servedByLabel(app),
    },
    {
      service: "MCP anamnesis-credentials",
      light: appState.light,
      status: appState.status === "Cloud" ? "Cloud credential sets" : appState.status,
      servedBy: servedByLabel(app),
    }
  );
  const drawing = diagramStatus();
  // A window from before 1.5.0 that owns the gateway knows no diagrams, and tells no version.
  const isOldOwner = app?.role === "follower" && app.peer !== undefined && !app.peer.version;
  rows.push({
    service: "MCP anamnesis-diagram",
    light: appState.light === "green" && (isOldOwner || !drawing.isFine) ? "yellow" : appState.light,
    status: isOldOwner ? "Another window still runs an older version of this extension: reload all windows" : appState.light === "green" ? drawing.text : appState.status,
    servedBy: servedByLabel(app),
  });
  const shared = gatewayHealth?.shared;
  const sharedState = gatewayState(shared);
  rows.push({
    service: "MCP for Claude Code outside the IDEs",
    light: shared?.role === "unavailable" ? "yellow" : sharedState.light,
    status:
      shared?.role === "unavailable"
        ? `Port ${shared.port} taken by another program; the gateway of an IDE is used instead`
        : sharedState.status,
    servedBy: servedByLabel(shared),
  });
  return rows;
}

function statusTooltip(): vscode.MarkdownString {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**Anamnesis** · ${cell(getGatewayIdentity().label)}\n\n`);
  md.appendMarkdown("| | Service | Status | Served by |\n|---|---|---|---|\n");
  for (const r of statusRows()) {
    md.appendMarkdown(`| ${DOT[r.light]} | ${cell(r.service)} | ${cell(r.status)} | ${cell(r.servedBy)} |\n`);
  }
  md.appendMarkdown(
    "\n🟢 cloud · 🟡 local, this machine only · 🔴 not available\n\n" +
      "Click **Anamnesis Cloud** to re-check the connection, **MCP** for details and restart."
  );
  return md;
}

/** Data for the Account view (same sources as the status bar). */
function accountSnapshot(): AccountSnapshot {
  const state = getModeState();
  const pending = localPendingCount();
  const u = state.user;
  const fullName = u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() : "";
  let host = config().serverUrl;
  try {
    host = new URL(host).host;
  } catch {
    /* keep as typed */
  }
  const app = gatewayState(gatewayHealth?.app);
  return {
    user: u ? { name: fullName || u.email || u.userId, email: u.email, role: u.role, keyName: u.keyName, userId: u.userId } : undefined,
    cloud:
      state.mode === "cloud"
        ? { light: "green", title: "Connected to cloud", detail: host, server: config().serverUrl }
        : {
            light: state.reason === "auth-failed" ? "red" : "yellow",
            title: "Working locally",
            detail: `${describeReason(state.reason)}${pending ? ` · ${pending} to upload` : ""}`,
            server: config().serverUrl || "No server configured",
          },
    mcp: {
      light: app.light,
      title: app.light === "green" ? "MCP tools ready" : app.light === "yellow" ? "MCP tools: local" : app.light === "red" ? "MCP tools down" : "MCP starting",
      detail: gatewayHealth?.app?.port ? `${app.status} · port ${gatewayHealth.app.port}` : app.status,
    },
    pending,
    syncing,
    ide: getGatewayIdentity().label,
  };
}

function updateStatus(): void {
  accountView?.update();
  if (!statusItem || !mcpItem) return;
  const state = getModeState();
  const tooltip = statusTooltip();

  if (syncing) {
    statusItem.text = "$(sync~spin) Anamnesis: Syncing";
    paint(statusItem, "grey");
  } else if (state.mode === "cloud") {
    statusItem.text = "$(cloud) Anamnesis Cloud";
    paint(statusItem, "green");
  } else {
    const pending = localPendingCount();
    statusItem.text = `$(device-desktop) Anamnesis: Local${pending ? ` (${pending})` : ""}`;
    paint(statusItem, state.reason === "auth-failed" ? "red" : "yellow");
  }
  statusItem.tooltip = tooltip;

  const app = gatewayState(gatewayHealth?.app);
  mcpItem.text =
    app.light === "grey"
      ? "$(loading~spin) MCP"
      : app.light === "red"
        ? "$(plug) MCP: Down"
        : app.light === "yellow"
          ? "$(plug) MCP: Local"
          : "$(plug) MCP";
  paint(mcpItem, app.light);
  mcpItem.tooltip = tooltip;
}

let gatewayError: string | undefined;
let healthRun: Promise<void> | undefined;

/** Probe this IDE's gateway and the shared one, then repaint. */
function refreshGatewayHealth(): Promise<void> {
  if (!healthRun) {
    healthRun = (async () => {
      try {
        if (!getCredentialsMcpInfo()) {
          gatewayHealth = undefined; // still starting, or failed (gatewayError)
          return;
        }
        gatewayError = undefined;
        gatewayHealth = await checkGatewayHealth();
      } catch {
        // keep the last result
      } finally {
        healthRun = undefined;
        updateStatus();
      }
    })();
  }
  return healthRun;
}

async function showStatusDetails(): Promise<void> {
  await refreshGatewayHealth();
  type Item = vscode.QuickPickItem & { command?: string };
  const items: Item[] = [
    { label: "Status", kind: vscode.QuickPickItemKind.Separator },
    ...statusRows().map((r) => ({
      label: `${DOT[r.light]} ${r.service}`,
      description: r.status,
      detail: `Served by: ${r.servedBy}`,
    })),
    { label: "Actions", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(debug-restart) Restart MCP gateway", command: "anamnesis.restartMcpGateway" },
    { label: "$(cloud) Check Cloud Connection", command: "anamnesis.checkConnection" },
    { label: "$(tools) Install MCP & Skill", command: "anamnesis.registerAiTools" },
  ];
  const pick = await vscode.window.showQuickPick(items, {
    title: `Anamnesis status · ${getGatewayIdentity().label}`,
    placeHolder: "🟢 cloud · 🟡 local, this machine only · 🔴 not available",
  });
  if (pick?.command) {
    await vscode.commands.executeCommand(pick.command);
  }
}

const CONFLICT_LABEL: Record<ConflictKind, string> = {
  graph: "Knowledge graph",
  aiContext: "AI Context",
  credentials: "Credential set",
  diagram: "Diagram",
};

/**
 * Upload the local store to the cloud. Returns false when there was nothing
 * to do. `manual` shows a message even when another window is syncing.
 */
async function runSync(manual: boolean): Promise<boolean> {
  if (syncing || localStoreEmpty()) {
    return false;
  }
  if (!manual && localPendingCount() === localCounts().diagrams) {
    // Nothing to do, and nothing to tell, while the server does not store diagrams.
    await fetchDiagrams().catch(() => undefined);
    if (!diagramsSupported() || syncing) return false;
  }
  syncing = true;
  updateStatus();
  try {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Anamnesis: uploading local data", cancellable: false },
      (progress) =>
        syncLocalToCloud({
          progress: (message) => progress.report({ message }),
          diagramUploaded: (from, to) => {
            if (!isOpenHere(from)) moveDraft(from, to);
            announce({ id: from, kind: "uploaded", to });
          },
          askConflict: async (kind, name, renamedTo) => {
            const pick = await vscode.window.showQuickPick(
              [
                kind === "aiContext" || kind === "diagram"
                  ? {
                      label: "Add as new cloud versions",
                      description: "The local versions become the newest cloud versions (older ones stay in history)",
                      choice: "overwrite" as const,
                    }
                  : { label: "Overwrite cloud", description: "Replace the cloud copy with the local one", choice: "overwrite" as const },
                { label: "Keep both", description: `Upload the local copy as "${renamedTo}"`, choice: "rename" as const },
                { label: "Skip", description: "Keep it on this machine for now (asked again next sync)", choice: "skip" as const },
              ],
              {
                title: `${CONFLICT_LABEL[kind]} "${name}" already exists in Anamnesis Cloud`,
                placeHolder: "Choose how to upload the local copy",
                ignoreFocusOut: true,
              }
            );
            return pick?.choice ?? "skip";
          },
        })
    );
    if (!result) {
      if (manual) {
        vscode.window.showInformationMessage("Anamnesis: another window is already uploading local data.");
      }
      return true;
    }
    const parts = [`uploaded ${result.uploaded}`];
    if (result.skipped) parts.push(`skipped ${result.skipped} (kept on this machine)`);
    if (result.failed) parts.push(`failed ${result.failed}`);
    const summary = `Anamnesis: local data sync ${result.aborted ? "stopped" : "finished"}: ${parts.join(", ")}.`;
    if (result.failed || result.aborted) {
      vscode.window.showWarningMessage(`${summary}\n${result.errors.slice(0, 5).join("\n")}`);
    } else if (result.uploaded || result.skipped) {
      vscode.window.showInformationMessage(summary);
    }
    return true;
  } catch (err) {
    vscode.window.showErrorMessage(
      `Anamnesis: local data sync failed: ${err instanceof Error ? err.message : err}`
    );
    return true;
  } finally {
    syncing = false;
    updateStatus();
    refreshAllViews();
  }
}

async function syncAiToolsIfEnabled(context: vscode.ExtensionContext): Promise<void> {
  if (context.globalState.get<boolean>(AI_TOOLS_DISABLED_KEY)) {
    return;
  }
  try {
    await syncAiToolsSilently();
  } catch (err) {
    console.error(
      "Anamnesis: could not auto-register AI tools:",
      err instanceof Error ? err.message : err
    );
  }
}

async function runRegisterAiTools(): Promise<boolean> {
  try {
    const res = await registerAiTools();
    if (res.claudeCodeError) {
      vscode.window.showWarningMessage(`Anamnesis: Claude Code MCP config not updated: ${res.claudeCodeError}`);
    }
    const targets = [res.ideLabel, ...(res.claudeCode ? ["Claude Code"] : [])].join(", ");
    const reload = await vscode.window.showInformationMessage(
      `Anamnesis: MCP and skill installed for ${targets}. Reload the window so the IDE picks them up (in Claude Code, run /mcp to reconnect).`,
      "Reload Window"
    );
    if (reload === "Reload Window") {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
    return res.mcpUpdated;
  } catch (err) {
    vscode.window.showErrorMessage(
      `Anamnesis: could not enable AI tools: ${err instanceof Error ? err.message : err}`
    );
    return false;
  }
}

async function pickTag(): Promise<string | undefined> {
  const { serverUrl, clientId, secretKey } = config();
  if (!serverUrl || !clientId || !secretKey) {
    vscode.window.showWarningMessage(
      "Anamnesis: credentials are not configured. Open the Anamnesis Settings panel to set Client Id and Secret Key."
    );
    return undefined;
  }
  try {
    const { projects } = await fetchProjects();
    const seen = new Set<string>();
    const tags: { label: string; description: string }[] = [];
    for (const p of projects) {
      const tag = (p.graph_tag as string) || (p.project_name as string);
      if (!tag || seen.has(tag) || typeof p.nodes !== "number") continue;
      seen.add(tag);
      tags.push({
        label: tag,
        description: `${p.nodes}n / ${p.edges}e`,
      });
    }
    if (tags.length === 0) {
      vscode.window.showWarningMessage(
        "Anamnesis: no projects found. Create a knowledge graph first."
      );
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(tags, {
      placeHolder: "Select a project graph to open",
    });
    return picked?.label;
  } catch {
    return undefined;
  }
}

async function resolveFolderUri(uri?: vscode.Uri): Promise<vscode.Uri | undefined> {
  if (uri && uri.fsPath) {
    return uri;
  }
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length === 1) {
    return folders[0].uri;
  }
  const picked = await vscode.window.showWorkspaceFolderPick({
    placeHolder: "Select a workspace folder",
  });
  return picked?.uri;
}

function relativizeUri(uri?: vscode.Uri): string | undefined {
  if (!uri) return undefined;
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (ws) {
    return vscode.workspace.asRelativePath(uri, false);
  }
  return uri.fsPath;
}

export function deactivate(): Promise<void> {
  if (GraphPanel.current) {
    GraphPanel.current.dispose();
  }
  // Credential files this window wrote for agents; files of other windows expire on their own.
  try {
    deleteOwnExports({ pid: process.pid });
  } catch {
    /* the sweep in another window or the next start removes them */
  }
  // Returned so the IDE waits: the release tells other windows to take over at once.
  return stopCredentialsMcpServer();
}
