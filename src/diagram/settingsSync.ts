import {
  DiagramSetting,
  fetchDiagramSettings,
  isApiStatus,
  isNetworkError,
  putDiagramSetting,
  settingConflictOf,
} from "../api";
import { getModeState } from "../mode";
import { diagramSettings, onDiagramSetting, readSyncedSettings, replaceDiagramSetting, settingsAccount, writeSyncedSetting } from "./diagramStore";

/**
 * Keeps the settings of the diagram application (style presets, custom shapes, theme, autosave) the same in the account of
 * the user in Anamnesis Cloud and on this machine. A tab always reads and writes the file on this machine, so nothing
 * waits for the cloud. For each setting this machine remembers the revision and the value that both sides had last. When
 * only one side changed since, that side is taken. When both did, lists are joined by the ids of their entries.
 */

const PUSH_DELAY_MS = 1_000;
const PULL_EVERY_MS = 5 * 60_000;
/** A server from before settings is asked again after this time. */
const OLD_SERVER_MS = 10 * 60_000;
const ATTEMPTS = 4;

type Entry = { id: string };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isList = (value: unknown): value is Entry[] => Array.isArray(value) && value.every((item) => isObject(item) && typeof item.id === "string");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The newer one of two values that began as `base`. Where both changed it, `mine` stays. */
const pick = <T>(base: T | undefined, mine: T, theirs: T): T => (base !== undefined && same(mine, base) ? theirs : mine);

function mergeLists(base: Entry[] | undefined, mine: Entry[], theirs: Entry[]): Entry[] {
  const before = new Map((base ?? []).map((item) => [item.id, item]));
  const ours = new Map(mine.map((item) => [item.id, item]));
  const others = new Map(theirs.map((item) => [item.id, item]));
  return [...new Set([...others.keys(), ...ours.keys()])].flatMap((id) => {
    const [was, my, their] = [before.get(id), ours.get(id), others.get(id)];
    if (my && their) return [pick(was, my, their)];
    const left = (my ?? their)!;
    // One side does not have it: it was deleted there, unless it is new here or was changed here since.
    return was && same(was, left) ? [] : [left];
  });
}

/** Joins two states of a setting that both began as `base`, which is undefined when they were never the same. */
export function mergeSetting(base: string | undefined, mine: string, theirs: string): string {
  if (mine === base) return theirs;
  if (theirs === base) return mine;
  const read = (text: string | undefined): unknown => {
    try {
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const [was, my, their] = [read(base), read(mine), read(theirs)];
  // The text of the other side is taken as it is when it says the same, or two machines would answer each other for ever.
  const write = (value: unknown) => (same(value, their) ? theirs : JSON.stringify(value));
  if (isList(my) && isList(their)) return write(mergeLists(isList(was) ? was : undefined, my, their));
  if (isObject(my) && isObject(their) && isList(my.presets) && isList(their.presets)) {
    const old = isObject(was) ? was : undefined;
    const presets = mergeLists(isList(old?.presets) ? old.presets : undefined, my.presets, their.presets);
    const wanted = old ? pick(old.activeId, my.activeId, their.activeId) : (my.activeId ?? their.activeId);
    return write({ ...their, ...my, presets, activeId: presets.some(({ id }) => id === wanted) ? wanted : null });
  }
  return mine;
}

/** Values that the server does not take, for example because they are too large. They are not sent again and again. */
const refused = new Map<string, string>();
let oldServerUntil = 0;

/** True when both sides are the same now. "again" and a newer setting: somebody was faster, here or in the cloud. */
async function syncOne(account: string, key: string, stored: DiagramSetting | undefined): Promise<DiagramSetting | true | "again"> {
  const mine = diagramSettings()[key];
  const synced = readSyncedSettings(account)[key];
  if (stored && mine === stored.value) {
    if (synced?.revision !== stored.revision) writeSyncedSetting(account, key, { revision: stored.revision, value: stored.value });
    return true;
  }
  let next = mine;
  if (stored) {
    if (mine === undefined) next = stored.value;
    else if (synced?.revision !== stored.revision) next = mergeSetting(synced?.value, mine, stored.value);
    if (next !== mine && !replaceDiagramSetting(account, key, mine, next)) return "again";
    if (next === stored.value) {
      writeSyncedSetting(account, key, { revision: stored.revision, value: stored.value });
      return true;
    }
  }
  if (next === undefined || refused.get(key) === next) return true;
  try {
    const saved = await putDiagramSetting(key, { value: next, baseRevision: stored?.revision ?? 0 });
    writeSyncedSetting(account, key, { revision: saved.revision, value: next });
    refused.delete(key);
    return true;
  } catch (err) {
    const conflict = settingConflictOf(err);
    if (conflict) return { key, value: conflict.value, revision: conflict.revision };
    if (isApiStatus(err, 400) || isApiStatus(err, 413)) {
      refused.set(key, next);
      console.error(`[Anamnesis] the diagram setting "${key}" is only on this machine:`, err instanceof Error ? err.message : err);
      return true;
    }
    throw err;
  }
}

async function syncAll(): Promise<void> {
  const account = settingsAccount();
  if (getModeState().mode !== "cloud" || !account || Date.now() < oldServerUntil) return;
  let stored: DiagramSetting[];
  try {
    stored = await fetchDiagramSettings();
  } catch (err) {
    if (!isApiStatus(err, 404)) throw err;
    oldServerUntil = Date.now() + OLD_SERVER_MS;
    return;
  }
  for (const key of new Set([...stored.map((one) => one.key), ...Object.keys(diagramSettings())])) {
    let newest = stored.find((one) => one.key === key);
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      // Another account may have been chosen meanwhile, and its settings are in another file.
      if (settingsAccount() !== account) return;
      const answer = await syncOne(account, key, newest);
      if (answer === true) break;
      if (answer !== "again") newest = answer;
    }
  }
}

let running: Promise<void> | undefined;
let isWanted = false;
let lastSync = 0;

/** Compares all settings with the cloud. Without a connection they stay here, and the next call does it. */
export function syncDiagramSettings(): Promise<void> {
  isWanted = true;
  running ??= (async () => {
    try {
      while (isWanted) {
        isWanted = false;
        lastSync = Date.now();
        await syncAll();
      }
    } catch (err) {
      if (!isNetworkError(err)) console.error("[Anamnesis] diagram settings:", err instanceof Error ? err.message : err);
    } finally {
      running = undefined;
    }
  })();
  return running;
}

/** When the user comes back to a window, for what another machine changed. */
export function pullDiagramSettings(): void {
  if (Date.now() - lastSync > PULL_EVERY_MS) void syncDiagramSettings();
}

/** The account or the server can be another one now. */
export function resetDiagramSettingsSync(): void {
  oldServerUntil = 0;
  lastSync = 0;
  refused.clear();
}

/** Sends what the user changes in this window. The window that a change was made in does it for all. */
export function watchDiagramSettings(): { dispose(): void } {
  let timer: NodeJS.Timeout | undefined;
  const listening = onDiagramSetting((_key, _value, isFromHere) => {
    if (!isFromHere) return;
    clearTimeout(timer);
    timer = setTimeout(() => void syncDiagramSettings(), PUSH_DELAY_MS);
  });
  return {
    dispose() {
      clearTimeout(timer);
      listening.dispose();
    },
  };
}
