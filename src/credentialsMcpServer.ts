import * as http from "http";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { config, fetchCredentialSet, fetchCredentialSets, isNetworkError, projectTagsOf } from "./api";
import { contextForCipher, decryptCredentialSet } from "./credentialsCrypto";
import { DEFAULT_EXPORT_TTL_MINUTES, exportCredentialSet, shellQuote } from "./credentialsExport";
import { LOCAL_GRAPH_TOOLS } from "./graphQuery";
import { SECTIONS_SCHEMA_PROPS, SECTIONS_TOOL_HINT, sectionOptions, shapeContextToolResult } from "./contextSections";
import { diagramTools } from "./diagram/diagramTools";
import { createPreview, servePreview } from "./diagram/previewPage";
import { describeReason, getModeState, isLocalMode, markOffline, modeReady } from "./mode";

/**
 * Local MCP gateway, bound to 127.0.0.1 and protected by a bearer token:
 *
 *   /mcp        anamnesis-credentials  list/decrypt credential sets (cloud or local store)
 *   /graph/mcp  anamnesis              graph + AI Context tools. Cloud mode: each call is
 *               relayed through an MCP client session to Anamnesis Cloud. Local mode:
 *               answered from ~/.anamnesis/local. The mode is checked per request, so
 *               agents never need to reconnect when connectivity changes.
 *   /diagram/mcp  anamnesis-diagram    architecture diagrams as text (diagram/diagramTools.ts)
 *   /diagram/view/<key>/               a read-only page of one diagram (diagram/previewPage.ts), without the token
 *
 * Every IDE app (VS Code, Cursor, ...) runs its own gateway on its own port, so its
 * agents are always served with that IDE's settings. Windows of the same app share
 * one (they share settings). So does the Claude Code in that IDE (claudeCodeEntries in
 * aiTools.ts). A Claude Code outside the IDEs gets a shared port served by whichever IDE
 * is open; another IDE takes it over within a second when that IDE closes.
 */

const PORT_BASE = Number(process.env.ANAMNESIS_GATEWAY_PORT_BASE) || 17840;
/** For a Claude Code outside the IDEs. */
const SHARED_PORT = PORT_BASE;
const APP_PORT_MIN = PORT_BASE + 1;
const APP_PORT_COUNT = 20;
/** Stable first choice per app, so configs rarely change. */
const DEFAULT_APP_OFFSET: Record<string, number> = { vscode: 0, cursor: 1, "vscode-insiders": 2, vscodium: 3 };
/** A busy extension host (scan, GC, startup) can take seconds to answer. */
const PROBE_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 2_000;
/** Fallback for owners that crash without releasing; releases are seen via fs.watch. */
const TAKEOVER_POLL_MS = 10_000;

export interface GatewayIdentity {
  /** Stable app id: vscode, cursor, vscode-insiders, vscodium. */
  app: string;
  /** Display name, e.g. "Cursor". */
  label: string;
  /** Version of this extension. */
  version?: string;
}

export interface GatewayEndpoint {
  port: number;
  /** anamnesis-credentials endpoint. */
  url: string;
  /** anamnesis (graph + AI Context) gateway endpoint. */
  graphUrl: string;
  /** anamnesis-diagram endpoint. */
  diagramUrl: string;
}

export interface CredentialsMcpInfo extends GatewayEndpoint {
  /** This IDE app's gateway (url/graphUrl/port above). */
  app: string;
  token: string;
  /** The shared endpoint; undefined when its port is held by another program. */
  shared?: GatewayEndpoint;
}

let identity: GatewayIdentity = { app: "vscode", label: "Visual Studio Code" };

/** Call once on activation, before the gateway starts. */
export function setGatewayIdentity(id: GatewayIdentity): void {
  identity = id;
}

export function getGatewayIdentity(): GatewayIdentity {
  return identity;
}

/** Minutes an exported credentials file lives (setting anamnesis.credentials.exportTtlMinutes). */
let exportTtlMinutes = DEFAULT_EXPORT_TTL_MINUTES;
export function setCredentialExportTtl(minutes: number | undefined): void {
  const n = Number(minutes);
  exportTtlMinutes = Number.isFinite(n) && n > 0 ? Math.min(1440, Math.max(1, Math.round(n))) : DEFAULT_EXPORT_TTL_MINUTES;
}

/** Rules returned with every export (also in the skill). */
export const CREDENTIAL_FILE_RULES =
  'Load the file only inside the command that needs it and reference the variables, e.g. "$NAME_PASSWORD". ' +
  "Never open, cat, head, grep, copy or print the file, never echo the variables, never run env / printenv / set / declare -p, " +
  "and avoid flags that print secrets (curl -v, --trace, set -x, ssh -v, debug logging). Never write the values into files, " +
  "commits, AI Context, memory or chat. If a step needs the visible value (e.g. a browser login form), ask the user to do it.";

/** Who answered a tool call, so agents (and users) can tell cloud from local answers. */
function servedBy() {
  const s = getModeState();
  return {
    ide: identity.label,
    mode: s.mode,
    ...(s.mode === "local" ? { reason: s.reason, detail: s.detail } : {}),
  };
}

type ToolResult = { isError?: boolean; content: { type: "text"; text: string }[] };

const textResult = (data: unknown): ToolResult => ({
  content: [
    {
      type: "text" as const,
      text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
    },
  ],
});

function createServer(): McpServer {
  const server = new McpServer({ name: "anamnesis-credentials", version: "1.0.0" });
  const register = server.registerTool.bind(server) as (
    name: string,
    config: { description: string; inputSchema?: Record<string, unknown> },
    handler: (args?: Record<string, unknown>) => Promise<ToolResult>,
  ) => void;

  register(
    "list_credential_sets",
    {
      description:
        "List encrypted credential sets stored for this Anamnesis user. Returns names and metadata only, never secret values. Includes whether each set is locked in the sidebar, and servedBy (which IDE answered, cloud or local mode).",
    },
    async () => {
      const rows = await fetchCredentialSets();
      return textResult({
        servedBy: servedBy(),
        count: rows.length,
        sets: rows.map((row) => ({
          id: row._id,
          name: row.name,
          description: row.description || "",
          projectTags: projectTagsOf(row),
          keyCount: row.keyCount ?? 0,
          locked: row.locked === true,
          updatedAt: row.updatedAt,
        })),
      });
    },
  );

  register(
    "get_credentials",
    {
      description:
        "Make a named Anamnesis credential set available to your shell commands WITHOUT returning its values: the set is " +
        "decrypted inside the local extension and written to a private env file (~/.anamnesis/credentials/<set>.env, " +
        "readable only by the user, deleted automatically after a few minutes). Returns the file path, the environment " +
        "variable for each key and a usage line; never the values. " + CREDENTIAL_FILE_RULES +
        " Use only when the user refers to stored credentials.",
      inputSchema: {
        name: z.string(),
      },
    },
    async (args) => {
      const name = String(args?.name ?? "");
      const wanted = name.trim().toLowerCase();
      const rows = await fetchCredentialSets();
      const match = rows.find((row) => (row.name || "").trim().toLowerCase() === wanted)
        || rows.find((row) => (row.name || "").toLowerCase().includes(wanted));
      if (!match) {
        const by = servedBy();
        const why = by.mode === "local"
          ? ` ${by.ide}'s Anamnesis gateway is in local mode (${describeReason(by.reason)}), so only ` +
            `credential sets saved on this machine are available. Cloud credential sets return once ` +
            `${by.ide} reconnects; see the Anamnesis status bar items in ${by.ide}.`
          : "";
        return { ...textResult({ error: `No credential set named "${name}".${why}`, servedBy: by }), isError: true };
      }
      const detail = await fetchCredentialSet(match._id);
      const entries = decryptCredentialSet(detail.cipher, await contextForCipher(detail.cipher));
      // The values stay on this machine: only the file path and variable names go back to the agent.
      const exported = exportCredentialSet({
        setName: detail.name,
        entries,
        ttlMinutes: exportTtlMinutes,
        writer: { app: identity.app, pid: process.pid },
      });
      const example = exported.variables.find((v) => v.type === "password" && !v.file) ?? exported.variables[0];
      const exampleRef = example ? '"$' + example.variable + '"' : "the variables";
      return textResult({
        servedBy: servedBy(),
        name: detail.name,
        description: detail.description || "",
        projectTags: projectTagsOf(detail),
        file: exported.file,
        expiresAt: exported.expiresAt,
        variables: exported.variables,
        usage: "set -a; . " + shellQuote(exported.file) + "; set +a; <command using " + exampleRef + ">",
        rules: CREDENTIAL_FILE_RULES,
        note:
          "Values are not included. Multi-line values (keys, certificates) are in their own files; their variable " +
          "(ending in _FILE) holds that path. Call get_credentials again to rewrite an expired file.",
      });
    },
  );

  return server;
}

// ------------------------------------------------------------- graph gateway

let cloudClient: { key: string; client: Client } | undefined;

async function getCloudClient(): Promise<Client> {
  const { serverUrl, clientId, secretKey } = config();
  const key = `${serverUrl}|${clientId}|${secretKey}`;
  if (cloudClient && cloudClient.key === key) {
    return cloudClient.client;
  }
  await resetCloudClient();
  const client = new Client({ name: "anamnesis-local-gateway", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${serverUrl}/anamnesis-vscode-ext/mcp`), {
    requestInit: { headers: { "X-Client-Id": clientId, "X-Secret-Key": secretKey } },
  });
  await client.connect(transport);
  cloudClient = { key, client };
  return client;
}

async function resetCloudClient(): Promise<void> {
  const current = cloudClient;
  cloudClient = undefined;
  try {
    await current?.client.close();
  } catch {
    // ignore
  }
}

/**
 * Run `fn` against the cloud MCP server. Retries once with a fresh session
 * (sessions expire); a network failure switches to local mode and returns
 * undefined so the caller answers locally.
 */
async function viaCloud<T>(fn: (client: Client) => Promise<T>): Promise<T | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fn(await getCloudClient());
    } catch (err) {
      await resetCloudClient();
      if (isNetworkError(err)) {
        markOffline(err instanceof Error ? err.message : String(err));
        return undefined;
      }
      if (attempt === 1) {
        throw err;
      }
    }
  }
  return undefined;
}

function localToolList() {
  return {
    tools: LOCAL_GRAPH_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  };
}

function runLocalTool(name: string, args: Record<string, unknown>) {
  const tool = LOCAL_GRAPH_TOOLS.find((t) => t.name === name);
  if (!tool) {
    return { isError: true, content: [{ type: "text" as const, text: `Tool "${name}" is not available in local mode.` }] };
  }
  try {
    return textResult(tool.run(args));
  } catch (err) {
    return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
  }
}

/** Cloud tool list + the gateway's get_project_context options (sections, outline). */
function withSectionOptions<T extends { tools?: unknown }>(res: T): T {
  if (!Array.isArray(res.tools)) return res;
  const tools = (res.tools as Array<Record<string, any>>).map((t) => {
    if (t?.name !== "get_project_context") return t;
    const schema = t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} };
    const description = String(t.description ?? "");
    return {
      ...t,
      description: description.includes("outline: true") ? description : description + SECTIONS_TOOL_HINT,
      inputSchema: { ...schema, properties: { ...(schema.properties ?? {}), ...SECTIONS_SCHEMA_PROPS } },
    };
  });
  return { ...res, tools };
}

function withoutSectionArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { sections: _s, outline: _o, ...rest } = args;
  void _s;
  void _o;
  return rest;
}

function createGraphServer(): Server {
  const server = new Server(
    { name: "anamnesis", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await modeReady();
    if (!isLocalMode()) {
      const res = await viaCloud((c) => c.listTools());
      if (res) return withSectionOptions(res);
    }
    return localToolList();
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    await modeReady();
    // get_project_context sections / outline: the gateway asks the cloud for the whole text (the cloud tool
    // may not know these arguments) and returns only the requested part.
    const opts = name === "get_project_context" ? sectionOptions(args) : undefined;
    if (!isLocalMode()) {
      const cloudArgs = opts?.active ? withoutSectionArgs(args) : args;
      const res = await viaCloud((c) => c.callTool({ name, arguments: cloudArgs }));
      if (res) return opts?.active ? shapeContextToolResult(res as { isError?: unknown; content?: unknown }, opts) : res;
    }
    return runLocalTool(name, args);
  });
  return server;
}

function createDiagramServer(port: number): McpServer {
  const server = new McpServer(
    { name: "anamnesis-diagram", version: "1.0.0" },
    { instructions: "Draws and changes architecture, sequence and UML diagrams of the user as text. Read diagram_guide before the first diagram." }
  );
  const tools = diagramTools({
    app: identity.app,
    servedBy,
    previewUrl: (row, document, elements) => createPreview(port, { document, elements, info: { id: row._id, project: row.projectName, revision: row.revision } }),
  });
  // The types of the SDK for a list of tools with different parameters are too deep for the compiler.
  const register = server.registerTool.bind(server) as unknown as (name: string, config: object, run: (args: unknown) => Promise<unknown>) => void;
  for (const { name, description, inputSchema, run } of tools) register(name, { description, inputSchema }, run);
  return server;
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/** Identity headers on the authorised GET answer, read by probes and the status bar. */
function identityHeaders(): Record<string, string> {
  const s = getModeState();
  return {
    "X-Anamnesis-App": identity.app,
    "X-Anamnesis-Ide": encodeURIComponent(identity.label),
    "X-Anamnesis-Pid": String(process.pid),
    "X-Anamnesis-Mode": s.mode,
    "X-Anamnesis-Reason": s.reason ?? "",
    "X-Anamnesis-Version": identity.version ?? "",
  };
}

function listen(port: number, token: string): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = req.url || "/";
      const route = url.split("?")[0].replace(/\/+$/, "");
      if (servePreview(req, res)) return;
      if (route !== "/mcp" && route !== "/graph/mcp" && route !== "/diagram/mcp") {
        res.writeHead(404).end("Not found");
        return;
      }
      const auth = String(req.headers.authorization || "");
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401).end("Unauthorized");
        return;
      }
      if (req.method === "GET" || req.method === "DELETE") {
        res.writeHead(405, { Allow: "POST", ...identityHeaders() }).end("Method not allowed");
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end("Method not allowed");
        return;
      }
      try {
        const body = await readBody(req);
        const mcp = route === "/graph/mcp" ? createGraphServer() : route === "/diagram/mcp" ? createDiagramServer(port) : createServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: err instanceof Error ? err.message : "Internal error" },
            id: null,
          }));
        }
      }
    });

    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}

/** Bind `port`, or undefined when it is in use (or not bindable). */
async function tryListen(port: number, token: string): Promise<http.Server | undefined> {
  try {
    return await listen(port, token);
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------- shared state

/**
 * ~/.anamnesis/credentials-mcp.json (mode 0600), shared by every VS Code and
 * Cursor window: one bearer token for all gateways, plus the port each IDE app
 * last used. A stable token means MCP clients that loaded their config before
 * this window started keep working.
 */
const STATE_DIR = path.join(os.homedir(), ".anamnesis");
const STATE_FILE_NAME = "credentials-mcp.json";
const STATE_FILE = path.join(STATE_DIR, STATE_FILE_NAME);

interface SharedState {
  token: string;
  /** App id -> port of that app's gateway. */
  ports?: Record<string, number>;
  /** Touched when an owner releases a port, so waiting windows take over at once. */
  releasedAt?: number;
}

function readSharedState(): SharedState | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    if (parsed && typeof parsed.token === "string" && /^[0-9a-f]{48}$/.test(parsed.token)) {
      return parsed;
    }
  } catch {
    // missing or unreadable
  }
  return undefined;
}

function writeSharedState(state: SharedState): void {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

function updateSharedState(change: (state: SharedState) => void): void {
  try {
    const state = readSharedState();
    if (!state) return;
    change(state);
    delete (state as { port?: number }).port; // pre-1.4.13 single shared port
    writeSharedState(state);
  } catch {
    // best effort
  }
}

function loadOrCreateToken(): string {
  const existing = readSharedState();
  if (existing) {
    return existing.token;
  }
  const token = randomBytes(24).toString("hex");
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  try {
    // Exclusive create: if two IDEs start together, only one token wins.
    fs.writeFileSync(STATE_FILE, JSON.stringify({ token }, null, 2) + "\n", {
      encoding: "utf-8", mode: 0o600, flag: "wx",
    });
    return token;
  } catch {
    return readSharedState()?.token ?? token;
  }
}

function rememberAppPort(port: number): void {
  if (readSharedState()?.ports?.[identity.app] === port) return;
  updateSharedState((s) => {
    s.ports = { ...(s.ports ?? {}), [identity.app]: port };
  });
}

// -------------------------------------------------------------------- probes

export interface GatewayPeer {
  app: string;
  ide: string;
  pid: number;
  mode: string;
  reason?: string;
  /** Version of its extension. Empty before 1.5.0, whose gateway has no diagrams. */
  version?: string;
}

type Probe =
  | { kind: "ours"; peer: GatewayPeer }
  /** Accepted the connection but did not answer in time: a busy extension host. */
  | { kind: "busy" }
  /** Something else (another program, or a pre-1.4.13 gateway) holds the port. */
  | { kind: "foreign" }
  | { kind: "free" };

function probeOnce(port: number, token: string, timeoutMs: number): Promise<Probe> {
  return new Promise((resolve) => {
    let connected = false;
    let settled = false;
    const done = (p: Probe) => {
      if (!settled) {
        settled = true;
        resolve(p);
      }
    };
    const req = http.request(
      { host: "127.0.0.1", port, path: "/mcp", method: "GET", agent: false,
        headers: { Authorization: `Bearer ${token}` } },
      (res) => {
        res.resume();
        const h = res.headers;
        const app = h["x-anamnesis-app"];
        if (res.statusCode === 405 && typeof app === "string" && app) {
          done({
            kind: "ours",
            peer: {
              app,
              ide: decodeURIComponent(String(h["x-anamnesis-ide"] ?? app)),
              pid: Number(h["x-anamnesis-pid"]) || 0,
              mode: String(h["x-anamnesis-mode"] ?? ""),
              reason: String(h["x-anamnesis-reason"] ?? "") || undefined,
              version: String(h["x-anamnesis-version"] ?? "") || undefined,
            },
          });
        } else {
          done({ kind: "foreign" });
        }
      }
    );
    req.on("socket", (socket) => socket.once("connect", () => { connected = true; }));
    req.setTimeout(timeoutMs, () => {
      done(connected ? { kind: "busy" } : { kind: "foreign" });
      req.destroy();
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      done(err.code === "ECONNREFUSED" ? { kind: "free" } : connected ? { kind: "busy" } : { kind: "foreign" });
    });
    req.end();
  });
}

/** Probe with one retry when the owner is busy, so a slow host is not mistaken for a stranger. */
async function probePort(port: number, token: string): Promise<Probe> {
  const first = await probeOnce(port, token, PROBE_TIMEOUT_MS);
  return first.kind === "busy" ? probeOnce(port, token, PROBE_TIMEOUT_MS) : first;
}

// --------------------------------------------------------------------- slots

interface Slot {
  port?: number;
  /** Set when this window owns the listener; otherwise another window serves the port. */
  server?: http.Server;
}

const appSlot: Slot = {};
const sharedSlot: Slot = { port: SHARED_PORT };
/** The shared port is held by another program: a Claude Code outside the IDEs falls back to this app's port. */
let sharedUnavailable = false;
let token: string | undefined;
let starting: Promise<CredentialsMcpInfo> | undefined;

function endpoint(port: number): GatewayEndpoint {
  const base = `http://127.0.0.1:${port}`;
  return { port, url: `${base}/mcp`, graphUrl: `${base}/graph/mcp`, diagramUrl: `${base}/diagram/mcp` };
}

function currentInfo(): CredentialsMcpInfo | undefined {
  if (!token || appSlot.port === undefined) return undefined;
  return {
    ...endpoint(appSlot.port),
    app: identity.app,
    token,
    shared: sharedUnavailable ? undefined : endpoint(SHARED_PORT),
  };
}

/**
 * Port that agents started by this IDE use. Known before the gateway runs, because Claude Code can
 * be started earlier than that.
 */
export const expectedAppPort = (): number => appSlot.port ?? appPortOrder().order[0];

export function getCredentialsMcpInfo(): CredentialsMcpInfo | undefined {
  return currentInfo();
}

function appPortOrder(): { order: number[]; remembered?: number } {
  const ports = readSharedState()?.ports ?? {};
  const inRange = (p: unknown): p is number =>
    typeof p === "number" && p >= APP_PORT_MIN && p < APP_PORT_MIN + APP_PORT_COUNT;
  const remembered = inRange(ports[identity.app]) ? ports[identity.app] : undefined;
  const otherApps = new Set(Object.entries(ports).filter(([a]) => a !== identity.app).map(([, p]) => p));
  const all = Array.from({ length: APP_PORT_COUNT }, (_, i) => APP_PORT_MIN + i);
  const offset = DEFAULT_APP_OFFSET[identity.app];
  const fallback = offset !== undefined && !otherApps.has(APP_PORT_MIN + offset) ? APP_PORT_MIN + offset : undefined;
  const preferred = remembered ?? fallback;
  const order = [
    ...(preferred !== undefined ? [preferred] : []),
    ...all.filter((p) => !otherApps.has(p)),
    ...all.filter((p) => otherApps.has(p)),
  ];
  return { order: [...new Set(order)], remembered };
}

/** Own this app's port, or follow another window of the same app that owns it. */
async function claimAppSlot(tok: string): Promise<void> {
  const { order, remembered } = appPortOrder();
  for (const port of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const server = await tryListen(port, tok);
      if (server) {
        appSlot.port = port;
        appSlot.server = server;
        rememberAppPort(port);
        return;
      }
      const probe = await probePort(port, tok);
      if (probe.kind === "ours" && probe.peer.app === identity.app) {
        appSlot.port = port; // another window of this app serves it
        return;
      }
      if (probe.kind === "busy" && port === remembered) {
        appSlot.port = port; // our app's port, owner too busy to answer: never start a second one
        return;
      }
      if (probe.kind !== "free") break; // another app or program: next port
      // Freed between bind and probe (owner just closed): try this port again.
    }
  }
  throw new Error(
    `Could not bind the local Anamnesis MCP gateway on ports ${APP_PORT_MIN}-${APP_PORT_MIN + APP_PORT_COUNT - 1}.`
  );
}

/** Serve the shared port unless another Anamnesis window already does. */
async function claimSharedSlot(tok: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const server = await tryListen(SHARED_PORT, tok);
    if (server) {
      sharedSlot.server = server;
      sharedUnavailable = false;
      return;
    }
    const probe = await probePort(SHARED_PORT, tok);
    if (probe.kind !== "free") {
      sharedUnavailable = probe.kind === "foreign";
      return;
    }
  }
}

// ------------------------------------------------------------------ takeover

let pollTimer: NodeJS.Timeout | undefined;
let watcher: fs.FSWatcher | undefined;
let debounce: NodeJS.Timeout | undefined;
let ticking = false;

/**
 * While another window owns a port, take it over as soon as that window lets go:
 * owners touch the state file on release (seen through fs.watch), and a slow poll
 * catches owners that crashed.
 */
function startTakeoverWatch(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => void takeoverTick(), TAKEOVER_POLL_MS);
  pollTimer.unref?.();
  try {
    watcher = fs.watch(STATE_DIR, (_event, file) => {
      if (file && !String(file).startsWith(STATE_FILE_NAME)) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => void takeoverTick(), 150);
      debounce.unref?.();
    });
    watcher.unref?.();
  } catch {
    // polling only
  }
}

function stopTakeoverWatch(): void {
  if (pollTimer) clearInterval(pollTimer);
  if (debounce) clearTimeout(debounce);
  watcher?.close();
  pollTimer = undefined;
  debounce = undefined;
  watcher = undefined;
}

async function takeoverTick(): Promise<void> {
  if (ticking || !token) return;
  ticking = true;
  try {
    if (appSlot.port !== undefined && !appSlot.server) {
      const probe = await probeOnce(appSlot.port, token, PROBE_TIMEOUT_MS);
      if (probe.kind === "free") {
        const server = await tryListen(appSlot.port, token);
        if (server) {
          appSlot.server = server;
          rememberAppPort(appSlot.port);
        }
      }
    }
    if (!sharedSlot.server) {
      const probe = await probeOnce(SHARED_PORT, token, PROBE_TIMEOUT_MS);
      if (probe.kind === "free") {
        const server = await tryListen(SHARED_PORT, token);
        if (server) {
          sharedSlot.server = server;
          sharedUnavailable = false;
        }
      } else if (probe.kind !== "busy") {
        sharedUnavailable = probe.kind === "foreign";
      }
    }
    if (appSlot.server && sharedSlot.server) {
      stopTakeoverWatch();
    }
  } finally {
    ticking = false;
  }
}

// ------------------------------------------------------------- start / stop

export function startCredentialsMcpServer(): Promise<CredentialsMcpInfo> {
  const ready = currentInfo();
  if (ready) {
    return Promise.resolve(ready);
  }
  // Concurrent callers (activate + auto-sync) share one start, so only one
  // listener per slot is bound.
  if (!starting) {
    starting = doStart().finally(() => {
      starting = undefined;
    });
  }
  return starting;
}

async function doStart(): Promise<CredentialsMcpInfo> {
  const tok = loadOrCreateToken();
  await claimAppSlot(tok);
  await claimSharedSlot(tok);
  token = tok;
  if (!appSlot.server || !sharedSlot.server) {
    startTakeoverWatch();
  }
  return currentInfo()!;
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function stopCredentialsMcpServer(): Promise<void> {
  await resetCloudClient();
  stopTakeoverWatch();
  const owned = [appSlot.server, sharedSlot.server].filter((s): s is http.Server => !!s);
  appSlot.server = undefined;
  appSlot.port = undefined;
  sharedSlot.server = undefined;
  sharedUnavailable = false;
  token = undefined;
  await Promise.all(owned.map(closeServer));
  if (owned.length) {
    // Wake the windows waiting for these ports.
    updateSharedState((s) => {
      s.releasedAt = Date.now();
    });
  }
}

// -------------------------------------------------------------------- health

export type SlotRole = "owner" | "follower" | "unavailable" | "down";

export interface GatewayHealth {
  identity: GatewayIdentity;
  /** This IDE app's gateway (its own agents). */
  app: { port?: number; role: SlotRole; peer?: GatewayPeer };
  /** The shared gateway, for a Claude Code outside the IDEs. */
  shared: { port: number; role: SlotRole; peer?: GatewayPeer };
}

function roleOf(probe: Probe, owned: boolean, expectApp?: string): { role: SlotRole; peer?: GatewayPeer } {
  switch (probe.kind) {
    case "ours":
      if (expectApp && probe.peer.app !== expectApp) return { role: "down", peer: probe.peer };
      return { role: owned ? "owner" : "follower", peer: probe.peer };
    case "busy":
      return { role: owned ? "owner" : "follower" };
    case "foreign":
      return { role: "unavailable" };
    default:
      return { role: "down" };
  }
}

/** Probe both endpoints over HTTP, the way agents reach them. */
export async function checkGatewayHealth(): Promise<GatewayHealth> {
  const tok = token;
  const appPort = appSlot.port;
  if (!tok || appPort === undefined) {
    return { identity, app: { role: "down" }, shared: { port: SHARED_PORT, role: "down" } };
  }
  const [a, s] = await Promise.all([
    probeOnce(appPort, tok, HEALTH_TIMEOUT_MS),
    probeOnce(SHARED_PORT, tok, HEALTH_TIMEOUT_MS),
  ]);
  if (a.kind === "free" || s.kind === "free") {
    void takeoverTick(); // an owner vanished: take over now rather than at the next poll
  }
  return {
    identity,
    app: { port: appPort, ...roleOf(a, !!appSlot.server, identity.app) },
    shared: { port: SHARED_PORT, ...roleOf(s, !!sharedSlot.server) },
  };
}
