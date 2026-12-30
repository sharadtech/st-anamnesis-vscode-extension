/** In-memory stand-in for the Anamnesis Cloud REST API + MCP endpoint. */
import * as http from "http";
import { randomUUID } from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export const CLIENT_ID = "cid";
export const SECRET_KEY = "sk";
export const USER = { userId: "u1", companyId: "c1", keyId: "k1", keyName: "Test key", role: "admin" };

export class FakeCloud {
  graphs = new Map<string, unknown>();
  repos = new Set<string>();
  prompts = new Map<string, any[]>();
  aiContexts: any[] = [];
  /** Saved AI Context versions (all kept; the real server prunes to 10). */
  aiContextVersions: any[] = [];
  /** false = behave like a server from before AI Context versioning (no /versions, POST upserts). */
  aiContextVersioning = true;
  /** Bodies of AI Context saves, for assertions. */
  aiContextBodies: any[] = [];
  credentials: any[] = [];
  diagrams: any[] = [];
  /** All kept (the real server keeps 30, and makes one of saves by hand that follow each other). */
  diagramVersions: any[] = [];
  /** false = behave like a server from before diagrams. */
  diagramSupport = true;
  diagramSettings = new Map<string, { key: string; value: string; revision: number }>();
  /** Request paths (method + path) that should answer HTTP 500 once. */
  failOnce = new Set<string>();
  /** Bodies of created prompts, for assertions. */
  promptBodies: any[] = [];
  mcpCalls: string[] = [];
  /** Arguments the cloud's get_project_context received (the gateway must not forward sections / outline). */
  contextToolArgs: Record<string, unknown>[] = [];
  /** Text returned by the cloud's get_project_context. */
  contextToolText = "# P\n\n## Overview\nSmall project.\n\n## Release and publish (Jenkins)\nRun Release, then Publish.\n\n### History\n- 1.0\n";
  private server?: http.Server;
  port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(port = 0): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(port, "127.0.0.1", () => r()));
    this.port = (this.server.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(() => r()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url || "/", "http://x");
    const p = url.pathname.replace(/^\/anamnesis-vscode-ext/, "");
    const key = `${req.method} ${p}`;
    const send = (status: number, data: unknown, errorData?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(status < 400 ? { data } : { message: String(data), ...(errorData ? { data: errorData } : {}) }));
    };

    if (p === "/mcp") {
      return this.mcp(req, res, body);
    }
    if (p === "/authenticate") {
      return body?.clientId === CLIENT_ID && body?.secretKey === SECRET_KEY
        ? send(200, USER)
        : send(401, "Invalid credentials");
    }
    if (req.headers["x-client-id"] !== CLIENT_ID || req.headers["x-secret-key"] !== SECRET_KEY) {
      return send(401, "Unauthorized");
    }
    if (this.failOnce.has(key)) {
      this.failOnce.delete(key);
      return send(500, "Injected failure");
    }
    const parts = p.split("/").filter(Boolean).map(decodeURIComponent);
    const now = new Date().toISOString();

    // projects / graphs
    if (key === "GET /projects") {
      const projects = [...this.graphs.entries()].map(([name, g]: [string, any]) => ({
        project_name: name, graph_tag: name, nodes: g.nodes.length, edges: g.edges.length,
      }));
      return send(200, { projects, count: projects.length });
    }
    if (key === "POST /repos") {
      this.repos.add(body.projectName);
      return send(200, { ok: true });
    }
    if (parts[0] === "graphs" && parts.length === 2) {
      if (req.method === "PUT") {
        this.graphs.set(parts[1], body);
        return send(200, { ok: true });
      }
      if (req.method === "GET") {
        const g: any = this.graphs.get(parts[1]);
        return g ? send(200, { tag: parts[1], nodes: g.nodes, edges: g.edges }) : send(404, "Not found");
      }
      if (req.method === "DELETE") {
        return this.graphs.delete(parts[1]) ? send(200, { ok: true, tag: parts[1], deleted: ["graph"] }) : send(404, "Not found");
      }
    }
    // prompts
    if (parts[0] === "projects" && parts[2] === "prompts") {
      const rows = this.prompts.get(parts[1]) ?? [];
      if (req.method === "GET") return send(200, rows);
      if (req.method === "POST") {
        this.promptBodies.push({ project: parts[1], ...body });
        const row = { _id: randomUUID(), ...body, aiCreatedPrompt: "", precision: 0, status: body.skipAiGeneration ? "ready" : "processing", updatedAt: now };
        rows.push(row);
        this.prompts.set(parts[1], rows);
        return send(200, row);
      }
    }
    // AI Context (same rules as st-ck-server, without merge: the tests only send replace / edit)
    if (parts[0] === "ai-context") {
      const v = this.aiContextVersioning;
      const addVersion = (row: any, b: any, mode: string) => {
        row.version = (row.version ?? 0) + 1;
        this.aiContextVersions.push({
          contextId: row._id, version: row.version, projectName: row.projectName, context: row.context,
          size: row.context.length, tokens: Math.ceil(row.context.length / 4), source: b.source ?? "api", mode,
          changeSummary: b.changeSummary ?? "", createdBy: USER.userId, createdAt: now,
        });
      };
      if (req.method === "GET" && parts.length === 1) {
        const summary = v && url.searchParams.get("summary") === "1";
        return send(200, this.aiContexts.map(({ context, ...r }) => (summary ? r : { ...r, context })));
      }
      if (req.method === "POST" && parts.length === 1) {
        this.aiContextBodies.push(body);
        let row = this.aiContexts.find((r) => r.projectName.toLowerCase() === String(body.projectName).toLowerCase());
        if (row) {
          row.context = body.context;
          row.updatedAt = now;
        } else {
          row = { _id: randomUUID(), projectName: body.projectName, context: body.context, updatedAt: now };
          this.aiContexts.push(row);
        }
        if (v) addVersion(row, body, body.mode ?? "replace");
        return send(200, { ...row, saveStatus: "saved" });
      }
      const row = this.aiContexts.find((r) => r._id === parts[1]);
      if (parts.length === 2 && req.method === "GET") return row ? send(200, row) : send(404, "AI context not found");
      if (parts.length === 2 && req.method === "PUT") {
        if (!row) return send(404, "AI context not found");
        this.aiContextBodies.push(body);
        if (v && body.baseVersion !== undefined && Math.max(1, body.baseVersion) < row.version && !body.force) {
          return send(409, "changed meanwhile", { latestVersion: row.version, baseVersion: body.baseVersion });
        }
        Object.assign(row, { projectName: body.projectName, context: body.context, updatedAt: now });
        if (v) addVersion(row, body, "edit");
        return send(200, { ...row, saveStatus: "saved" });
      }
      if (!v) return send(404, `Cannot ${req.method} ${p}`);
      if (!row) return send(404, "AI context not found");
      const versions = this.aiContextVersions.filter((x) => x.contextId === row._id).sort((a, b) => b.version - a.version);
      if (parts[2] === "versions" && parts.length === 3 && req.method === "GET") {
        return send(200, {
          id: row._id, projectName: row.projectName, latestVersion: row.version, versionsKept: 10,
          versions: versions.map(({ context, contextId, ...m }) => m),
        });
      }
      if (parts[2] === "versions" && parts.length >= 4) {
        let n = Number(parts[3]);
        if (n <= 0) n = row.version + n;
        const hit = versions.find((x) => x.version === n);
        if (!hit) return send(404, `Version ${parts[3]} is not available`);
        if (parts[4] === "restore" && req.method === "POST") {
          row.context = hit.context;
          addVersion(row, { source: "ide", changeSummary: `Restored from v${n}` }, "restore");
          return send(200, { ...row, saveStatus: "saved", restoredFrom: n });
        }
        if (req.method === "GET") return send(200, hit);
      }
    }
    // diagrams (same rules as st-ck-server)
    if (parts[0] === "diagrams" && this.diagramSupport) {
      const counts = (document: string) => {
        const { pages } = JSON.parse(document).document;
        const sum = (key: string) => pages.reduce((n: number, page: any) => n + Object.keys(page[key]).length, 0);
        return { pages: pages.length, shapes: sum("nodes"), lines: sum("connectors"), size: document.length };
      };
      const without = ({ document, ...row }: any) => row;
      const taken = (b: any, except?: string) =>
        this.diagrams.find((d) => d._id !== except && d.projectName.toLowerCase() === b.projectName.toLowerCase() && d.name.toLowerCase() === b.name.toLowerCase());
      const nameConflict = (d: any) => send(409, "name taken", { reason: "name", id: d._id, projectName: d.projectName, name: d.name, latestRevision: d.revision });
      const store = (row: any, b: any, source: string) => {
        Object.assign(row, { document: b.document, ...counts(b.document), revision: (row.revision ?? 0) + 1, updatedSource: source });
        this.diagramVersions.unshift({ diagramId: row._id, ...row, source, changeSummary: b.changeSummary ?? "", createdAt: now });
      };
      if (parts.length === 1) {
        if (req.method === "GET") return send(200, this.diagrams.map(without));
        const other = taken(body);
        if (other) return nameConflict(other);
        const row: any = { _id: randomUUID(), projectName: body.projectName, name: body.name, appVersion: body.appVersion, createdAt: now, updatedAt: now };
        store(row, body, body.source ?? "ide");
        this.diagrams.push(row);
        return send(200, { ...without(row), saveStatus: "created" });
      }
      const row = this.diagrams.find((d) => d._id === parts[1]);
      if (!row) return send(404, "Diagram not found");
      if (parts.length === 2 && req.method === "GET") {
        return send(200, url.searchParams.get("ifRevision") === String(row.revision) ? { ...without(row), unchanged: true } : row);
      }
      if (parts.length === 2 && req.method === "DELETE") {
        this.diagrams = this.diagrams.filter((d) => d !== row);
        return send(200, { deleted: true });
      }
      if (parts.length === 2) {
        const names = { projectName: body.projectName ?? row.projectName, name: body.name ?? row.name };
        const other = taken(names, row._id);
        if (other) return nameConflict(other);
        if (body.document !== undefined && body.baseRevision !== row.revision) {
          return send(409, "changed meanwhile", { reason: "revision", id: row._id, latestRevision: row.revision, updatedSource: row.updatedSource });
        }
        Object.assign(row, names, { updatedAt: now });
        const isChanged = body.document !== undefined && body.document !== row.document;
        if (isChanged) store(row, body, body.source ?? "ide");
        return send(200, { ...without(row), saveStatus: isChanged ? "saved" : "unchanged" });
      }
      const versions = this.diagramVersions.filter((v) => v.diagramId === row._id);
      if (parts.length === 3) return send(200, { latestRevision: row.revision, versionsKept: 30, versions: versions.map(without) });
      const version = versions.find((v) => v.revision === Number(parts[3]));
      if (!version) return send(404, "Revision not available");
      if (parts.length === 4) return send(200, version);
      store(row, { document: version.document, changeSummary: `Restored from revision ${parts[3]}` }, "restore");
      return send(200, { ...without(row), saveStatus: "saved" });
    }
    // settings of the diagram application
    if (parts[0] === "diagram-settings" && this.diagramSupport) {
      if (parts.length === 1) return send(200, [...this.diagramSettings.values()]);
      const key = decodeURIComponent(parts[1]);
      const now = this.diagramSettings.get(key);
      if (body.baseRevision !== (now?.revision ?? 0)) return send(409, "changed meanwhile", { reason: "setting", key, value: now?.value, revision: now?.revision });
      const next = { key, value: body.value, revision: (now?.revision ?? 0) + 1 };
      this.diagramSettings.set(key, next);
      return send(200, next);
    }
    // credentials
    if (parts[0] === "credentials") {
      if (req.method === "GET" && parts.length === 1) return send(200, this.credentials.map(({ cipher, ...r }) => r));
      if (req.method === "GET") {
        const row = this.credentials.find((r) => r._id === parts[1]);
        return row ? send(200, row) : send(404, "Not found");
      }
      if (req.method === "POST") {
        const row = { _id: randomUUID(), ...body, locked: false, updatedAt: now };
        this.credentials.push(row);
        return send(200, row);
      }
      if (req.method === "PUT") {
        const row = this.credentials.find((r) => r._id === parts[1]);
        if (!row) return send(404, "Not found");
        Object.assign(row, body, { updatedAt: now });
        return send(200, row);
      }
      if (req.method === "PATCH" && parts[2] === "lock") {
        const row = this.credentials.find((r) => r._id === parts[1]);
        if (!row) return send(404, "Not found");
        row.locked = body.locked;
        return send(200, row);
      }
    }
    send(404, `No route ${key}`);
  }

  private async mcp(req: http.IncomingMessage, res: http.ServerResponse, body: unknown): Promise<void> {
    if (req.headers["x-client-id"] !== CLIENT_ID || req.headers["x-secret-key"] !== SECRET_KEY) {
      res.writeHead(401).end("Unauthorized");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const server = new McpServer({ name: "fake-cloud", version: "1.0.0" });
    server.registerTool("list_projects", { description: "cloud projects" }, async () => {
      this.mcpCalls.push("list_projects");
      return { content: [{ type: "text", text: JSON.stringify({ mode: "cloud", projects: [...this.graphs.keys()] }) }] };
    });
    // Like the production server before section options: only key and version are known.
    server.registerTool(
      "get_project_context",
      { description: "Fetch the AI Context for a project key.", inputSchema: { key: z.string(), version: z.number().optional() } },
      async (args: Record<string, unknown>, extra: unknown) => {
        void extra;
        this.contextToolArgs.push(args);
        return {
          content: [{ type: "text", text: JSON.stringify({ key: args.key, version: 3, latestVersion: 3, isLatest: true, tokens: 40, context: this.contextToolText }) }],
        };
      }
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
