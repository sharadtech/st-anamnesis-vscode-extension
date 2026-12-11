import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as local from "../src/localStore";
import { LOCAL_GRAPH_TOOLS } from "../src/graphQuery";
import {
  decryptCredentialSet,
  encryptCredentialSet,
  getEncryptionContext,
  getLocalEncryptionContext,
  isLocalCipher,
} from "../src/credentialsCrypto";
import { getModeState, probe } from "../src/mode";
import * as api from "../src/api";
import { FIXTURE } from "./fixture";

const tool = (name: string, args: Record<string, unknown> = {}) => {
  const t = LOCAL_GRAPH_TOOLS.find((x) => x.name === name);
  assert.ok(t, `tool ${name} exists`);
  return t!.run(args) as any;
};

test("HOME is a throwaway directory", () => {
  assert.ok(os.homedir().includes("anamnesis-home-"), os.homedir());
});

test("graphs: save, list, webview shape, stats, delete", () => {
  local.saveGraph("demo", FIXTURE);
  assert.deepEqual(local.listGraphNames(), ["demo"]);
  const [p] = local.listProjects();
  assert.equal(p.project_name, "demo");
  assert.equal(p.nodes, 7);
  assert.equal(p.local, true);
  const g = local.getGraph("demo");
  const run = g.nodes.find((n) => n.id === "a.ts#Service.run")!;
  assert.equal(run.source_file, "a.ts");
  assert.equal(run.loc, "L5");
  assert.deepEqual(local.getStats("demo"), { tag: "demo", nodes: 7, edges: 6, communities: 2, built_at_commit: null });
  const mode = fs.statSync(path.join(local.localRoot(), "graphs", "demo.json")).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("prompts: create/update/delete, prompt-only project is listed", () => {
  const row = local.createPrompt("other", { title: "T", prompt: "P", skipAiGeneration: false });
  assert.ok(local.isLocalId(row._id));
  assert.equal(row.wantAi, true);
  assert.ok(local.listProjects().some((p) => p.project_name === "other"));
  local.updatePrompt("other", row._id, { title: "T2", prompt: "P2", skipAiGeneration: true });
  assert.equal(local.listPrompts("other")[0].title, "T2");
  assert.equal(local.listPrompts("other")[0].wantAi, false);
  assert.equal(local.deletePrompt("other", row._id), true);
  assert.equal(local.listPrompts("other").length, 0);
  assert.ok(!local.listProjects().some((p) => p.project_name === "other"));
});

test("AI Context: upsert by project name (case-insensitive)", () => {
  const a = local.saveAiContext({ projectName: "Demo", context: "v1" });
  const b = local.saveAiContext({ projectName: "demo", context: "v2" });
  assert.equal(a._id, b._id);
  assert.equal(local.listAiContexts().length, 1);
  assert.equal(local.getAiContext(a._id).context, "v2");
});

test("graph tools answer from the local graph", () => {
  assert.equal(tool("list_projects").projects[0].project, "demo");
  assert.equal(tool("graph_stats", { project: "demo" }).nodesByKind.class, 2);
  assert.equal(tool("search_symbols", { project: "demo", query: "serv" }).results[0].label, "Service");
  const node = tool("get_node", { project: "demo", symbol: "run" });
  assert.deepEqual(node.callers.map((n: any) => n.label), ["handle"]);
  assert.deepEqual(node.callees.map((n: any) => n.label), ["helper"]);
  assert.deepEqual(node.contained_in.map((n: any) => n.label), ["Service"]);
  assert.equal(tool("get_neighbors", { project: "demo", symbol: "helper", direction: "in" }).neighbors[0].label, "run");
  const path1 = tool("shortest_path", { project: "demo", from: "handle", to: "helper" });
  assert.equal(path1.found, true);
  assert.deepEqual(path1.path.map((n: any) => n.label), ["handle", "run", "helper"]);
  const impact = tool("impact_of_change", { project: "demo", symbol: "helper" });
  assert.deepEqual(impact.impacted.map((n: any) => n.label), ["run", "handle"]);
  assert.deepEqual(impact.impactedFiles, ["a.ts", "b.ts"]);
  // Changing the Service class also impacts callers of its methods.
  assert.ok(tool("impact_of_change", { project: "demo", symbol: "Service" }).impacted.some((n: any) => n.label === "handle"));
  assert.equal(tool("god_nodes", { project: "demo" }).nodes[0].label, "run");
  const q = tool("query_graph", { project: "demo", question: "How does the Controller handle requests?" });
  assert.ok(q.nodes.some((n: any) => n.label === "run"));
  assert.throws(() => tool("graph_stats", { project: "nope" }), /No local knowledge graph named "nope"/);
});

test("AI Context tools work locally", () => {
  tool("context-save", { project: "Brief", context: "# hello" });
  assert.equal(tool("get_project_context", { key: "brief" }).context, "# hello");
  tool("save_project_context", { key: "Brief", context: "# v2" });
  assert.equal(tool("get_project_context", { key: "Brief" }).context, "# v2");
  // Same output shape as the cloud tools.
  assert.ok(tool("list_project_contexts").records.some((c: any) => c.key === "Brief"));
  assert.match(tool("get_project_context", { key: "missing" }), /No AI Context is stored for key "missing"/);
});

test("credentials: local key encrypts and decrypts, key file is 0600", async () => {
  await probe(); // no credentials configured -> local mode
  assert.equal(getModeState().mode, "local");
  assert.equal(getModeState().reason, "no-credentials");
  const ctx = await getEncryptionContext();
  assert.equal(ctx.keyId, "anamnesis-local");
  const entries = [{ key: "DB_PASSWORD", type: "password" as const, value: "s3cret" }];
  const cipher = encryptCredentialSet(entries, ctx);
  assert.ok(isLocalCipher(cipher));
  assert.ok(!JSON.stringify(cipher).includes("s3cret"));
  // Decrypt picks the local key even if handed some other context.
  assert.deepEqual(decryptCredentialSet(cipher, { ...ctx, keyId: "x", secretKey: "wrong" }), entries);
  const keyFile = path.join(os.homedir(), ".anamnesis", "local.key");
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(getLocalEncryptionContext().secretKey, ctx.secretKey);
});

test("router: no credentials -> everything goes to the local store", async () => {
  const p = await api.createPrompt("demo", { title: "x", prompt: "y" });
  assert.ok(api.isLocalId(p._id));
  const ctx = await api.saveAiContext({ projectName: "routed", context: "c" });
  assert.ok(api.isLocalId(ctx._id));
  const cipher = encryptCredentialSet([{ key: "K", type: "text", value: "V" }], await getEncryptionContext());
  const set = await api.createCredentialSet({ name: "Prod", keyCount: 1, cipher });
  assert.ok(api.isLocalId(set._id));
  const detail = await api.fetchCredentialSet(set._id);
  assert.deepEqual(decryptCredentialSet(detail.cipher, await getEncryptionContext())[0].value, "V");
  assert.equal(await api.saveGraph("g2", FIXTURE), "local");
  assert.ok((await api.fetchProjects()).projects.some((x) => x.project_name === "g2"));
  assert.equal((await api.fetchGraph("g2")).nodes.length, 7);
  const del = await api.deleteGraph("g2");
  assert.deepEqual(del.deleted, ["local graph g2"]);
});

// ------------------------------------------------------------ AI Context versions (local)

test("ai context versions: create, merge, edit conflict, retention, restore, tokens", async () => {
  const created = local.saveAiContextVersioned({ projectName: "Versioned", context: "# V\n\n## A\n\nalpha\n\n## B\n\nbeta\n" });
  assert.equal(created.status, "created");
  if (created.status !== "created") return;
  const id = created.row._id;
  assert.equal(created.version, 1);
  assert.ok((created.row.tokens ?? 0) > 0);

  const merged = local.saveAiContextVersioned({ projectName: "versioned", context: "## B\n\nbeta 2\n", mode: "merge", removeSections: ["A"] });
  assert.equal(merged.status, "saved");
  if (merged.status !== "saved") return;
  assert.equal(merged.version, 2);
  assert.deepEqual(merged.mergeReport?.removed, ["V > A"]);
  assert.equal(merged.row.context, "# V\n\n## B\n\nbeta 2\n");

  const same = local.saveAiContextVersioned({ projectName: "Versioned", context: "## B\n\nbeta 2\n", mode: "merge" });
  assert.equal(same.status, "unchanged");

  // A manual edit based on v1 while v2 exists: conflict through the router as a 409 ApiError.
  await assert.rejects(
    () => api.updateAiContext(id, { projectName: "Versioned", context: "edited", baseVersion: 1 }),
    (err: unknown) => api.aiContextConflictOf(err)?.latestVersion === 2
  );
  const forced = await api.updateAiContext(id, { projectName: "Versioned", context: "edited", baseVersion: 1, force: true });
  assert.equal(forced.version, 3);
  assert.equal(forced.saveStatus, "saved");

  for (let i = 4; i <= 13; i++) local.saveAiContextVersioned({ projectName: "Versioned", context: `save ${i}` });
  const list = await api.fetchAiContextVersions(id);
  assert.equal(list.latestVersion, 13);
  assert.equal(list.versions.length, local.LOCAL_KEEP_VERSIONS);
  assert.equal(list.versions.at(-1)?.version, 4);
  assert.equal((list.versions[0] as any).context, undefined, "metadata only");

  assert.equal((await api.fetchAiContextVersion(id, -1)).context, "save 12");
  await assert.rejects(() => api.fetchAiContextVersion(id, 2), /not available/);

  const restored = await api.restoreAiContextVersion(id, 5);
  assert.equal(restored.version, 14);
  assert.equal(restored.context, "save 5");
  assert.equal(restored.restoredFrom, 5);
  const v14 = await api.fetchAiContextVersion(id, 14);
  assert.equal(v14.mode, "restore");
  assert.equal(v14.changeSummary, "Restored from v5");

  assert.ok(local.deleteAiContext(id));
  assert.ok(!fs.existsSync(path.join(local.localRoot(), "ai-context-versions", `${encodeURIComponent(id)}.json`)));
});

test("ai context versions: a record saved before versioning gets v1 on first use", () => {
  const file = path.join(local.localRoot(), "ai-context.json");
  const { rows } = JSON.parse(fs.readFileSync(file, "utf-8"));
  rows.push({ _id: "local-legacy", projectName: "Legacy", context: "old text", updatedAt: "2026-01-01T00:00:00.000Z" });
  fs.writeFileSync(file, JSON.stringify({ rows }));
  const row = local.findAiContextByProject("legacy")!;
  assert.equal(row.version, 0);
  assert.ok((row.tokens ?? 0) > 0, "tokens computed for old rows");
  const versions = local.listAiContextVersions("local-legacy");
  assert.deepEqual(versions.map((v) => [v.version, v.source, v.createdAt]), [[1, "legacy", "2026-01-01T00:00:00.000Z"]]);
  assert.equal(local.getAiContext("local-legacy").version, 1);
  // An editor that loaded version 0 is not stale against v1.
  const r = local.saveAiContextVersioned({ id: "local-legacy", projectName: "Legacy", context: "new text", mode: "edit", baseVersion: 0 });
  assert.equal(r.status, "saved");
  local.deleteAiContext("local-legacy");
});

test("local MCP AI Context tools: merge by default, versions, diff, stale replace refused", () => {
  const first = tool("context-save", { project: "mcp-proj", context: "# M\n\n## One\n\n1\n" });
  assert.equal(first.version, 1);
  const second = tool("save_project_context", { key: "mcp-proj", context: "## Two\n\n2\n", changeSummary: "add two" });
  assert.equal(second.saveMode, "merge");
  assert.equal(second.version, 2);
  assert.deepEqual(second.mergeReport.added, ["M > Two"]);

  const latest = tool("get_project_context", { key: "MCP-PROJ" });
  assert.equal(latest.version, 2);
  assert.equal(latest.isLatest, true);
  assert.match(latest.context, /## One[\s\S]*## Two/);
  const prev = tool("get_project_context", { key: "mcp-proj", version: -1 });
  assert.equal(prev.version, 1);
  assert.equal(prev.isLatest, false);

  const list = tool("list_project_context_versions", { key: "mcp-proj" });
  assert.deepEqual(list.versions.map((v: any) => [v.version, v.source, v.changeSummary]), [[2, "mcp", "add two"], [1, "mcp", ""]]);

  const both = tool("get_project_context_versions", { key: "mcp-proj", versions: [1, 2, 9], format: "both" });
  assert.equal(both.versions.length, 2);
  assert.deepEqual(both.missing, [9]);
  assert.match(both.diffs[0].patch, /\+## Two/);

  const refused = tool("context-save", { project: "mcp-proj", context: "# fresh", mode: "replace", baseVersion: 1 });
  assert.match(refused, /^Not saved: v2/);
  const replaced = tool("context-save", { project: "mcp-proj", context: "# fresh\n", mode: "replace", baseVersion: 2 });
  assert.equal(replaced.version, 3);
  assert.equal(tool("get_project_context", { key: "mcp-proj" }).context, "# fresh\n");

  const listed = tool("list_project_contexts").records.find((r: any) => r.key === "mcp-proj");
  assert.equal(listed.version, 3);
  assert.ok(listed.tokens > 0);
  assert.match(tool("get_project_context", { key: "nope" }), /No AI Context is stored/);
});

test("skill text: merge by default, removeSections, versions and Mermaid guidance", async () => {
  const { skillContent } = await import("../src/aiTools");
  const md = skillContent("https://example.test");
  assert.match(md, /^---\nname: anamnesis\n/);
  for (const needle of [
    'mode: "merge"',
    "removeSections",
    "get_project_context_versions(key, [a, b], \"diff\")",
    "list_project_context_versions",
    "```mermaid",
    "get_build_progress(key, version)",
    "Update after **every** item",
    "sequenceDiagram",
    'Use `mode: "replace"` **only** when the user explicitly asks',
  ]) {
    assert.ok(md.includes(needle), `skill mentions ${needle}`);
  }
  assert.ok(!md.includes("\\`"), "no stray escaped backticks");
});

test("local MCP build progress: read TODOs, update in place, no new version", () => {
  const plan = "---\ntodos:\n  - id: api\n    content: Build the API\n    status: pending\n---\n# P\n\n- [ ] Tests\n";
  tool("context-save", { project: "progress-proj", context: plan, mode: "replace" });
  const g = tool("get_build_progress", { key: "progress-proj" });
  assert.equal(g.total, 2);
  assert.equal(g.next.id, "api");
  const u = tool("update_build_progress", { key: "progress-proj", updates: [{ id: "api", status: "completed" }, { text: "tests", status: "in_progress" }] });
  assert.equal(u.changed.length, 2);
  assert.equal(u.next.id, "todo-1");
  const latest = tool("get_project_context", { key: "progress-proj" });
  assert.equal(latest.version, 1, "no new version");
  assert.match(latest.context, /status: completed/);
  assert.match(latest.context, /- \[~\] Tests/);
  assert.equal(tool("list_project_context_versions", { key: "progress-proj" }).versions.length, 1);
  assert.match(tool("get_build_progress", { key: "missing-proj" }), /No AI Context is stored/);
});
