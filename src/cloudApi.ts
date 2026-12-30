import * as vscode from "vscode";

export interface GraphNode {
  id: string;
  label?: string;
  kind?: string;
  source_file?: string;
  loc?: string;
  community?: string | number | null;
  [key: string]: unknown;
}

export interface GraphEdge {
  source: string;
  target: string;
  relation?: string;
  confidence?: string;
  [key: string]: unknown;
}

export interface GraphData {
  tag: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface ProjectMeta {
  project_name: string;
  nodes?: number;
  edges?: number;
  communities?: number;
  graph_tag?: string;
  built_at_commit?: string | null;
  shared?: boolean;
  ownerUserId?: string;
  [key: string]: unknown;
}

export interface AuthUser {
  companyId: string;
  userId: string;
  keyId?: string;
  keyName: string;
  role: string;
  email?: string;
  firstName?: string;
  lastName?: string;
}

export interface CipherBlob {
  v: number;
  alg: string;
  kdf: string;
  kdfSalt: string;
  keyId?: string;
  keyName?: string;
  wrappedDek: string;
  wrapIv: string;
  wrapTag: string;
  iv: string;
  tag: string;
  data: string;
}

export interface CredentialSetRow {
  _id: string;
  name: string;
  description?: string;
  projectTags?: string[];
  projectTag?: string;
  keyCount?: number;
  locked?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export function projectTagsOf(row: {
  projectTags?: string[];
  projectTag?: string;
}): string[] {
  const fromArray = Array.isArray(row.projectTags)
    ? row.projectTags.map((tag) => String(tag ?? "").trim()).filter(Boolean)
    : [];
  const legacy = String(row.projectTag ?? "").trim();
  return [...new Set(legacy ? [...fromArray, legacy] : fromArray)];
}

export interface CredentialSetDetail extends CredentialSetRow {
  cipher: CipherBlob;
}

export interface PromptRow {
  _id: string;
  title: string;
  prompt: string;
  promptParameters?: string;
  aiCreatedPrompt: string;
  precision: number;
  status: "processing" | "ready" | "failed";
  createdAt?: string;
  updatedAt?: string;
  inQueue?: boolean;
  aiError?: string;
  [key: string]: unknown;
}

export interface GraphStats {
  tag: string;
  nodes: number;
  edges: number;
  communities: number;
  built_at_commit: string | null;
}

export interface SerializedGraphPayload {
  version?: number;
  companyId?: string;
  builtAt?: string;
  nodes: unknown[];
  edges: unknown[];
}

interface ApiEnvelope<T = unknown> {
  status?: number;
  message?: string;
  data?: T;
}

function config(): { serverUrl: string; clientId: string; secretKey: string; defaultTag: string } {
  const cfg = vscode.workspace.getConfiguration("anamnesis");
  const serverUrl = (cfg.get<string>("serverUrl") || "").replace(/\/+$/, "");
  const clientId = (cfg.get<string>("clientId") || "").trim();
  const secretKey = (cfg.get<string>("secretKey") || "").trim();
  const defaultTag = (cfg.get<string>("defaultTag") || "default").trim();
  return { serverUrl, clientId, secretKey, defaultTag };
}

function authHeaders(clientId: string, secretKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (clientId) {
    headers["X-Client-Id"] = clientId;
  }
  if (secretKey) {
    headers["X-Secret-Key"] = secretKey;
  }
  return headers;
}

function requireConfig(): { serverUrl: string; clientId: string; secretKey: string } {
  const { serverUrl, clientId, secretKey } = config();
  if (!serverUrl) {
    throw new Error("No API Base URL configured. Set it via Anamnesis Settings.");
  }
  if (!clientId || !secretKey) {
    throw new Error("Client Id and Secret Key are required. Configure them in Anamnesis Settings.");
  }
  return { serverUrl, clientId, secretKey };
}

function htmlToSnippet(raw: string): string {
  return raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
}

async function parseEnvelope<T>(res: Response, payloadBytes?: number): Promise<T> {
  const raw = await res.text();
  let body: ApiEnvelope<T> = {};
  if (raw) {
    try {
      body = JSON.parse(raw) as ApiEnvelope<T>;
    } catch {
      /* nginx/html errors are not JSON */
    }
  }
  if (!res.ok) {
    if (res.status === 413) {
      const size =
        payloadBytes !== undefined
          ? ` This request was ${(payloadBytes / 1024 / 1024).toFixed(1)} MB.`
          : "";
      throw new Error(
        `Upload rejected (HTTP 413 Request Entity Too Large).${size} ` +
          "The API gateway nginx limit is still 1 MB; raise client_max_body_size " +
          "on apigateway.anamnesis.cloud to 100m (Express already allows 100 MB) and reload nginx."
      );
    }
    throw new ApiError(
      body.message || htmlToSnippet(raw) || res.statusText || `HTTP ${res.status}`,
      res.status,
      body.data
    );
  }
  if (body.data !== undefined) {
    return body.data;
  }
  return body as unknown as T;
}

/** An HTTP error response from the server (it was reachable). `data` is the envelope's data, if any. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

export const isApiStatus = (err: unknown, status: number): err is ApiError =>
  err instanceof ApiError && err.status === status;

const FETCH_TIMEOUT_MS = 120_000;
/** Timeout for /authenticate (connectivity probe, Test Connection). */
export const AUTH_TIMEOUT_MS = 8_000;

/**
 * Thrown when the server could not be reached at all (DNS, refused, reset,
 * timeout, VPN block). Distinct from an HTTP error response, which means the
 * server is reachable.
 */
export class NetworkError extends Error {
  constructor(message: string, readonly url: string) {
    super(message);
    this.name = "NetworkError";
  }
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH",
  "ENETUNREACH", "EPIPE", "ECONNABORTED", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

/** True when `err` means "could not reach the server" rather than "server said no". */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof NetworkError) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: unknown; message?: string; cause?: unknown };
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  // MCP errors carry numeric codes (e.g. -32603): only Node's string codes mean a network failure.
  if (typeof e.code === "string" && (NETWORK_CODES.has(e.code) || e.code.startsWith("UND_ERR_"))) return true;
  if (e.name === "TypeError" && /fetch failed|network/i.test(e.message || "")) return true;
  return e.cause !== undefined && e.cause !== err ? isNetworkError(e.cause) : false;
}

async function fetchTimed(
  url: string,
  init: RequestInit,
  timeoutMs: number = FETCH_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new NetworkError(`Request timed out after ${timeoutMs / 1000}s: ${url}`, url);
    }
    if (isNetworkError(err)) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      throw new NetworkError(
        `Could not reach ${url}: ${cause?.code || cause?.message || (err as Error).message}`,
        url
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson<T>(path: string): Promise<T> {
  const { serverUrl, clientId, secretKey } = requireConfig();
  const url = `${serverUrl}${path}`;
  const headers = authHeaders(clientId, secretKey);
  const res = await fetchTimed(url, { headers });
  return parseEnvelope<T>(res);
}

async function fetchWithMethod<T>(
  path: string,
  method: string,
  body?: unknown
): Promise<T> {
  const { serverUrl, clientId, secretKey } = requireConfig();
  const url = `${serverUrl}${path}`;
  const headers = authHeaders(clientId, secretKey);
  const encoded = body !== undefined ? JSON.stringify(body) : undefined;
  const res = await fetchTimed(url, {
    method,
    headers,
    body: encoded,
  });
  return parseEnvelope<T>(res, encoded ? Buffer.byteLength(encoded) : undefined);
}

export async function fetchGraph(tag?: string): Promise<GraphData> {
  const { defaultTag } = config();
  const projectName = encodeURIComponent(tag || defaultTag);
  return fetchJson<GraphData>(`/anamnesis-vscode-ext/graphs/${projectName}`);
}

export async function fetchStats(tag?: string): Promise<GraphStats> {
  const { defaultTag } = config();
  const projectName = encodeURIComponent(tag || defaultTag);
  return fetchJson<GraphStats>(
    `/anamnesis-vscode-ext/graphs/${projectName}?format=stats`
  );
}

export async function fetchProjects(): Promise<{ projects: ProjectMeta[]; count: number }> {
  return fetchJson<{ projects: ProjectMeta[]; count: number }>(
    `/anamnesis-vscode-ext/projects`
  );
}

/** Returns the authenticated user profile (Client Id + Secret Key). */
export async function fetchAuthUser(): Promise<AuthUser> {
  const { serverUrl, clientId, secretKey } = requireConfig();
  const url = `${serverUrl}/anamnesis-vscode-ext/authenticate`;
  const res = await fetchTimed(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, secretKey }),
    },
    AUTH_TIMEOUT_MS
  );
  if (!res.ok) {
    // Keep the HTTP status so callers can tell "rejected" (4xx) from "server down" (5xx).
    const err = new Error(await parseEnvelope<AuthUser>(res).then(() => "", (e) => e.message)) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return parseEnvelope<AuthUser>(res);
}

export async function createRepo(projectName: string): Promise<unknown> {
  return fetchWithMethod(`/anamnesis-vscode-ext/repos`, "POST", { projectName });
}

export async function uploadGraph(
  projectName: string,
  graph: SerializedGraphPayload
): Promise<unknown> {
  return fetchWithMethod(
    `/anamnesis-vscode-ext/graphs/${encodeURIComponent(projectName)}`,
    "PUT",
    graph
  );
}

export async function deleteGraph(
  tag: string
): Promise<{ ok: boolean; tag: string; deleted: string[] }> {
  return fetchWithMethod(
    `/anamnesis-vscode-ext/graphs/${encodeURIComponent(tag)}`,
    "DELETE"
  );
}

export async function fetchPrompts(projectName: string): Promise<PromptRow[]> {
  const encoded = encodeURIComponent(projectName);
  const rows = await fetchJson<PromptRow[]>(
    `/anamnesis-vscode-ext/projects/${encoded}/prompts`
  );
  return Array.isArray(rows) ? rows : [];
}

export async function createPrompt(
  projectName: string,
  body: { title: string; prompt: string; promptParameters?: string; skipAiGeneration?: boolean }
): Promise<PromptRow> {
  const encoded = encodeURIComponent(projectName);
  return fetchWithMethod<PromptRow>(
    `/anamnesis-vscode-ext/projects/${encoded}/prompts`,
    "POST",
    body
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
  const encodedProject = encodeURIComponent(projectName);
  const encodedPrompt = encodeURIComponent(promptId);
  return fetchWithMethod<PromptRow>(
    `/anamnesis-vscode-ext/projects/${encodedProject}/prompts/${encodedPrompt}`,
    "PUT",
    body
  );
}

export async function deletePromptEntry(
  projectName: string,
  promptId: string
): Promise<{ deleted: boolean }> {
  const encodedProject = encodeURIComponent(projectName);
  const encodedPrompt = encodeURIComponent(promptId);
  return fetchWithMethod<{ deleted: boolean }>(
    `/anamnesis-vscode-ext/projects/${encodedProject}/prompts/${encodedPrompt}`,
    "DELETE"
  );
}

export async function fetchCredentialSets(): Promise<CredentialSetRow[]> {
  const rows = await fetchJson<CredentialSetRow[]>(
    `/anamnesis-vscode-ext/credentials`
  );
  return Array.isArray(rows) ? rows : [];
}

export async function fetchCredentialSet(
  credentialId: string
): Promise<CredentialSetDetail> {
  return fetchJson<CredentialSetDetail>(
    `/anamnesis-vscode-ext/credentials/${encodeURIComponent(credentialId)}`
  );
}

export async function createCredentialSet(body: {
  name: string;
  description?: string;
  projectTags?: string[];
  keyCount: number;
  cipher: CipherBlob;
}): Promise<CredentialSetRow> {
  return fetchWithMethod<CredentialSetRow>(
    `/anamnesis-vscode-ext/credentials`,
    "POST",
    body
  );
}

export async function updateCredentialSet(
  credentialId: string,
  body: {
    name: string;
    description?: string;
    projectTags?: string[];
    keyCount: number;
    cipher: CipherBlob;
  }
): Promise<CredentialSetRow> {
  return fetchWithMethod<CredentialSetRow>(
    `/anamnesis-vscode-ext/credentials/${encodeURIComponent(credentialId)}`,
    "PUT",
    body
  );
}

export async function setCredentialSetLocked(
  credentialId: string,
  locked: boolean
): Promise<CredentialSetRow> {
  return fetchWithMethod<CredentialSetRow>(
    `/anamnesis-vscode-ext/credentials/${encodeURIComponent(credentialId)}/lock`,
    "PATCH",
    { locked }
  );
}

export async function deleteCredentialSet(
  credentialId: string
): Promise<{ deleted: boolean }> {
  return fetchWithMethod<{ deleted: boolean }>(
    `/anamnesis-vscode-ext/credentials/${encodeURIComponent(credentialId)}`,
    "DELETE"
  );
}

export interface AiContextRow {
  _id: string;
  projectName: string;
  /** Latest text. Left out by list calls with `summary`. */
  context: string;
  updatedAt?: string;
  updatedBy?: string;
  /** Latest version number (0 = saved before versioning; undefined = server without versions). */
  version?: number;
  /** Input-token estimate (o200k_base). */
  tokens?: number;
  /** Characters in the text. */
  size?: number;
  versionsKept?: number;
}

export type AiContextSaveMode = "merge" | "replace" | "edit" | "restore";
export type AiContextSource = "mcp" | "ide" | "portal" | "sync" | "restore" | "legacy" | "api";

export interface AiContextSaveBody {
  projectName: string;
  context: string;
  mode?: AiContextSaveMode;
  /** The version the text was based on; an older one gives 409 for edit/replace unless `force`. */
  baseVersion?: number;
  removeSections?: string[];
  changeSummary?: string;
  source?: AiContextSource;
  force?: boolean;
}

export interface AiContextMergeReport {
  replaced: string[];
  added: string[];
  removed: string[];
  keptUnchanged: string[];
  keptUnchangedCount: number;
  preambleReplaced: boolean;
  warnings: string[];
}

export interface AiContextSaveResult extends AiContextRow {
  saveStatus?: "created" | "saved" | "unchanged";
  previousVersion?: number;
  mergeReport?: AiContextMergeReport;
  concurrentChange?: boolean;
  mergedOnto?: number;
  restoredFrom?: number;
}

export interface AiContextVersionMeta {
  version: number;
  projectName: string;
  size: number;
  tokens: number;
  source: string;
  mode: string;
  baseVersion?: number;
  changeSummary?: string;
  createdBy?: string;
  createdAt?: string;
}

export interface AiContextVersionRow extends AiContextVersionMeta {
  context: string;
  mergeReport?: AiContextMergeReport;
}

export interface AiContextVersionList {
  id: string;
  projectName: string;
  latestVersion: number;
  versionsKept: number;
  versions: AiContextVersionMeta[];
}

/** 409 data when an edit was based on an older version. */
export interface AiContextConflict {
  latestVersion: number;
  baseVersion: number;
  id?: string;
}

export const aiContextConflictOf = (err: unknown): AiContextConflict | undefined => {
  if (!isApiStatus(err, 409)) return undefined;
  const d = err.data as Partial<AiContextConflict> | undefined;
  return d && typeof d.latestVersion === "number" ? (d as AiContextConflict) : undefined;
};

export async function fetchAiContexts(summary = false): Promise<AiContextRow[]> {
  const rows = await fetchJson<AiContextRow[]>(`/anamnesis-vscode-ext/ai-context${summary ? "?summary=1" : ""}`);
  return Array.isArray(rows) ? rows : [];
}

export async function fetchAiContext(id: string): Promise<AiContextRow> {
  return fetchJson<AiContextRow>(
    `/anamnesis-vscode-ext/ai-context/${encodeURIComponent(id)}`
  );
}

export async function saveAiContext(body: AiContextSaveBody): Promise<AiContextSaveResult> {
  return fetchWithMethod<AiContextSaveResult>(`/anamnesis-vscode-ext/ai-context`, "POST", body);
}

export async function updateAiContext(
  id: string,
  body: AiContextSaveBody
): Promise<AiContextSaveResult> {
  return fetchWithMethod<AiContextSaveResult>(
    `/anamnesis-vscode-ext/ai-context/${encodeURIComponent(id)}`,
    "PUT",
    body
  );
}

export async function fetchAiContextVersions(id: string): Promise<AiContextVersionList> {
  return fetchJson<AiContextVersionList>(
    `/anamnesis-vscode-ext/ai-context/${encodeURIComponent(id)}/versions`
  );
}

/** One version with its text. 0 = latest, negative = counted back from the latest. */
export async function fetchAiContextVersion(id: string, version: number): Promise<AiContextVersionRow> {
  return fetchJson<AiContextVersionRow>(
    `/anamnesis-vscode-ext/ai-context/${encodeURIComponent(id)}/versions/${version}`
  );
}

export async function restoreAiContextVersion(id: string, version: number): Promise<AiContextSaveResult> {
  return fetchWithMethod<AiContextSaveResult>(
    `/anamnesis-vscode-ext/ai-context/${encodeURIComponent(id)}/versions/${version}/restore`,
    "POST",
    { source: "ide" }
  );
}

export async function deleteAiContext(id: string): Promise<{ deleted: boolean }> {
  return fetchWithMethod<{ deleted: boolean }>(
    `/anamnesis-vscode-ext/ai-context/${encodeURIComponent(id)}`,
    "DELETE"
  );
}

// ---------------------------------------------------------------- diagrams

/** Who made a state of a diagram: an agent, the user in a tab, an upload, or the return to an older state. */
export type DiagramSource = "mcp" | "ide" | "sync" | "restore" | "portal";

export interface DiagramCounts {
  pages: number;
  shapes: number;
  lines: number;
  /** Bytes of the stored document. */
  size: number;
}

export interface DiagramRow extends DiagramCounts {
  _id: string;
  projectName: string;
  name: string;
  /** Goes up by one with every change of the drawing. */
  revision: number;
  appVersion?: string;
  updatedSource?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DiagramDetail extends DiagramRow {
  /** The saved file of the diagram application, as JSON text. */
  document: string;
}

export interface DiagramVersionMeta extends DiagramCounts {
  revision: number;
  name: string;
  source: string;
  changeSummary?: string;
  createdAt?: string;
}

export interface DiagramVersionList {
  latestRevision: number;
  versionsKept: number;
  versions: DiagramVersionMeta[];
}

export interface DiagramCreateBody {
  projectName: string;
  name: string;
  document: string;
  source?: DiagramSource;
  changeSummary?: string;
  appVersion?: string;
}

export interface DiagramSaveBody extends Partial<DiagramCreateBody> {
  /** The revision that the change was made on. Needed with a document: an older one than the newest gives 409. */
  baseRevision?: number;
}

export interface DiagramSaveResult extends DiagramRow {
  saveStatus?: "created" | "saved" | "unchanged";
}

/** Data of a 409: somebody else saved first, or another diagram has that name. */
export type DiagramConflict =
  | { reason: "revision"; id: string; latestRevision: number; updatedSource?: string }
  | { reason: "name"; id: string; projectName: string; name: string };

export const diagramConflictOf = (err: unknown): DiagramConflict | undefined => {
  const data = isApiStatus(err, 409) ? (err.data as Partial<DiagramConflict> | undefined) : undefined;
  return data?.reason === "revision" || data?.reason === "name" ? (data as DiagramConflict) : undefined;
};

const DIAGRAMS = `/anamnesis-vscode-ext/diagrams`;
const diagramPath = (id: string) => `${DIAGRAMS}/${encodeURIComponent(id)}`;

export async function fetchDiagrams(): Promise<DiagramRow[]> {
  const rows = await fetchJson<DiagramRow[]>(DIAGRAMS);
  return Array.isArray(rows) ? rows : [];
}

export const fetchDiagram = (id: string): Promise<DiagramDetail> => fetchJson<DiagramDetail>(diagramPath(id));

/** The diagram, or only its row when nothing is newer than `revision`. */
export const fetchDiagramIfNewer = (id: string, revision: number): Promise<DiagramRow & { unchanged?: true; document?: string }> =>
  fetchJson(`${diagramPath(id)}?ifRevision=${revision}`);

export const createDiagram = (body: DiagramCreateBody): Promise<DiagramSaveResult> => fetchWithMethod(DIAGRAMS, "POST", body);

export const updateDiagram = (id: string, body: DiagramSaveBody): Promise<DiagramSaveResult> =>
  fetchWithMethod(diagramPath(id), "PUT", body);

export const deleteDiagram = (id: string): Promise<{ deleted: boolean }> => fetchWithMethod(diagramPath(id), "DELETE");

export const fetchDiagramVersions = (id: string): Promise<DiagramVersionList> => fetchJson(`${diagramPath(id)}/versions`);

export const fetchDiagramVersion = (id: string, revision: number): Promise<DiagramVersionMeta & { document: string }> =>
  fetchJson(`${diagramPath(id)}/versions/${revision}`);

export const restoreDiagramVersion = (id: string, revision: number): Promise<DiagramSaveResult> =>
  fetchWithMethod(`${diagramPath(id)}/versions/${revision}/restore`, "POST", {});

/** A setting of the diagram application, such as the style presets. `value` is what the application stores. */
export interface DiagramSetting {
  key: string;
  value: string;
  revision: number;
}

const DIAGRAM_SETTINGS = `/anamnesis-vscode-ext/diagram-settings`;

/** Data of a 409: the setting was changed elsewhere, and this is its newest value. */
export const settingConflictOf = (err: unknown): DiagramSetting | undefined => {
  const data = isApiStatus(err, 409) ? (err.data as (Partial<DiagramSetting> & { reason?: string }) | undefined) : undefined;
  return data?.reason === "setting" ? (data as DiagramSetting) : undefined;
};

export const fetchDiagramSettings = (): Promise<DiagramSetting[]> => fetchJson<DiagramSetting[]>(DIAGRAM_SETTINGS);

/** `baseRevision` is the revision that was read last, and 0 for a new setting. */
export const putDiagramSetting = (key: string, body: { value: string; baseRevision: number }): Promise<DiagramSetting> =>
  fetchWithMethod(`${DIAGRAM_SETTINGS}/${encodeURIComponent(key)}`, "PUT", body);

interface ApiEnvelopeAuth {
  status?: number;
  message?: string;
  data?: AuthUser;
}

/**
 * Authenticates against st-ck-server using Client Id + Secret Key.
 */
export async function testConnection(
  serverUrl?: string,
  clientId?: string,
  secretKey?: string
): Promise<{ ok: boolean; status?: number; detail: string; latencyMs?: number }> {
  const rawUrl = (serverUrl ?? config().serverUrl).trim();
  const cid = (clientId ?? config().clientId).trim();
  const skey = (secretKey ?? config().secretKey).trim();

  if (!rawUrl) {
    return { ok: false, detail: "No API Base URL provided. Enter the server URL first." };
  }
  if (!cid) {
    return { ok: false, detail: "Client Id is required. Copy it from Anamnesis Settings → View Credentials." };
  }
  if (!skey) {
    return { ok: false, detail: "Secret Key is required. Copy it from Anamnesis Settings → View Credentials." };
  }

  const url = rawUrl.replace(/\/+$/, "");
  const started = Date.now();
  try {
    const res = await fetchTimed(
      `${url}/anamnesis-vscode-ext/authenticate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: cid, secretKey: skey }),
      },
      AUTH_TIMEOUT_MS
    );
    const latencyMs = Date.now() - started;
    const body = (await res.json().catch(() => ({}))) as ApiEnvelopeAuth;

    if (res.ok && body.data) {
      const role = body.data.role ? `, role: ${body.data.role}` : "";
      const keyName = body.data.keyName ? `, key: ${body.data.keyName}` : "";
      const name = [body.data.firstName, body.data.lastName].filter(Boolean).join(" ");
      const who = name || body.data.email || body.data.userId || "";
      const whoPart = who ? ` as ${who}` : "";
      return {
        ok: true,
        status: res.status,
        latencyMs,
        detail: `Authenticated${whoPart} (${res.status}) ${latencyMs}ms${keyName}${role}`,
      };
    }

    const message = body.message || res.statusText || "Authentication failed";
    return {
      ok: false,
      status: res.status,
      latencyMs,
      detail: `HTTP ${res.status}: ${message}`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: `Could not reach ${url}/anamnesis-vscode-ext/authenticate: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export { config };
