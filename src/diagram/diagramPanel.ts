import * as path from "path";
import * as vscode from "vscode";
import {
  diagramConflictOf,
  DiagramDetail,
  DiagramRow,
  fetchDiagram,
  fetchDiagramIfNewer,
  fetchDiagramVersion,
  fetchDiagramVersions,
  isApiStatus,
  isLocalId,
  isNetworkError,
} from "../api";
import { relativeTime } from "../aiContextVersions";
import { getModeState, onDidChangeMode } from "../mode";
import { BAR_CHANNEL, BarAction, BarState, FromBar, tabHtml } from "./diagramBar";
import {
  DiagramEvent,
  diagramSettings,
  onDiagramEvent,
  onDiagramSetting,
  readDraft,
  referenceOf,
  registerTab,
  removeDraft,
  restoreRevision,
  saveDiagramSetting,
  saveDocument,
  uploadDraft,
  writeDraft,
} from "./diagramStore";
import { appFolder } from "./engine";
import { DiagramInfo, FromApp, HOST_API, HOST_CHANNEL, ToApp } from "./hostMessages";

/**
 * The tab of one diagram: the diagram application in a webview, and the bar above it.
 *
 * The application sends each edit half a second after it was made. It is written to a draft file at once, and to the
 * cloud when two seconds pass without another one, so nothing is lost when the connection or the IDE stops. When
 * somebody else stored a newer revision, the application gets it, joins it with the edits made here, and sends the
 * result, which is then stored on the newest revision. All of that runs one after the other (`run`).
 */

export const DIAGRAM_VIEW = "anamnesis.diagram";

const SAVE_DELAY_MS = 2_000;
/** Somebody who draws without a pause gets a revision this often. */
const SAVE_AT_LEAST_MS = 10_000;
const LOOK_EVERY_MS = 30_000;
const FLUSH_WAIT_MS = 1_500;
const MAX_FILE_BYTES = 200 * 1024 * 1024;

type Change = Extract<FromApp, { type: "change" }>;

const tabs = new Set<DiagramTab>();

/** The tab in front in this window. */
export const activeTab = (): DiagramTab | undefined => [...tabs].find(({ panel }) => panel.active);

/** A tab that an agent opens does not take the keyboard away, and does not cover a chat that is open as an editor. */
function columnFor(isByAgent: boolean): vscode.ViewColumn {
  const inFront = vscode.window.tabGroups?.activeTabGroup.activeTab?.input;
  return isByAgent && inFront instanceof vscode.TabInputWebview && !inFront.viewType.endsWith(DIAGRAM_VIEW) ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
}

export function openDiagram(id: string, { elements = [], isByAgent = false }: { elements?: string[]; isByAgent?: boolean } = {}): DiagramTab {
  let tab = [...tabs].find((one) => one.id === id);
  if (tab) {
    tab.panel.reveal(undefined, isByAgent);
  } else {
    const panel = vscode.window.createWebviewPanel(DIAGRAM_VIEW, "Diagram", { viewColumn: columnFor(isByAgent), preserveFocus: isByAgent }, { retainContextWhenHidden: true });
    tab = new DiagramTab(panel, id);
  }
  if (elements.length) tab.show(elements);
  return tab;
}

/** Tabs that were open when the window was closed or loaded anew. */
export const diagramSerializer: vscode.WebviewPanelSerializer = {
  async deserializeWebviewPanel(panel, state) {
    const id = (state as { id?: unknown } | undefined)?.id;
    if (typeof id === "string" && id && ![...tabs].some((tab) => tab.id === id)) new DiagramTab(panel, id);
    else panel.dispose();
  },
};

const themeNow = (): "light" | "dark" =>
  [vscode.ColorThemeKind.Light, vscode.ColorThemeKind.HighContrastLight].includes(vscode.window.activeColorTheme.kind) ? "light" : "dark";

const FILTER_NAMES: Record<string, string> = { png: "PNG picture", svg: "SVG picture", pdf: "PDF", md: "Markdown", json: "JSON", gif: "Animated GIF", mp4: "MP4 video" };

export class DiagramTab {
  /** What is stored. `document` is the state of `revision`. Undefined until it was loaded once. */
  private row: DiagramDetail | undefined;
  /** The newest edit that is not stored yet. It is in the draft file as well. */
  private change: Change | undefined;
  private changedSince = 0;
  /** The tab was opened without a connection, so what the application took for the stored state is a draft. */
  private isOnDraft = false;
  private round = 0;
  /** The application is on the screen and listens. */
  private isReady = false;
  private isClosed = false;
  /** Revision of the earlier version that is shown. */
  private shown: number | undefined;
  /** No version before the one on the screen is kept. */
  private isOldest = false;
  private toShow: string[] = [];
  private refusedName = "";
  private saveTimer: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private lastFlush = 0;
  private readonly flushes = new Map<number, () => void>();
  private readonly lastSettings = new Map<string, string>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private registration: { dispose(): void };
  private bar: BarState;

  constructor(
    readonly panel: vscode.WebviewPanel,
    public id: string
  ) {
    tabs.add(this);
    this.registration = registerTab(id, this);
    this.bar = { id, label: "", status: "Loading…", tone: "busy", canOlder: false, canNewer: false, isPicking: false };
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(appFolder())] };
    const poll = setInterval(() => this.look(), LOOK_EVERY_MS);
    this.subscriptions.push(
      panel.webview.onDidReceiveMessage((message) => void this.receive(message)),
      panel.onDidDispose(() => this.close()),
      panel.onDidChangeViewState(() => panel.active && this.look()),
      vscode.window.onDidChangeWindowState(({ focused }) => focused && this.look()),
      vscode.window.onDidChangeActiveColorTheme(() => this.post({ type: "ide-theme", theme: themeNow() })),
      onDiagramSetting((key, value) => {
        if (this.lastSettings.get(key) !== value) this.post({ type: "setting", key, value });
      }),
      onDiagramEvent((event) => this.follow(event)),
      onDidChangeMode(({ mode }) => mode === "cloud" && this.look()),
      { dispose: () => clearInterval(poll) }
    );
    this.render();
  }

  // ---------------------------------------------------------------- what others call

  get document(): string | undefined {
    return this.change?.document ?? this.row?.document;
  }

  get stored(): DiagramRow | undefined {
    return this.row;
  }

  /** Goes to elements and lights them up. */
  show(elements: string[]): void {
    this.toShow = elements;
    if (this.isReady) this.showNow();
  }

  /** Stores what was changed until now. */
  async flush(): Promise<void> {
    await this.flushApp();
    await this.run(() => this.store());
  }

  /** Reads the stored diagram again. Page, zoom and selection stay. */
  async reload(): Promise<void> {
    if (!this.isReady) return this.render();
    if (this.shown !== undefined) return this.showRevision(undefined);
    await this.flush();
    await this.run(() => this.takeNewest(true));
  }

  /** Builds the page anew, like a new browser tab. */
  async reloadApp(): Promise<void> {
    await this.flush();
    this.render();
  }

  // ---------------------------------------------------------------- running one after the other

  private run(task: () => Promise<void> | void): Promise<void> {
    this.queue = this.queue.then(() => (this.isClosed ? undefined : task())).catch((err) => this.tell({ status: err instanceof Error ? err.message : String(err), tone: "error" }));
    return this.queue;
  }

  // ---------------------------------------------------------------- page and bar

  private render(): void {
    this.isReady = false;
    this.shown = undefined;
    this.isOldest = false;
    this.tell({ status: "Loading…", tone: "busy", version: undefined, note: undefined, isPicking: false });
    try {
      this.panel.webview.html = tabHtml(this.panel.webview, (file) => this.panel.webview.asWebviewUri(vscode.Uri.file(path.join(appFolder(), file))));
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.panel.webview.html = `<p style="padding: 24px">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`;
    }
  }

  private post(message: ToApp): void {
    if (!this.isClosed) void this.panel.webview.postMessage({ channel: HOST_CHANNEL, api: HOST_API, ...message });
  }

  private tell(change: Partial<Pick<BarState, "status" | "tone" | "version" | "isPicking" | "note">>): void {
    if (this.isClosed) return;
    const row = this.row;
    this.panel.title = row?.name ?? "Diagram";
    this.bar = {
      ...this.bar,
      ...change,
      id: this.id,
      label: row ? `${row.projectName} / ${row.name} · revision ${row.revision}` : "",
      canOlder: !this.isOldest && (this.shown ?? row?.revision ?? 1) > 1,
      canNewer: this.shown !== undefined,
    };
    void this.panel.webview.postMessage({ channel: BAR_CHANNEL, state: this.bar });
  }

  private tellSaved(): void {
    this.tell({ status: isLocalId(this.id) ? "Saved on this machine, not uploaded yet" : "Saved", tone: "good" });
  }

  private info = (row: DiagramRow): DiagramInfo => ({ id: row._id, project: row.projectName, revision: row.revision });

  // ---------------------------------------------------------------- loading

  /** The application asks for its diagram. */
  private async load(): Promise<void> {
    this.round = 0;
    let document: string;
    try {
      this.row = await uploadDraft(this.id);
      this.change = undefined;
      this.isOnDraft = false;
      document = this.row.document;
    } catch (err) {
      const draft = readDraft(this.id);
      if (isApiStatus(err, 404)) return this.tell({ note: "This diagram does not exist any more.", status: "", tone: "error" });
      if (draft) {
        const { projectName, name, baseRevision } = draft;
        this.row = { pages: 0, shapes: 0, lines: 0, size: 0, ...this.row, _id: this.id, projectName, name, revision: baseRevision, document: draft.base };
        this.change = { type: "change", document: draft.document, name, sequence: 0, round: 0 };
        this.isOnDraft = true;
        document = draft.document;
      } else if (this.row) {
        document = this.row.document;
      } else {
        const reason = isNetworkError(err) ? "Anamnesis Cloud cannot be reached at the moment." : err instanceof Error ? err.message : String(err);
        return this.tell({ note: `The diagram could not be loaded. ${reason}`, status: "", tone: "error" });
      }
    }
    this.post({ type: "init", settings: diagramSettings(), ideTheme: themeNow(), document, info: this.info(this.row), isReadOnly: false });
    if (this.change) this.tellWaiting();
    else this.tellSaved();
  }

  private started(): void {
    this.isReady = true;
    this.showNow();
    // Something may have happened between the answer of the cloud and now.
    void this.run(() => this.takeNewest());
  }

  private showNow(): void {
    if (this.toShow.length) this.post({ type: "command", command: { name: "show", elementIds: this.toShow } });
    this.toShow = [];
  }

  // ---------------------------------------------------------------- saving

  private takeChange(change: Change): void {
    // An edit of an older round was made before a newer state arrived. The joined one follows.
    if (!this.row || this.shown !== undefined || change.round !== this.round) return;
    if (!this.change) this.changedSince = Date.now();
    this.change = change;
    this.keepDraft();
    this.tell({ status: "Saving…", tone: "busy" });
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.run(() => this.store()), Math.max(0, Math.min(SAVE_DELAY_MS, this.changedSince + SAVE_AT_LEAST_MS - Date.now())));
  }

  private keepDraft(): void {
    if (!this.row || !this.change) return;
    const { document, revision, projectName, name } = this.row;
    writeDraft({ id: this.id, base: document, baseRevision: revision, document: this.change.document, projectName, name });
  }

  private tellWaiting(): void {
    this.tell({ status: "No connection. Your changes are kept on this machine", tone: "warning" });
  }

  private async store(): Promise<void> {
    clearTimeout(this.saveTimer);
    const { change, row } = this;
    if (!change || !row) return;
    try {
      if (this.isOnDraft) {
        this.keepDraft();
        const newest = await uploadDraft(this.id);
        this.isOnDraft = false;
        return this.handOver(newest);
      }
      const name = change.name.trim();
      const isRenamed = Boolean(name) && name !== row.name && name !== this.refusedName;
      const saved = await saveDocument(this.id, { document: change.document, baseRevision: row.revision, source: "ide", ...(isRenamed ? { name } : {}) });
      this.row = { ...row, ...saved, document: change.document };
      this.post({ type: "saved", sequence: change.sequence, revision: saved.revision });
      if (this.change === change) {
        this.change = undefined;
        removeDraft(this.id);
        this.tellSaved();
      } else {
        this.changedSince = Date.now();
        this.keepDraft();
      }
    } catch (err) {
      const conflict = diagramConflictOf(err);
      if (conflict?.reason === "name") {
        this.refusedName = change.name.trim();
        void vscode.window.showWarningMessage(`Anamnesis: "${conflict.projectName}" already has a diagram "${conflict.name}", so this one is still listed as "${row.name}".`);
        return this.store();
      }
      if (conflict) return this.takeNewest();
      if (isNetworkError(err)) this.tellWaiting();
      else this.tell({ status: `Not saved: ${err instanceof Error ? err.message : err}`, tone: "error" });
    }
  }

  // ---------------------------------------------------------------- changes of others

  private async takeNewest(isAsked = false): Promise<void> {
    if (!this.isReady || !this.row) return;
    if (this.isOnDraft) return this.store();
    let newest: DiagramDetail | undefined;
    try {
      newest = isAsked ? await fetchDiagram(this.id) : await fetchDiagramIfNewer(this.id, this.row.revision);
    } catch (err) {
      if (isApiStatus(err, 404)) return this.gone();
      if (!isAsked && isNetworkError(err)) return;
      throw err;
    }
    if (!newest) return;
    if (this.shown !== undefined) {
      this.row = newest;
      return this.tell({});
    }
    // Without a newer revision an unsaved edit stays as it is, and only the name or project may be new.
    if (newest.revision === this.row.revision && this.change) {
      this.row = { ...this.row, projectName: newest.projectName, name: newest.name };
      return this.tell({});
    }
    await this.handOver(newest);
  }

  /** Gives the application a newer state, which it joins with what was changed here. */
  private async handOver(newest: DiagramDetail): Promise<void> {
    const isNew = newest.revision !== this.row?.revision;
    const isByAi = newest.updatedSource === "mcp";
    clearTimeout(this.saveTimer);
    this.row = newest;
    this.change = undefined;
    this.post({ type: "remote", document: newest.document, info: this.info(newest), round: ++this.round, author: isByAi ? "ai" : "user" });
    await this.flushApp();
    // `takeChange` has put the joined state here if there is something of ours in it.
    if (this.change) return;
    removeDraft(this.id);
    if (isNew && isByAi) this.tell({ status: "Changed by AI", tone: "good" });
    else this.tellSaved();
  }

  private follow(event: DiagramEvent): void {
    if (event.id !== this.id) return;
    if (event.kind === "deleted") this.gone();
    else if (event.kind === "uploaded") void this.run(() => this.moveTo(event.to));
    // The answer to a save of this tab is on its way too, and then there is nothing newer.
    else void this.run(() => this.takeNewest(event.isRenamed));
  }

  private gone(): void {
    removeDraft(this.id);
    this.change = undefined;
    void vscode.window.showInformationMessage(`Anamnesis: the diagram "${this.row?.name ?? ""}" was deleted, so its tab was closed.`);
    this.panel.dispose();
  }

  /** The diagram was made on this machine and is in the cloud now. */
  private async moveTo(id: string): Promise<void> {
    await this.flushApp();
    const change = this.change as Change | undefined;
    removeDraft(this.id);
    this.registration.dispose();
    this.registration = registerTab(id, this);
    this.id = id;
    let newest = await fetchDiagram(id);
    if (change) newest = { ...newest, ...(await saveDocument(id, { document: change.document, baseRevision: newest.revision, source: "ide" })), document: change.document };
    await this.handOver(newest);
  }

  /** Looks for changes of other machines, and tries again to store what could not be stored. */
  private look(): void {
    if (!this.isReady) return;
    if (this.change) void this.run(() => this.store());
    else if (this.panel.visible && vscode.window.state.focused) void this.run(() => this.takeNewest());
  }

  // ---------------------------------------------------------------- earlier versions

  /** Shows an earlier version, which cannot be changed. Without a revision: the newest one, to go on with it. */
  async showRevision(revision: number | undefined): Promise<void> {
    if (this.shown === undefined) await this.flush();
    await this.run(async () => {
      if (!this.row) return;
      if (this.change) return this.tell({ status: "Your last change is not stored yet, so earlier versions cannot be shown", tone: "warning" });
      this.tell({ status: "Loading…", tone: "busy" });
      this.isOldest = false;
      if (revision === undefined || revision === this.row.revision) {
        this.row = await fetchDiagram(this.id);
        this.shown = undefined;
        this.round = 0;
        this.post({ type: "open", document: this.row.document, info: this.info(this.row), isReadOnly: false });
        this.tell({ version: undefined });
        return this.tellSaved();
      }
      const version = await fetchDiagramVersion(this.id, revision);
      this.shown = revision;
      this.round = 0;
      this.post({ type: "open", document: version.document, info: { ...this.info(this.row), revision }, isReadOnly: true });
      this.tell({
        version: [`Revision ${revision}`, version.source === "mcp" ? "by AI" : "by you", relativeTime(version.createdAt)].filter(Boolean).join(", "),
        status: version.changeSummary || "Earlier version, read only",
        tone: "good",
      });
    });
  }

  private async step(direction: "older" | "newer"): Promise<void> {
    const { latestRevision, versions } = await fetchDiagramVersions(this.id);
    const now = this.shown ?? latestRevision;
    const others = versions.map(({ revision }) => revision).filter((revision) => (direction === "older" ? revision < now : revision > now));
    if (others.length) await this.showRevision(direction === "older" ? Math.max(...others) : Math.min(...others));
    if (direction === "newer") return;
    this.isOldest = others.length < 2;
    this.tell(others.length ? {} : { status: "No earlier version is kept" });
  }

  private async restore(): Promise<void> {
    if (this.shown === undefined) return;
    await restoreRevision(this.id, this.shown);
    await this.showRevision(undefined);
  }

  // ---------------------------------------------------------------- messages

  private async receive(message: unknown): Promise<void> {
    const { channel, api } = (message ?? {}) as { channel?: unknown; api?: unknown };
    try {
      if (channel === BAR_CHANNEL) await this.act((message as FromBar).action);
      else if (channel === HOST_CHANNEL && (api === HOST_API || (message as FromApp).type === "ready")) await this.answer(message as FromApp);
    } catch (err) {
      void vscode.window.showErrorMessage(`Anamnesis: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async act(action: BarAction | "started"): Promise<void> {
    switch (action) {
      case "started":
        return this.started();
      case "reload":
        return this.reload();
      case "reload-app":
        return this.reloadApp();
      case "retry":
        return this.render();
      case "older":
      case "newer":
        return this.step(action);
      case "newest":
        return this.showRevision(undefined);
      case "restore":
        return this.restore();
      case "pick":
        return this.post({ type: "command", command: { name: "pick" } });
      case "copy":
        if (!this.row) return;
        await vscode.env.clipboard.writeText(referenceOf(this.row));
        return void vscode.window.setStatusBarMessage("Copied a reference to the diagram for AI", 3_000);
      case "more":
        return void vscode.commands.executeCommand("anamnesis.diagramActions");
    }
  }

  private async answer(message: FromApp): Promise<void> {
    switch (message.type) {
      case "ready":
        if (message.api !== HOST_API) return this.tell({ note: "The diagram application does not fit this version of the extension.", status: "", tone: "error" });
        return this.run(() => this.load());
      case "change":
        return this.takeChange(message);
      case "flushed":
        return this.flushes.get(message.id)?.();
      case "setting":
        this.lastSettings.set(message.key, message.value);
        return saveDiagramSetting(message.key, message.value);
      case "picking":
        return this.tell({ isPicking: message.isOn });
      case "copy-text":
        return this.reply(message.id, async () => {
          await vscode.env.clipboard.writeText(message.text);
          return { isDone: true };
        });
      case "save-file":
        return this.reply(message.id, () => this.saveFile(message));
      case "pick-file":
        return this.reply(message.id, () => this.pickFile(message.accept));
      case "open-link":
        if (/^https?:\/\//i.test(message.url)) await vscode.env.openExternal(vscode.Uri.parse(message.url, true));
        return;
      case "problem":
        return console.error(`[Anamnesis] diagram ${this.id}: ${message.message}`);
    }
  }

  /** The application waits for an answer, also when something went wrong. */
  private async reply(id: number, task: () => Promise<{ isDone: boolean; file?: { name: string; data: Uint8Array } }>): Promise<void> {
    let answer: Awaited<ReturnType<typeof task>> = { isDone: false };
    try {
      answer = await task();
    } finally {
      this.post({ type: "answer", id, ...answer });
    }
  }

  private async saveFile({ name, data }: Extract<FromApp, { type: "save-file" }>): Promise<{ isDone: boolean }> {
    if (data.byteLength > MAX_FILE_BYTES) throw new Error("The file is larger than 200 MB.");
    const fileName = path.basename(name);
    const extension = path.extname(fileName).slice(1).toLowerCase();
    const folder = lastFolder ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    const target = await vscode.window.showSaveDialog({
      defaultUri: folder ? vscode.Uri.joinPath(folder, fileName) : vscode.Uri.file(fileName),
      filters: extension ? { [FILTER_NAMES[extension] ?? extension.toUpperCase()]: [extension] } : undefined,
    });
    if (!target) return { isDone: false };
    lastFolder = vscode.Uri.joinPath(target, "..");
    await vscode.workspace.fs.writeFile(target, data);
    void vscode.window.showInformationMessage(`Anamnesis: saved ${path.basename(target.fsPath)}.`, "Show in Folder").then((pick) => pick && vscode.commands.executeCommand("revealFileInOS", target));
    return { isDone: true };
  }

  private async pickFile(accept: string): Promise<{ isDone: boolean; file?: { name: string; data: Uint8Array } }> {
    const extensions = accept.split(",").flatMap((one) => (one.trim().startsWith(".") ? one.trim().slice(1).split(".").slice(-1) : one.trim() === "image/*" ? ["png", "jpg", "jpeg", "gif", "svg", "webp"] : []));
    const [picked] = (await vscode.window.showOpenDialog({ defaultUri: lastFolder, filters: extensions.length ? { Files: [...new Set(extensions)] } : undefined })) ?? [];
    if (!picked) return { isDone: false };
    lastFolder = vscode.Uri.joinPath(picked, "..");
    if ((await vscode.workspace.fs.stat(picked)).size > MAX_FILE_BYTES) throw new Error("The file is larger than 200 MB.");
    // A copy, because the memory of the file system's answer may be larger than the file.
    const data = new Uint8Array(await vscode.workspace.fs.readFile(picked));
    return { isDone: true, file: { name: path.basename(picked.fsPath), data } };
  }

  /** Waits until the application has sent an edit that it still holds back. */
  private flushApp(): Promise<void> {
    if (!this.isReady || this.isClosed) return Promise.resolve();
    const id = ++this.lastFlush;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.flushes.delete(id);
        resolve();
      };
      const timer = setTimeout(done, FLUSH_WAIT_MS);
      this.flushes.set(id, done);
      this.post({ type: "flush", id });
    });
  }

  private close(): void {
    this.isClosed = true;
    clearTimeout(this.saveTimer);
    tabs.delete(this);
    this.registration.dispose();
    for (const subscription of this.subscriptions) subscription.dispose();
    for (const done of this.flushes.values()) done();
    // The last edits are in the draft.
    if (this.change && getModeState().reason !== "unreachable") {
      void this.queue.then(() => uploadDraft(this.id)).catch((err) => console.error("[Anamnesis] diagram not stored after closing its tab:", err instanceof Error ? err.message : err));
    }
  }
}

let lastFolder: vscode.Uri | undefined;
