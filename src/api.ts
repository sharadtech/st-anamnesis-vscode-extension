/**
 * API used by the UI, MCP servers and graph generation. Every call is routed
 * to Anamnesis Cloud (cloudApi.ts) or to the local store (localStore.ts):
 *
 *  - local mode (no credentials / unreachable / rejected)  -> local store
 *  - cloud mode                                            -> cloud; on a network
 *    error the extension switches to local mode and the call is served locally,
 *    so nothing typed by the user is lost
 *  - ids starting with "local-" always go to the local store (items waiting
 *    for sync, or skipped during a sync conflict)
 *
 * Lists in cloud mode also include local items that have not been uploaded.
 */
import * as cloud from "./cloudApi";
import * as local from "./localStore";
import * as localDiagrams from "./diagram/localDiagrams";
import { isLocalId } from "./localStore";
import { isLocalMode, markOffline, modeReady } from "./mode";
import { reencryptFor } from "./credentialsCrypto";
import { countAiContextTokens } from "./contextTokens";
import type {
  AiContextRow,
  AiContextSaveBody,
  AiContextSaveResult,
  AiContextVersionList,
  AiContextVersionRow,
  CipherBlob,
  CredentialSetDetail,
  CredentialSetRow,
  DiagramCreateBody,
  DiagramDetail,
  DiagramRow,
  DiagramSaveBody,
  DiagramSaveResult,
  DiagramVersionList,
  DiagramVersionMeta,
  GraphData,
  GraphStats,
  ProjectMeta,
  PromptRow,
  SerializedGraphPayload,
} from "./cloudApi";

export type {
  AiContextConflict,
  AiContextMergeReport,
  AiContextRow,
  AiContextSaveBody,
  AiContextSaveMode,
  AiContextSaveResult,
  AiContextVersionList,
  AiContextVersionMeta,
  AiContextVersionRow,
  AuthUser,
  CipherBlob,
  CredentialSetDetail,
  CredentialSetRow,
  DiagramConflict,
  DiagramCreateBody,
  DiagramDetail,
  DiagramRow,
  DiagramSaveBody,
  DiagramSaveResult,
  DiagramSetting,
  DiagramSource,
  DiagramVersionList,
  DiagramVersionMeta,
  GraphData,
  GraphEdge,
  GraphNode,
  GraphStats,
  ProjectMeta,
  PromptRow,
  SerializedGraphPayload,
} from "./cloudApi";
export {
  aiContextConflictOf,
  ApiError,
  config,
  diagramConflictOf,
  fetchDiagramSettings,
  putDiagramSetting,
  settingConflictOf,
  fetchAuthUser,
  isApiStatus,
  isNetworkError,
  projectTagsOf,
  testConnection,
} from "./cloudApi";
export { isLocalId } from "./localStore";

/**
 * Run `cloudCall` unless in local mode. A network failure flips to local mode
 * and runs `localCall` instead.
 */
async function route<T>(cloudCall: () => Promise<T>, localCall: () => T | Promise<T>): Promise<T> {
  await modeReady();
  if (isLocalMode()) {
    return localCall();
  }
  try {
    return await cloudCall();
  } catch (err) {
    if (cloud.isNetworkError(err)) {
      markOffline(err instanceof Error ? err.message : String(err));
      return localCall();
    }
    throw err;
  }
}

/** Cloud list plus local rows that are not yet uploaded. */
async function merged<T>(cloudCall: () => Promise<T[]>, localCall: () => T[]): Promise<T[]> {
  let usedLocal = false;
  const rows = await route(cloudCall, () => {
    usedLocal = true;
    return localCall();
  });
  return usedLocal ? rows : [...rows, ...localCall()];
}

// ---------------------------------------------------------------- graphs

export async function fetchProjects(): Promise<{ projects: ProjectMeta[]; count: number }> {
  const projects = await merged(
    async () => (await cloud.fetchProjects()).projects,
    () => local.listProjects()
  );
  return { projects, count: projects.length };
}

export async function fetchGraph(tag?: string): Promise<GraphData> {
  const name = tag || cloud.config().defaultTag;
  return route(
    async () => {
      try {
        return await cloud.fetchGraph(name);
      } catch (err) {
        // Cloud has no such project, but a not-yet-uploaded local copy exists.
        if (!cloud.isNetworkError(err) && local.hasGraph(name)) {
          return local.getGraph(name);
        }
        throw err;
      }
    },
    () => local.getGraph(name)
  );
}

export async function fetchStats(tag?: string): Promise<GraphStats> {
  const name = tag || cloud.config().defaultTag;
  return route(
    async () => {
      try {
        return await cloud.fetchStats(name);
      } catch (err) {
        if (!cloud.isNetworkError(err) && local.hasGraph(name)) {
          return local.getStats(name);
        }
        throw err;
      }
    },
    () => local.getStats(name)
  );
}

/** Save a freshly generated graph. Returns where it was stored. */
export async function saveGraph(
  projectName: string,
  graph: SerializedGraphPayload
): Promise<"cloud" | "local"> {
  return route<"cloud" | "local">(
    async () => {
      await cloud.createRepo(projectName);
      await cloud.uploadGraph(projectName, graph);
      // A fresh cloud upload supersedes any copy waiting for sync.
      local.deleteGraph(projectName);
      return "cloud";
    },
    () => {
      local.saveGraph(projectName, graph);
      return "local";
    }
  );
}

export async function deleteGraph(tag: string): Promise<{ ok: boolean; tag: string; deleted: string[] }> {
  const localDeleted = () => local.deleteGraph(tag);
  return route(
    async () => {
      let res: { ok: boolean; tag: string; deleted: string[] } | undefined;
      try {
        res = await cloud.deleteGraph(tag);
      } catch (err) {
        if (cloud.isNetworkError(err) || !local.hasGraph(tag)) {
          throw err;
        }
      }
      const deleted = [...(res?.deleted ?? []), ...localDeleted()];
      return { ok: true, tag, deleted };
    },
    () => ({ ok: true, tag, deleted: localDeleted() })
  );
}

// ---------------------------------------------------------------- prompts

export async function fetchPrompts(projectName: string): Promise<PromptRow[]> {
  return merged(
    () => cloud.fetchPrompts(projectName),
    () => local.listPrompts(projectName)
  );
}

export async function createPrompt(
  projectName: string,
  body: { title: string; prompt: string; promptParameters?: string; skipAiGeneration?: boolean }
): Promise<PromptRow> {
  return route(
    () => cloud.createPrompt(projectName, body),
    () => local.createPrompt(projectName, body)
  );
}

export async function updatePrompt(
  projectName: string,
  promptId: string,
  body: {
    title: string;
    prompt: string;
    promptParameters?: string;
    validateWithAi?: boolean;
    skipAiGeneration?: boolean;
  }
): Promise<PromptRow> {
  if (isLocalId(promptId)) {
    return local.updatePrompt(projectName, promptId, body);
  }
  return cloud.updatePrompt(projectName, promptId, body);
}

export async function deletePromptEntry(
  projectName: string,
  promptId: string
): Promise<{ deleted: boolean }> {
  if (isLocalId(promptId)) {
    return { deleted: local.deletePrompt(projectName, promptId) };
  }
  return cloud.deletePromptEntry(projectName, promptId);
}

// ---------------------------------------------------------------- credentials

type CredentialBody = {
  name: string;
  description?: string;
  projectTags?: string[];
  keyCount: number;
  cipher: CipherBlob;
};

export async function fetchCredentialSets(): Promise<CredentialSetRow[]> {
  return merged(
    () => cloud.fetchCredentialSets(),
    () => local.listCredentialSets()
  );
}

export async function fetchCredentialSet(credentialId: string): Promise<CredentialSetDetail> {
  if (isLocalId(credentialId)) {
    return local.getCredentialSet(credentialId);
  }
  return cloud.fetchCredentialSet(credentialId);
}

export async function createCredentialSet(body: CredentialBody): Promise<CredentialSetRow> {
  return route(
    async () => cloud.createCredentialSet({ ...body, cipher: await reencryptFor("cloud", body.cipher) }),
    async () => local.createCredentialSet({ ...body, cipher: await reencryptFor("local", body.cipher) })
  );
}

export async function updateCredentialSet(
  credentialId: string,
  body: CredentialBody
): Promise<CredentialSetRow> {
  if (isLocalId(credentialId)) {
    return local.updateCredentialSet(credentialId, {
      ...body,
      cipher: await reencryptFor("local", body.cipher),
    });
  }
  return cloud.updateCredentialSet(credentialId, {
    ...body,
    cipher: await reencryptFor("cloud", body.cipher),
  });
}

export async function setCredentialSetLocked(
  credentialId: string,
  locked: boolean
): Promise<CredentialSetRow> {
  if (isLocalId(credentialId)) {
    return local.setCredentialSetLocked(credentialId, locked);
  }
  return cloud.setCredentialSetLocked(credentialId, locked);
}

export async function deleteCredentialSet(credentialId: string): Promise<{ deleted: boolean }> {
  if (isLocalId(credentialId)) {
    return { deleted: local.deleteCredentialSet(credentialId) };
  }
  return cloud.deleteCredentialSet(credentialId);
}

// ---------------------------------------------------------------- AI Context

/**
 * Cloud servers before AI Context versioning answer 404 on /versions. Remembered per session so the UI
 * hides version features; reset by resetAiContextVersioningSupport() (settings change).
 */
let cloudVersioning: boolean | undefined;

export function resetAiContextVersioningSupport(): void {
  cloudVersioning = undefined;
}

/** False only when the cloud is known to lack versioning (local records always have it). */
export function aiContextVersioningSupported(id?: string): boolean {
  if (id && isLocalId(id)) return true;
  if (isLocalMode()) return true;
  return cloudVersioning !== false;
}

/** Rows from an older cloud carry no token count: estimate it here. */
const withTokens = (rows: AiContextRow[]): AiContextRow[] =>
  rows.map((r) =>
    typeof r.tokens === "number"
      ? r
      : { ...r, tokens: countAiContextTokens(String(r.context ?? "")), size: String(r.context ?? "").length }
  );

/** List with `version` and `tokens`; the text is left out of cloud rows when the server supports it. */
export async function fetchAiContexts(): Promise<AiContextRow[]> {
  return withTokens(
    await merged(
      () => cloud.fetchAiContexts(true),
      () => local.listAiContexts()
    )
  );
}

export async function fetchAiContext(id: string): Promise<AiContextRow> {
  if (isLocalId(id)) {
    return local.getAiContext(id);
  }
  const [row] = withTokens([await cloud.fetchAiContext(id)]);
  return row;
}

/** Turns a local save result into the cloud's shape; a conflict throws the same 409 ApiError as the cloud. */
function localResult(r: local.LocalAiContextSaveResult): AiContextSaveResult {
  switch (r.status) {
    case "not-found":
      throw new cloud.ApiError("Local AI Context not found.", 404);
    case "too-large":
      throw new cloud.ApiError("AI Context is larger than 500,000 characters.", 400);
    case "conflict":
      throw new cloud.ApiError(
        `AI Context '${r.row.projectName}' was changed meanwhile: you edited v${r.baseVersion}, the latest is v${r.latestVersion}.`,
        409,
        { latestVersion: r.latestVersion, baseVersion: r.baseVersion, id: r.row._id }
      );
    default:
      return {
        ...r.row,
        saveStatus: r.status,
        previousVersion: r.previousVersion,
        mergeReport: r.mergeReport,
        concurrentChange: r.concurrentChange,
        mergedOnto: r.mergedOnto,
      };
  }
}

/**
 * Save by project name: creates the record or adds a version. `mode` defaults to replace (the sent text is
 * the new version); merge merges it into the latest version by Markdown heading.
 */
export async function saveAiContext(body: AiContextSaveBody): Promise<AiContextSaveResult> {
  return route(
    () => cloud.saveAiContext({ source: "ide", ...body }),
    () => localResult(local.saveAiContextVersioned({ source: "ide", ...body }))
  );
}

/** A manual edit of a record: a new version. 409 (ApiError) when `baseVersion` is older than the latest. */
export async function updateAiContext(id: string, body: AiContextSaveBody): Promise<AiContextSaveResult> {
  if (isLocalId(id)) {
    return localResult(
      local.saveAiContextVersioned({ source: "ide", mode: "edit", ...body, id, rename: body.projectName })
    );
  }
  return cloud.updateAiContext(id, { source: "ide", ...body });
}

/** Versions of a record, newest first. Throws "not supported" for an older cloud. */
export async function fetchAiContextVersions(id: string): Promise<AiContextVersionList> {
  if (isLocalId(id)) {
    const versions = local.listAiContextVersions(id);
    const row = local.getAiContext(id);
    return {
      id,
      projectName: row.projectName,
      latestVersion: versions[0]?.version ?? 0,
      versionsKept: local.LOCAL_KEEP_VERSIONS,
      versions,
    };
  }
  try {
    const list = await cloud.fetchAiContextVersions(id);
    cloudVersioning = true;
    return list;
  } catch (err) {
    if (cloud.isApiStatus(err, 404) && !/AI context not found/i.test((err as Error).message)) {
      cloudVersioning = false;
      throw new Error("This Anamnesis server does not keep AI Context versions yet.");
    }
    throw err;
  }
}

/** One version with its text (0 = latest, -1 = previous ...). */
export async function fetchAiContextVersion(id: string, version: number): Promise<AiContextVersionRow> {
  if (isLocalId(id)) {
    const row = local.getAiContextVersion(id, version);
    if (!row) throw new cloud.ApiError(`Version ${version} is not available.`, 404);
    return row;
  }
  return cloud.fetchAiContextVersion(id, version);
}

/** Saves an older version's text as the new latest version. */
export async function restoreAiContextVersion(id: string, version: number): Promise<AiContextSaveResult> {
  if (isLocalId(id)) {
    const row = local.getAiContextVersion(id, version);
    if (!row) throw new cloud.ApiError(`Version ${version} is not available.`, 404);
    const current = local.getAiContext(id);
    const result = localResult(
      local.saveAiContextVersioned({
        id,
        projectName: current.projectName,
        context: row.context,
        mode: "restore",
        source: "restore",
        changeSummary: `Restored from v${row.version}`,
      })
    );
    return { ...result, restoredFrom: row.version };
  }
  return cloud.restoreAiContextVersion(id, version);
}

export async function deleteAiContext(id: string): Promise<{ deleted: boolean }> {
  if (isLocalId(id)) {
    return { deleted: local.deleteAiContext(id) };
  }
  return cloud.deleteAiContext(id);
}

// ---------------------------------------------------------------- diagrams

/** False when the server answered that it knows no diagrams. They stay on this machine then, until it does. */
let cloudDiagrams: boolean | undefined;

export function resetDiagramSupport(): void {
  cloudDiagrams = undefined;
}

/** False only when the cloud is in use and known to have no diagrams yet. */
export const diagramsSupported = (): boolean => isLocalMode() || cloudDiagrams !== false;

/** Like `route`, and on this machine as well when the server is too old for diagrams. */
async function routeDiagrams<T>(cloudCall: () => Promise<T>, localCall: () => T): Promise<T> {
  return route(async () => {
    if (cloudDiagrams === false) return localCall();
    try {
      const result = await cloudCall();
      cloudDiagrams = true;
      return result;
    } catch (err) {
      if (!cloud.isApiStatus(err, 404)) throw err;
      cloudDiagrams = false;
      return localCall();
    }
  }, localCall);
}

/** All diagrams without their drawings: those of the cloud, and those that wait on this machine. */
export async function fetchDiagrams(): Promise<DiagramRow[]> {
  let isLocalOnly = false;
  const rows = await routeDiagrams(
    () => cloud.fetchDiagrams(),
    () => {
      isLocalOnly = true;
      return localDiagrams.listDiagrams();
    }
  );
  return isLocalOnly ? rows : [...rows, ...localDiagrams.listDiagrams()];
}

export async function fetchDiagram(id: string): Promise<DiagramDetail> {
  return isLocalId(id) ? localDiagrams.getDiagram(id) : cloud.fetchDiagram(id);
}

/** The diagram, or undefined when nothing is newer than `revision`. */
export async function fetchDiagramIfNewer(id: string, revision: number): Promise<DiagramDetail | undefined> {
  if (isLocalId(id)) {
    const detail = localDiagrams.getDiagram(id);
    return detail.revision === revision ? undefined : detail;
  }
  const answer = await cloud.fetchDiagramIfNewer(id, revision);
  return answer.unchanged || typeof answer.document !== "string" ? undefined : (answer as DiagramDetail);
}

export async function createDiagram(body: DiagramCreateBody): Promise<DiagramSaveResult> {
  return routeDiagrams(
    () => cloud.createDiagram(body),
    () => localDiagrams.createDiagram(body)
  );
}

/** Saves a drawing, a name or a project. A 409 `ApiError` is explained by `diagramConflictOf`. */
export async function updateDiagram(id: string, body: DiagramSaveBody): Promise<DiagramSaveResult> {
  return isLocalId(id) ? localDiagrams.updateDiagram(id, body) : cloud.updateDiagram(id, body);
}

export async function deleteDiagram(id: string): Promise<{ deleted: boolean }> {
  return isLocalId(id) ? { deleted: localDiagrams.deleteDiagram(id) } : cloud.deleteDiagram(id);
}

export async function fetchDiagramVersions(id: string): Promise<DiagramVersionList> {
  return isLocalId(id) ? localDiagrams.listVersions(id) : cloud.fetchDiagramVersions(id);
}

export async function fetchDiagramVersion(id: string, revision: number): Promise<DiagramVersionMeta & { document: string }> {
  return isLocalId(id) ? localDiagrams.getVersion(id, revision) : cloud.fetchDiagramVersion(id, revision);
}

export async function restoreDiagramVersion(id: string, revision: number): Promise<DiagramSaveResult> {
  return isLocalId(id) ? localDiagrams.restoreVersion(id, revision) : cloud.restoreDiagramVersion(id, revision);
}
