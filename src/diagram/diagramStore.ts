import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import {
  createDiagram,
  deleteDiagram,
  diagramConflictOf,
  DiagramDetail,
  DiagramSaveResult,
  fetchDiagram,
  isLocalId,
  isNetworkError,
  restoreDiagramVersion,
  updateDiagram,
} from "../api";
import { listJson, readJson, removeFile, withLock, writeJsonAtomic } from "../localStore";
import { diagramAppVersion, engine } from "./engine";

/**
 * What windows and agents on this machine share about diagrams, in ~/.anamnesis/diagrams:
 *
 *   events.json         the last change of each diagram, so that every tab and sidebar follows it at once
 *   settings.json       style presets, custom shapes and theme of the diagram application
 *   drafts/<id>.json    changes of a cloud diagram that could not be stored while the cloud was out of reach
 *   requests/<id>.json  "show this diagram", taken by the window that the user is in
 *
 * The diagrams themselves are in Anamnesis Cloud, or in ~/.anamnesis/local/diagrams (localDiagrams.ts).
 */

const root = () => path.join(os.homedir(), ".anamnesis", "diagrams");
const eventsFile = () => path.join(root(), "events.json");
const settingsFile = () => path.join(root(), "settings.json");
const draftsDir = () => path.join(root(), "drafts");
const requestsDir = () => path.join(root(), "requests");

const KEEP_EVENTS_MS = 60 * 60_000;
const POLL_MS = 10_000;
const REQUEST_MAX_AGE_MS = 30_000;
/** Time that the window with the focus has for itself before another one may take a request. */
const OTHERS_WAIT_MS = 300;

// ---------------------------------------------------------------- events

export type DiagramEvent = { id: string } & (
  | { kind: "saved"; revision: number; source: string; isRenamed?: boolean }
  | { kind: "deleted" }
  /** A diagram of this machine is in the cloud now, with another id. */
  | { kind: "uploaded"; to: string }
);

type Stored = DiagramEvent & { at: number; key: string };
type Listener = (event: DiagramEvent, isFromHere: boolean) => void;

const listeners = new Set<Listener>();
const settingListeners = new Set<(key: string, value: string) => void>();
const seen = new Set<string>();

export function onDiagramEvent(listener: Listener): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => void listeners.delete(listener) };
}

const tell = (event: DiagramEvent, isFromHere: boolean) => {
  for (const listener of [...listeners]) {
    try {
      listener(event, isFromHere);
    } catch (err) {
      console.error("[Anamnesis] diagram event:", err);
    }
  }
};

/** Tells this window, and through the file all others. */
export function announce(event: DiagramEvent): void {
  const key = randomUUID();
  seen.add(key);
  try {
    withLock(() => {
      const now = Date.now();
      const recent = readJson<Stored[]>(eventsFile(), []).filter(({ id, at }) => id !== event.id && now - at < KEEP_EVENTS_MS);
      writeJsonAtomic(eventsFile(), [...recent, { ...event, at: now, key }]);
    });
  } catch (err) {
    // The others notice the change a little later, when they ask the cloud.
    console.error("[Anamnesis] diagram event not written:", err);
  }
  tell(event, true);
}

function readEvents(isFirst: boolean): void {
  for (const { at: _at, key, ...event } of readJson<Stored[]>(eventsFile(), [])) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isFirst) tell(event as DiagramEvent, false);
  }
}

// ---------------------------------------------------------------- settings of the application

let settings: Record<string, string> = {};

export function diagramSettings(): Record<string, string> {
  settings = readJson<Record<string, string>>(settingsFile(), {});
  return settings;
}

export function saveDiagramSetting(key: string, value: string): void {
  settings = withLock(() => {
    const next = { ...readJson<Record<string, string>>(settingsFile(), {}), [key]: value };
    writeJsonAtomic(settingsFile(), next);
    return next;
  });
  for (const listener of settingListeners) listener(key, value);
}

/** Calls `listener` for each setting that a tab here or in another window changed. */
export function onDiagramSetting(listener: (key: string, value: string) => void): { dispose(): void } {
  settingListeners.add(listener);
  return { dispose: () => void settingListeners.delete(listener) };
}

function readSettings(): void {
  const before = settings;
  for (const [key, value] of Object.entries(diagramSettings())) {
    if (before[key] !== value) for (const listener of settingListeners) listener(key, value);
  }
}

// ---------------------------------------------------------------- drafts

export interface Draft {
  id: string;
  /** The state that the changes were made on, and its revision. */
  base: string;
  baseRevision: number;
  document: string;
  projectName: string;
  name: string;
  at: number;
}

const draftFile = (id: string) => path.join(draftsDir(), `${encodeURIComponent(id)}.json`);
export const readDraft = (id: string): Draft | undefined => readJson<Draft | undefined>(draftFile(id), undefined);
export const writeDraft = (draft: Omit<Draft, "at">): void => writeJsonAtomic(draftFile(draft.id), { ...draft, at: Date.now() });
export const removeDraft = (id: string): boolean => removeFile(draftFile(id));

/** Stores the draft of a diagram in the cloud, together with what others changed since. Returns the newest state. */
export async function uploadDraft(id: string): Promise<DiagramDetail> {
  for (let attempt = 0; ; attempt++) {
    const newest = await fetchDiagram(id);
    const draft = readDraft(id);
    if (!draft) return newest;
    const isUnchanged = draft.baseRevision === newest.revision;
    const document = isUnchanged ? draft.document : engine().merge(draft.base, draft.document, newest.document).document;
    try {
      const saved = await saveDocument(id, {
        document,
        baseRevision: newest.revision,
        source: "sync",
        changeSummary: isUnchanged ? "Changed without a connection" : "Changed without a connection, joined with later changes",
      });
      removeDraft(id);
      return { ...newest, ...saved, document };
    } catch (err) {
      if (attempt >= 3 || diagramConflictOf(err)?.reason !== "revision") throw err;
    }
  }
}

/** Stores the drafts of all diagrams that are not open here. An open tab stores its own. */
export async function uploadDrafts(isOpen: (id: string) => boolean): Promise<void> {
  for (const file of listJson(draftsDir())) {
    const draft = readJson<Draft | undefined>(file, undefined);
    if (!draft || isOpen(draft.id)) continue;
    try {
      await uploadDraft(draft.id);
    } catch (err) {
      if (isNetworkError(err)) return;
      // For example a diagram that was deleted meanwhile. The draft stays, because nobody else has these changes.
      console.error(`[Anamnesis] draft of the diagram "${draft.name}" not stored:`, err instanceof Error ? err.message : err);
    }
  }
}

// ---------------------------------------------------------------- saving

export async function addDiagram(body: { projectName: string; name: string; document: string; source: "mcp" | "ide"; changeSummary?: string }): Promise<DiagramSaveResult> {
  const saved = await createDiagram({ ...body, appVersion: diagramAppVersion() });
  announce({ id: saved._id, kind: "saved", revision: saved.revision, source: body.source });
  return saved;
}

/** Stores a new state of the drawing. A 409 `ApiError` says that somebody else was faster. */
export async function saveDocument(
  id: string,
  body: { document: string; baseRevision: number; source: "mcp" | "ide" | "sync"; changeSummary?: string; name?: string }
): Promise<DiagramSaveResult> {
  const saved = await updateDiagram(id, { ...body, appVersion: diagramAppVersion() });
  if (saved.saveStatus !== "unchanged") announce({ id, kind: "saved", revision: saved.revision, source: body.source, isRenamed: body.name !== undefined });
  return saved;
}

/** Changes the name or the project. The name is in the drawing as well, so the drawing gets a new revision with it. */
export async function renameDiagram(id: string, to: { projectName?: string; name?: string }): Promise<void> {
  await flushTab(id);
  let drawing = {};
  if (to.name) {
    const { document, revision } = await fetchDiagram(id);
    drawing = { document: engine().rename(document, to.name), baseRevision: revision };
  }
  const saved = await updateDiagram(id, { ...to, ...drawing, source: "ide" });
  announce({ id, kind: "saved", revision: saved.revision, source: "ide", isRenamed: true });
}

export async function removeDiagram(id: string): Promise<void> {
  await deleteDiagram(id);
  removeDraft(id);
  announce({ id, kind: "deleted" });
}

export async function restoreRevision(id: string, revision: number): Promise<DiagramSaveResult> {
  const saved = await restoreDiagramVersion(id, revision);
  announce({ id, kind: "saved", revision: saved.revision, source: "restore" });
  return saved;
}

/** What a user pastes into a chat to name a diagram. `findDiagram` of diagramTools.ts reads it. */
export const referenceOf = (row: Pick<DiagramDetail, "_id" | "projectName" | "name" | "revision">): string =>
  `Anamnesis diagram: ${row.projectName} / ${row.name} (id ${row._id}, revision ${row.revision})\n` +
  "Read or change it with the anamnesis-diagram MCP tools (get_diagram, edit_diagram).";

// ---------------------------------------------------------------- open tabs of this window

/** The tab of a diagram. `flush` stores what was changed a moment ago, so that an agent works on the newest state. */
export interface OpenTab {
  flush(): Promise<void>;
}

const openTabs = new Map<string, OpenTab>();

export function registerTab(id: string, tab: OpenTab): { dispose(): void } {
  openTabs.set(id, tab);
  return { dispose: () => void (openTabs.get(id) === tab && openTabs.delete(id)) };
}

export const isOpenHere = (id: string): boolean => openTabs.has(id);
export const flushTab = async (id: string): Promise<void> => openTabs.get(id)?.flush();

// ---------------------------------------------------------------- "show this diagram"

export interface ShowRequest {
  id: string;
  /** Ids of elements to go to. */
  elements: string[];
}

/** Asks the windows of all IDEs to show a diagram. False when none did within two seconds. */
export async function requestShow(request: ShowRequest): Promise<boolean> {
  const file = path.join(requestsDir(), `${randomUUID()}.json`);
  writeJsonAtomic(file, { ...request, at: Date.now() });
  for (let waited = 0; waited < 2_000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!fs.existsSync(file)) return true;
  }
  return !removeFile(file);
}

let claiming = false;

async function claimRequests(window: { isFocused(): boolean; show(request: ShowRequest): void }): Promise<void> {
  if (claiming || !listJson(requestsDir()).length) return;
  claiming = true;
  try {
    if (!window.isFocused()) await new Promise((resolve) => setTimeout(resolve, OTHERS_WAIT_MS));
    for (const file of listJson(requestsDir())) {
      const mine = `${file}.${process.pid}.claimed`;
      try {
        fs.renameSync(file, mine); // only one window can do this
      } catch {
        continue;
      }
      const request = readJson<(ShowRequest & { at: number }) | undefined>(mine, undefined);
      removeFile(mine);
      if (request && Date.now() - request.at < REQUEST_MAX_AGE_MS) window.show(request);
    }
  } finally {
    claiming = false;
  }
}

// ---------------------------------------------------------------- watching the files

/** Follows what other windows do. Call once on activation. */
export function watchDiagrams(window: { isFocused(): boolean; show(request: ShowRequest): void }): { dispose(): void } {
  fs.mkdirSync(requestsDir(), { recursive: true, mode: 0o700 });
  readEvents(true);
  diagramSettings();
  let debounce: NodeJS.Timeout | undefined;
  const look = () => {
    readEvents(false);
    readSettings();
  };
  const watchers = [
    [root(), () => {
      clearTimeout(debounce);
      debounce = setTimeout(look, 150);
    }],
    [requestsDir(), () => void claimRequests(window)],
  ] as const;
  const open = watchers.flatMap(([folder, onChange]) => {
    try {
      const watcher = fs.watch(folder, onChange);
      watcher.on("error", () => watcher.close());
      return [watcher];
    } catch {
      return []; // the poll is enough
    }
  });
  const poll = setInterval(() => {
    look();
    void claimRequests(window);
  }, POLL_MS);
  poll.unref?.();
  return {
    dispose() {
      clearInterval(poll);
      clearTimeout(debounce);
      for (const watcher of open) watcher.close();
    },
  };
}

/** Whether a draft or a diagram of this machine still waits for the cloud. */
export const isWaiting = (id: string): boolean => isLocalId(id) || readDraft(id) !== undefined;
