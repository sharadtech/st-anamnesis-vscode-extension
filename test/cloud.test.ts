import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as api from "../src/api";
import * as local from "../src/localStore";
import { getModeState, probe } from "../src/mode";
import {
  contextForCipher,
  decryptCredentialSet,
  encryptCredentialSet,
  getCloudEncryptionContext,
  getEncryptionContext,
  getLocalEncryptionContext,
  isLocalCipher,
} from "../src/credentialsCrypto";
import { ConflictChoice, ConflictKind, syncLocalToCloud } from "../src/sync";
import { startCredentialsMcpServer, stopCredentialsMcpServer } from "../src/credentialsMcpServer";
import { CLIENT_ID, FakeCloud, SECRET_KEY } from "./fakeCloud";
import { FIXTURE } from "./fixture";

const cfg = (globalThis as any).__anamnesisConfig as Record<string, string>;
const cloud = new FakeCloud();
let port = 0;

const ui = (answers: Partial<Record<string, ConflictChoice>> = {}) => {
  const asked: string[] = [];
  return {
    asked,
    progress: () => undefined,
    askConflict: async (kind: ConflictKind, name: string) => {
      asked.push(`${kind}:${name}`);
      return answers[`${kind}:${name}`] ?? "skip";
    },
  };
};

const goOffline = async () => {
  await cloud.stop();
  await probe();
  assert.equal(getModeState().mode, "local");
  assert.equal(getModeState().reason, "unreachable");
};

const goOnline = async () => {
  await cloud.start(port);
  await probe();
  assert.equal(getModeState().mode, "cloud", getModeState().detail);
};

before(async () => {
  await cloud.start();
  port = cloud.port;
  Object.assign(cfg, { serverUrl: cloud.url, clientId: CLIENT_ID, secretKey: SECRET_KEY });
});

after(async () => {
  await stopCredentialsMcpServer();
  await cloud.stop();
});

test("probe: good credentials -> cloud; wrong ones -> local (auth-failed)", async () => {
  cfg.secretKey = "wrong";
  await probe();
  assert.equal(getModeState().mode, "local");
  assert.equal(getModeState().reason, "auth-failed");
  cfg.secretKey = SECRET_KEY;
  await probe();
  assert.equal(getModeState().mode, "cloud");
  assert.equal(getModeState().user?.userId, "u1");
});

test("cloud mode: writes go to the cloud", async () => {
  assert.equal(await api.saveGraph("demo", FIXTURE), "cloud");
  assert.ok(cloud.graphs.has("demo"));
  const p = await api.createPrompt("demo", { title: "cloud prompt", prompt: "x" });
  assert.ok(!api.isLocalId(p._id));
  assert.equal(local.isEmpty(), true);
});

test("network failure mid-session: write lands locally and mode flips", async () => {
  await cloud.stop();
  const row = await api.saveAiContext({ projectName: "Offline", context: "typed while offline" });
  assert.ok(api.isLocalId(row._id));
  assert.equal(getModeState().mode, "local");
  assert.equal(getModeState().reason, "unreachable");
  await cloud.start(port);
});

test("decrypt picks the key from the blob, not the mode", async () => {
  await goOnline();
  const cloudCipher = encryptCredentialSet([{ key: "K", type: "text", value: "cloud" }], await getCloudEncryptionContext());
  const localCipher = encryptCredentialSet([{ key: "K", type: "text", value: "local" }], getLocalEncryptionContext());
  // A cloud set fetched just before the switch to local mode still opens.
  await goOffline();
  assert.equal(decryptCredentialSet(cloudCipher, await contextForCipher(cloudCipher))[0].value, "cloud");
  assert.equal(decryptCredentialSet(localCipher, await contextForCipher(localCipher))[0].value, "local");
  await cloud.start(port);
});

test("offline: build up local data, including name clashes with the cloud", async () => {
  await goOnline();
  cloud.aiContexts.push({ _id: "ctx-1", projectName: "Demo", context: "cloud version" });
  const cloudCipher = encryptCredentialSet([{ key: "OLD", type: "text", value: "cloud" }], await getCloudEncryptionContext());
  cloud.credentials.push({ _id: "cred-1", name: "Prod", keyCount: 1, cipher: cloudCipher, locked: false });
  await goOffline();

  assert.equal(await api.saveGraph("demo", FIXTURE), "local"); // clashes with cloud "demo"
  assert.equal(await api.saveGraph("fresh", FIXTURE), "local");
  await api.saveAiContext({ projectName: "Demo", context: "local version" }); // clashes
  await api.createPrompt("demo", { title: "p1", prompt: "improve me", skipAiGeneration: false });
  await api.createPrompt("fresh", { title: "p2", prompt: "as is", skipAiGeneration: true });
  const ctx = await getEncryptionContext();
  assert.equal(ctx.keyId, "anamnesis-local");
  const prod = encryptCredentialSet([{ key: "DB", type: "password", value: "local-prod" }], ctx);
  await api.createCredentialSet({ name: "Prod", keyCount: 1, cipher: prod }); // clashes
  const fresh = await api.createCredentialSet({
    name: "New",
    keyCount: 1,
    cipher: encryptCredentialSet([{ key: "TOKEN", type: "password", value: "t0k" }], ctx),
  });
  await api.setCredentialSetLocked(fresh._id, true);
  assert.deepEqual(local.counts(), { graphs: 2, prompts: 2, aiContexts: 2, credentials: 2, diagrams: 0 });
  // Local credential blobs never hold plaintext.
  assert.ok(!fs.readFileSync(path.join(local.localRoot(), "credentials.json"), "utf-8").includes("local-prod"));
});

test("sync: aborts cleanly when the cloud is unreachable", async () => {
  // Mode says cloud but the server is gone: nothing is deleted locally.
  await goOnline();
  await cloud.stop();
  const res = await syncLocalToCloud(ui());
  assert.equal(res?.aborted, true);
  assert.equal(local.counts().graphs, 2);
  await cloud.start(port);
});

test("sync: uploads, asks per conflict, deletes only what the server confirmed", async () => {
  await goOnline();
  cloud.failOnce.add("POST /projects/fresh/prompts"); // one upload fails
  const u = ui({ "graph:demo": "rename", "aiContext:Demo": "overwrite", "credentials:Prod": "skip" });
  const res = await syncLocalToCloud(u);
  assert.ok(res);
  assert.deepEqual(u.asked.sort(), ["aiContext:Demo", "credentials:Prod", "graph:demo"]);
  assert.equal(res.failed, 1);
  assert.equal(res.skipped, 1);
  assert.equal(res.aborted, false);

  // graphs: "demo" uploaded as "demo (local)", "fresh" as-is
  assert.ok(cloud.graphs.has("demo (local)") && cloud.graphs.has("fresh") && cloud.repos.has("demo (local)"));
  // prompts follow the renamed project and keep the AI choice
  assert.deepEqual(
    cloud.promptBodies.filter((b) => b.title === "p1").map((b) => [b.project, b.skipAiGeneration]),
    [["demo (local)", false]]
  );
  // AI Context: cloud record overwritten; the offline-typed record uploaded
  assert.equal(cloud.aiContexts.find((r) => r._id === "ctx-1").context, "local version");
  assert.ok(cloud.aiContexts.some((r) => r.projectName === "Offline"));
  // credentials: "New" re-encrypted for the cloud, lock preserved; "Prod" skipped
  const uploaded = cloud.credentials.find((r) => r.name === "New");
  assert.ok(uploaded && !isLocalCipher(uploaded.cipher) && uploaded.locked === true);
  assert.equal(decryptCredentialSet(uploaded.cipher, await getCloudEncryptionContext())[0].value, "t0k");
  assert.equal(cloud.credentials.find((r) => r._id === "cred-1").keyCount, 1);

  // local store keeps only the skipped + failed items
  assert.deepEqual(local.counts(), { graphs: 0, prompts: 1, aiContexts: 0, credentials: 1, diagrams: 0 });
  assert.equal(local.listPrompts("fresh")[0].title, "p2");
  assert.ok(fs.existsSync(path.join(os.homedir(), ".anamnesis", "local.key")), "key kept while a local set remains");
});

test("sync: second run resolves the rest; local store and key are removed", async () => {
  const res = await syncLocalToCloud(ui({ "credentials:Prod": "overwrite" }));
  assert.equal(res?.failed, 0);
  assert.equal(local.isEmpty(), true);
  const prod = cloud.credentials.find((r) => r._id === "cred-1");
  assert.equal(decryptCredentialSet(prod.cipher, await getCloudEncryptionContext())[0].value, "local-prod");
  assert.ok(!fs.existsSync(path.join(os.homedir(), ".anamnesis", "local.key")));
  assert.ok(cloud.promptBodies.some((b) => b.title === "p2" && b.skipAiGeneration === true));
});

test("cloud mode lists also show unsynced local items", async () => {
  await goOffline();
  await api.saveAiContext({ projectName: "Pending", context: "x" });
  await goOnline();
  const rows = await api.fetchAiContexts();
  assert.ok(rows.some((r) => r.projectName === "Pending" && api.isLocalId(r._id)));
  assert.ok(rows.some((r) => r._id === "ctx-1"));
  await syncLocalToCloud(ui());
  assert.equal(local.isEmpty(), true);
});

async function mcpClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  );
  return client;
}

const text = (r: any) => JSON.parse(r.content[0].text);

test("gateway: relays to the cloud online, answers locally offline, same session", async () => {
  await goOnline();
  const info = await startCredentialsMcpServer();
  const client = await mcpClient(info.graphUrl, info.token);

  // Online: relayed to the cloud MCP server.
  const online = text(await client.callTool({ name: "list_projects", arguments: {} }));
  assert.equal(online.mode, "cloud");
  assert.ok(cloud.mcpCalls.includes("list_projects"));

  // Offline: same client, no reconnect, answered from the local store.
  await goOffline();
  local.saveGraph("offline-graph", FIXTURE);
  const offline = text(await client.callTool({ name: "list_projects", arguments: {} }));
  assert.equal(offline.mode, "local");
  assert.deepEqual(offline.projects.map((p: any) => p.project), ["offline-graph"]);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes("impact_of_change") && tools.includes("context-save"));
  const saved = text(await client.callTool({ name: "context-save", arguments: { project: "via-mcp", context: "# brief" } }));
  assert.equal(saved.mode, "local");
  assert.equal(local.findAiContextByProject("via-mcp")?.context, "# brief");

  // Back online: relayed again.
  await goOnline();
  assert.equal(text(await client.callTool({ name: "list_projects", arguments: {} })).mode, "cloud");
  await client.close();
});

test("gateway: credentials endpoint decrypts local sets offline; bad token rejected", async () => {
  await goOffline();
  const ctx = getLocalEncryptionContext();
  await api.createCredentialSet({
    name: "Offline DB",
    keyCount: 1,
    cipher: encryptCredentialSet([{ key: "URL", type: "text", value: "postgres://x" }], ctx),
  });
  const info = await startCredentialsMcpServer();
  const client = await mcpClient(info.url, info.token);
  const list = text(await client.callTool({ name: "list_credential_sets", arguments: {} }));
  assert.ok(list.sets.some((s: any) => s.name === "Offline DB"));
  const raw = await client.callTool({ name: "get_credentials", arguments: { name: "offline db" } });
  // The value never comes back to the agent: it is in a private env file.
  assert.ok(!JSON.stringify(raw).includes("postgres://x"));
  const got = text(raw);
  assert.equal(got.entries, undefined);
  assert.deepEqual(got.variables, [{ key: "URL", variable: "OFFLINE_DB_URL", type: "text" }]);
  assert.equal(fs.statSync(got.file).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(got.file, "utf-8"), /^OFFLINE_DB_URL='postgres:\/\/x'$/m);
  await client.close();

  const res = await fetch(info.graphUrl, { method: "POST", headers: { Authorization: "Bearer nope" }, body: "{}" });
  assert.equal(res.status, 401);
});

test("gateway: get_project_context sections / outline work on top of the cloud answer", async () => {
  await goOnline();
  const info = await startCredentialsMcpServer();
  const client = await mcpClient(info.graphUrl, info.token);
  const tool = (await client.listTools()).tools.find((t) => t.name === "get_project_context")!;
  const props = (tool.inputSchema as any).properties;
  assert.ok(props.sections && props.outline, "the gateway adds sections and outline to the cloud tool");
  assert.match(tool.description ?? "", /outline: true/);

  cloud.contextToolArgs = [];
  const part = text(await client.callTool({ name: "get_project_context", arguments: { key: "P", sections: ["release and PUBLISH"] } }));
  assert.equal(part.partial, true);
  assert.equal(part.context, "# P\n## Release and publish (Jenkins)\nRun Release, then Publish.\n\n### History\n- 1.0");
  assert.deepEqual(part.sections.matched, ["P > Release and publish (Jenkins)"]);
  assert.ok(part.tokens < part.fullTokens);
  assert.deepEqual(cloud.contextToolArgs, [{ key: "P" }], "sections is not forwarded to the cloud");

  const outline = text(await client.callTool({ name: "get_project_context", arguments: { key: "P", outline: true } }));
  assert.equal(outline.context, undefined);
  assert.deepEqual(outline.outline.map((o: any) => o.path), ["P", "P > Overview", "P > Release and publish (Jenkins)", "P > Release and publish (Jenkins) > History"]);

  const plain = text(await client.callTool({ name: "get_project_context", arguments: { key: "P" } }));
  assert.equal(plain.context, cloud.contextToolText, "without the options the cloud answer is unchanged");
  assert.equal(plain.partial, undefined);
  await client.close();
});

test("local mode: get_project_context sections", async () => {
  await goOffline();
  await api.saveAiContext({ projectName: "LocalSections", context: "# L\n## Build\nnpm run build\n## Deploy\nscp it\n" });
  const info = await startCredentialsMcpServer();
  const client = await mcpClient(info.graphUrl, info.token);
  const r = text(await client.callTool({ name: "get_project_context", arguments: { key: "LocalSections", sections: "deploy" } }));
  assert.equal(r.mode, "local");
  assert.equal(r.context, "# L\n## Deploy\nscp it");
  const miss = text(await client.callTool({ name: "get_project_context", arguments: { key: "LocalSections", sections: ["nope"] } }));
  assert.deepEqual(miss.sections.missing, ["nope"]);
  assert.deepEqual(miss.availableSections, ["L", "L > Build", "L > Deploy"]);
  await client.close();
  await goOnline();
});

// ------------------------------------------------------------ AI Context versions (cloud)

test("ai context versions (cloud): list, read, restore, 409 on a stale edit, tokens filled in", async () => {
  await goOnline();
  cloud.aiContextVersioning = true;
  const saved = await api.saveAiContext({ projectName: "CloudVer", context: "first" });
  await api.saveAiContext({ projectName: "CloudVer", context: "second" });
  assert.equal(cloud.aiContextBodies.at(-1).source, "ide");
  const list = await api.fetchAiContextVersions(saved._id);
  assert.deepEqual(list.versions.map((v) => v.version), [2, 1]);
  assert.equal((await api.fetchAiContextVersion(saved._id, -1)).context, "first");
  await assert.rejects(
    () => api.updateAiContext(saved._id, { projectName: "CloudVer", context: "x", baseVersion: 1 }),
    (err: unknown) => api.aiContextConflictOf(err)?.latestVersion === 2
  );
  const restored = await api.restoreAiContextVersion(saved._id, 1);
  assert.equal(restored.context, "first");
  assert.equal(api.aiContextVersioningSupported(saved._id), true);
  // The list asks for summaries (no text); rows without a token count get one.
  const rows = await api.fetchAiContexts();
  const row = rows.find((r) => r.projectName === "CloudVer")!;
  assert.equal(row.context, undefined);
  assert.equal(typeof row.tokens, "number");
});

test("ai context versions (cloud): an older server without versions is detected", async () => {
  await goOnline();
  cloud.aiContextVersioning = false;
  api.resetAiContextVersioningSupport();
  const saved = await api.saveAiContext({ projectName: "OldServer", context: "hello world" });
  await assert.rejects(() => api.fetchAiContextVersions(saved._id), /does not keep AI Context versions/);
  assert.equal(api.aiContextVersioningSupported(saved._id), false);
  const row = (await api.fetchAiContexts()).find((r) => r.projectName === "OldServer")!;
  assert.ok((row.tokens ?? 0) > 0, "tokens estimated locally from the full text");
  cloud.aiContextVersioning = true;
  api.resetAiContextVersioningSupport();
});

test("sync: local AI Context history is uploaded as cloud versions, oldest first", async () => {
  await goOffline();
  await api.saveAiContext({ projectName: "History", context: "h1" });
  await api.saveAiContext({ projectName: "History", context: "h2", changeSummary: "second" });
  await goOnline();
  cloud.aiContextVersioning = true;
  const res = await syncLocalToCloud(ui());
  assert.ok(res && !res.aborted);
  const row = cloud.aiContexts.find((r) => r.projectName === "History");
  assert.equal(row.context, "h2");
  const versions = cloud.aiContextVersions.filter((v) => v.contextId === row._id).sort((a, b) => a.version - b.version);
  assert.deepEqual(versions.map((v) => [v.context, v.source]), [["h1", "sync"], ["h2", "sync"]]);
  assert.equal(versions[1].changeSummary, "second");
  assert.equal(local.findAiContextByProject("History"), undefined);
});
