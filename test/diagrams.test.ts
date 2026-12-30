/** Diagrams: storage, upload, the shared files between windows, and the MCP tools, with the real diagram application. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as vscode from "vscode";
import { claudeSettingsPath } from "../src/agentGuards";
import * as api from "../src/api";
import { registerAiTools, setGatewayPort, unregisterAiTools } from "../src/aiTools";
import { getCredentialsMcpInfo, setGatewayIdentity, startCredentialsMcpServer, stopCredentialsMcpServer } from "../src/credentialsMcpServer";
import * as store from "../src/diagram/diagramStore";
import { engine, setExtensionFolder } from "../src/diagram/engine";
import { getModeState, probe } from "../src/mode";
import { syncLocalToCloud } from "../src/sync";
import { CLIENT_ID, FakeCloud, SECRET_KEY } from "./fakeCloud";

const EXTENSION = process.env.ANAMNESIS_TEST_EXTENSION;
const skip = EXTENSION ? false : "vendor/diagram-app is missing";
const TEXT = 'arc 1\nweb: rectangle "Shop"\napi: rectangle "Order API"\nweb -> api "orders"\n';

const cfg = (globalThis as any).__anamnesisConfig as Record<string, string>;
const cloud = new FakeCloud();
let port = 0;

const goOffline = async () => {
  await cloud.stop();
  await probe();
  assert.equal(getModeState().reason, "unreachable");
};
const goOnline = async () => {
  await cloud.start(port);
  await probe();
  assert.equal(getModeState().mode, "cloud", getModeState().detail);
};

async function call(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const info = getCredentialsMcpInfo()!;
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(info.diagramUrl), { requestInit: { headers: { Authorization: `Bearer ${info.token}` } } }));
  try {
    const { isError, content }: any = await client.callTool({ name: tool, arguments: args });
    const texts = content.filter((part: any) => part.type === "text").map((part: any) => part.text);
    let first: any = {};
    try {
      first = JSON.parse(texts[0]);
    } catch {
      // the guide is plain text
    }
    return { isError: isError === true, ...first, texts, picture: content.find((part: any) => part.type === "image") };
  } finally {
    await client.close();
  }
}

const draw = (name: string) => engine().createFromText(TEXT, name).document;
const label = (document: string, text: string) => engine().edit(document, [{ op: "set", element: "web", label: text }]).document;

if (process.env.ANAMNESIS_TEST_ROLE === "window") {
  // Another window: changes a diagram when told, and answers requests to show one. The settings are those of the account.
  cfg.clientId = CLIENT_ID;
  store.watchDiagrams({ app: process.env.ANAMNESIS_TEST_APP ?? "vscode", isFocused: () => true, show: (request) => process.stdout.write(`show ${JSON.stringify(request)}\n`) });
  store.onDiagramEvent((event, isFromHere) => !isFromHere && process.stdout.write(`event ${JSON.stringify(event)}\n`));
  setInterval(() => undefined, 1000);
  process.stdin.once("data", () => {
    store.saveDiagramSetting("arc.theme", "dark");
    store.announce({ id: "other", kind: "saved", revision: 7, source: "ide" });
  });
  process.stdout.write("ready\n");
} else {
  before(async () => {
    setExtensionFolder(EXTENSION ?? "");
    await cloud.start();
    port = cloud.port;
    Object.assign(cfg, { serverUrl: cloud.url, clientId: CLIENT_ID, secretKey: SECRET_KEY });
    await probe();
    setGatewayIdentity({ app: "vscode", label: "Visual Studio Code", version: "9.9.9" });
    await startCredentialsMcpServer();
  });
  after(async () => {
    await stopCredentialsMcpServer();
    await cloud.stop();
  });

  test("an agent draws, reads, changes and looks at a diagram", { skip }, async () => {
    const guide = await call("diagram_guide");
    assert.match(guide.texts[0], /arc 1/);

    const made = await call("create_diagram", { project: "Shop", name: "Overview", text: TEXT, open: false });
    assert.equal(made.isError, false, made.error);
    assert.equal(made.revision, 1);
    assert.equal(made.isShown, false);
    assert.equal(cloud.diagrams[0].updatedSource, "mcp");
    assert.match(cloud.diagrams[0].appVersion, /^\d+\.\d+\.\d+/);

    const listed = await call("list_diagrams", { query: "shop over" });
    assert.deepEqual([listed.count, listed.diagrams[0].shapes, listed.diagrams[0].lines], [1, 2, 1]);
    assert.equal((await call("list_diagrams", { project: "Other" })).count, 0);

    const read = await call("get_diagram", { diagram: "shop / overview" });
    assert.match(read.texts[1], /api: rectangle "Order API"/);

    const edited = await call("edit_diagram", {
      diagram: made.id, baseRevision: 1, summary: "Database",
      ops: [{ op: "add", text: 'db: cylinder "Orders"\napi -> db "SQL"', near: { of: "api", side: "right" } }],
    });
    assert.equal(edited.isError, false, edited.error);
    assert.equal(edited.revision, 2);
    assert.ok(edited.changes[0].added.length >= 1);
    assert.equal(cloud.diagramVersions[0].changeSummary, "Database");

    const picture = await call("render_diagram", { diagram: made.id });
    assert.equal(picture.picture.mimeType, "image/png");
    assert.equal(Buffer.from(picture.picture.data, "base64").subarray(1, 4).toString(), "PNG");

    const renamed = await call("edit_diagram", { diagram: made.id, baseRevision: 2, name: "Big picture" });
    assert.deepEqual([renamed.isError, renamed.name, renamed.revision], [false, "Big picture", 3]);
    assert.equal(engine().summarize(cloud.diagrams[0].document).name, "Big picture");
  });

  test("mistakes are explained and nothing is stored", { skip }, async () => {
    const count = cloud.diagrams.length;
    const wrong = await call("create_diagram", { project: "Shop", name: "Wrong", text: "arc 1\nweb -> \n", open: false });
    assert.equal(wrong.isError, true);
    assert.match(wrong.error, /[Ll]ine 2/);
    assert.equal(cloud.diagrams.length, count);

    const taken = await call("create_diagram", { project: "shop", name: "big picture", text: TEXT, open: false });
    assert.match(taken.error, /already has a diagram/);
    assert.equal(taken.id, cloud.diagrams[0]._id);

    const incomplete = await call("edit_diagram", { diagram: "Big picture", baseRevision: 3, ops: [{ op: "add" }] });
    assert.match(incomplete.error, /Edit 1 \("add"\) needs "text"/);
    const unknown = await call("get_diagram", { diagram: "picture of the shop" });
    assert.equal(unknown.similar[0].name, "Shop / Big picture");
    assert.equal(cloud.diagrams[0].revision, 3);
  });

  test("an edit on an older revision is refused and says what the user changed", { skip }, async () => {
    const [row] = cloud.diagrams;
    await store.saveDocument(row._id, { document: label(row.document, "Web shop"), baseRevision: 3, source: "ide" });
    const late = await call("edit_diagram", { diagram: row._id, baseRevision: 3, ops: [{ op: "remove", elements: ["api"] }] });
    assert.equal(late.isError, true);
    assert.match(late.error, /by the user\. Nothing was stored/);
    assert.equal(late.revision, 4);
    assert.equal(late.changedMeanwhile[0].changed.length, 1);
    assert.equal(row.revision, 4);
  });

  test("an agent works on what the user drew a moment ago", { skip }, async () => {
    const [row] = cloud.diagrams;
    let isDirty = true;
    const tab = store.registerTab(row._id, {
      flush: async () => {
        if (!isDirty) return;
        isDirty = false;
        await store.saveDocument(row._id, { document: label(row.document, "Just typed"), baseRevision: row.revision, source: "ide" });
      },
    });
    const read = await call("get_diagram", { diagram: row._id });
    tab.dispose();
    assert.match(read.texts[1], /Just typed/);
    assert.equal(read.revision, 5);
    assert.equal(store.isOpenHere(row._id), false);
  });

  test("the preview is a page without the token, for this machine only", { skip }, async () => {
    const [row] = cloud.diagrams;
    const { url } = await call("open_diagram", { diagram: row._id, in: "browser", elements: ["web"] });
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/diagram\/view\/[0-9a-f]{48}\/$/);
    const page = await fetch(url);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.match(html, /acquireVsCodeApi/);
    assert.ok(!html.includes(getCredentialsMcpInfo()!.token));
    const script = /src="\.?\/?([^"]+\.js)"/.exec(html)![1];
    assert.equal((await fetch(new URL(script, url))).status, 200);
    assert.equal((await fetch(new URL("..%2f..%2f..%2fpackage.json", url))).status, 404);
    assert.equal((await fetch(url.replace(/[0-9a-f]{48}/, "0".repeat(48)))).status, 404);
    // A website that lets its own name point to this machine.
    const status = await new Promise((resolve) => {
      http.get(url, { headers: { Host: "evil.example" } }, (res) => resolve(res.resume().statusCode));
    });
    assert.equal(status, 403);
    // The tools do need the token.
    assert.equal((await fetch(getCredentialsMcpInfo()!.diagramUrl, { method: "POST", body: "{}" })).status, 401);
  });

  test("changes without a connection are joined with those of others", { skip }, async () => {
    const [row] = cloud.diagrams;
    const base = row.document;
    store.writeDraft({ id: row._id, base, baseRevision: row.revision, document: label(base, "Offline name"), projectName: row.projectName, name: row.name });
    assert.equal(store.isWaiting(row._id), true);
    await store.saveDocument(row._id, { document: engine().edit(base, [{ op: "set", element: "api", label: "Cloud name" }]).document, baseRevision: row.revision, source: "ide" });
    await store.uploadDrafts(() => false);
    const text = engine().toText(cloud.diagrams[0].document);
    assert.match(text, /Offline name/);
    assert.match(text, /Cloud name/);
    assert.equal(store.isWaiting(row._id), false);
  });

  test("a new name is in the drawing too, and other windows hear of it", { skip }, async () => {
    const [row] = cloud.diagrams;
    const heard: any[] = [];
    const listener = store.onDiagramEvent((event) => heard.push(event));
    await store.renameDiagram(row._id, { name: "Renamed", projectName: "Store" });
    listener.dispose();
    assert.deepEqual([cloud.diagrams[0].name, cloud.diagrams[0].projectName], ["Renamed", "Store"]);
    assert.equal(engine().summarize(cloud.diagrams[0].document).name, "Renamed");
    assert.deepEqual([heard.length, heard[0].isRenamed], [1, true]);
  });

  test("two windows: events, settings and requests to show a diagram", { skip }, async () => {
    const other = spawn(process.execPath, [process.argv[1]], { env: { ...process.env, ANAMNESIS_TEST_ROLE: "window" }, stdio: ["pipe", "pipe", "inherit"] });
    const lines: string[] = [];
    let rest = "";
    other.stdout.on("data", (data) => {
      const parts = (rest + data).split("\n");
      rest = parts.pop()!;
      lines.push(...parts);
    });
    const until = async (isDone: () => boolean, what: string) => {
      for (let i = 0; i < 200 && !isDone(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(isDone(), `${what}: ${lines.join(" | ")}`);
    };
    const watch = store.watchDiagrams({ app: "vscode", isFocused: () => false, show: () => assert.fail("the window with the focus shows it") });
    const heard: any[] = [];
    const settings: string[][] = [];
    const listeners = [
      store.onDiagramEvent((event, isFromHere) => !isFromHere && heard.push(event)),
      store.onDiagramSetting((key, value) => settings.push([key, value])),
    ];
    try {
      await until(() => lines.includes("ready"), "start");
      const opened = await call("open_diagram", { diagram: "Renamed", elements: ["web"] });
      assert.equal(opened.isShown, true, opened.error);
      await until(() => lines.some((line) => line.startsWith("show")), "show");
      assert.equal(JSON.parse(lines.find((line) => line.startsWith("show"))!.slice(5)).elements.length, 1);
      other.stdin.write("go\n");
      await until(() => heard.length > 0 && settings.length > 0, "event and setting from the other window");
      assert.deepEqual(heard, [{ id: "other", kind: "saved", revision: 7, source: "ide" }]);
      assert.deepEqual(settings, [["arc.theme", "dark"]]);
      store.announce({ id: "mine", kind: "deleted" });
      await until(() => lines.some((line) => line.includes('"mine"')), "event to the other window");
    } finally {
      other.kill();
      watch.dispose();
      for (const listener of listeners) listener.dispose();
    }
    const nobody = await call("open_diagram", { diagram: "Renamed" });
    assert.match(nobody.error, /No window of the IDE/);
  });

  test("a diagram opens in the IDE whose gateway was called, and not in another one", { skip }, async () => {
    const shown: string[] = [];
    const cursor = store.watchDiagrams({ app: "cursor", isFocused: () => true, show: () => shown.push("cursor") });
    try {
      const nobody = await call("open_diagram", { diagram: "Renamed" });
      assert.match(nobody.error, /No window of the IDE/, "Cursor leaves the request of VS Code alone");
      const code = store.watchDiagrams({ app: "vscode", isFocused: () => false, show: () => shown.push("vscode") });
      const opened = await call("open_diagram", { diagram: "Renamed" });
      code.dispose();
      assert.deepEqual([opened.isShown, opened.servedBy], [true, { ide: "Visual Studio Code", mode: "cloud" }]);
      assert.deepEqual(shown, ["vscode"]);
      assert.equal((await call("list_diagrams")).servedBy.ide, "Visual Studio Code");
    } finally {
      cursor.dispose();
    }
  });

  test("what an agent draws gets the selected style preset", { skip }, async () => {
    const guideOf = async () => (await call("diagram_guide", { topic: "basics" })).texts[0] as string;
    assert.doesNotMatch(await guideOf(), /style preset "/);
    const presets = [{ id: "p1", name: "House style", entries: [{ kind: "shape", type: "rectangle", style: { fill: "#112233", fontColor: "#ffffff" }, props: {} }] }];
    store.saveDiagramSetting(store.PRESETS_KEY, JSON.stringify({ presets, activeId: "p1" }));
    assert.match(await guideOf(), /style preset "House style"[^]*`rectangle`/);
    const made = await call("create_diagram", { project: "Shop", name: "Styled", text: TEXT, open: false });
    assert.match(made.stylePreset, /^House style/);
    const full = async () => (await call("get_diagram", { diagram: "Styled", detail: "full" })).texts[1] as string;
    assert.equal((await full()).match(/fill: #112233/g)?.length, 2);
    await call("edit_diagram", { diagram: "Styled", baseRevision: 1, ops: [{ op: "add", text: 'more: rectangle "More"' }] });
    assert.equal((await full()).match(/fill: #112233/g)?.length, 3);
    store.saveDiagramSetting(store.PRESETS_KEY, JSON.stringify({ presets, activeId: null }));
    await store.removeDiagram(made.id);
  });

  test("without a connection: made here, then uploaded with its versions", { skip }, async () => {
    await goOffline();
    const made = await call("create_diagram", { project: "Shop", name: "Offline", text: TEXT, open: false });
    assert.equal(made.isError, false, made.error);
    assert.match(made.id, /^local-/);
    assert.match(made.stored, /this machine/);
    assert.equal((await call("edit_diagram", { diagram: "Offline", baseRevision: 1, ops: [{ op: "set", element: "web", label: "Second" }] })).revision, 2);
    assert.match((await call("get_diagram", { diagram: "Renamed" })).error, /cannot be reached/);
    await assert.rejects(api.updateDiagram(made.id, { document: draw("x"), baseRevision: 1, source: "ide" }), (err) => api.diagramConflictOf(err)?.reason === "revision");

    await goOnline();
    const moved: string[][] = [];
    const result = await syncLocalToCloud({ progress: () => undefined, askConflict: async () => "skip", diagramUploaded: (from, to) => moved.push([from, to]) });
    assert.equal(result.failed, 0);
    const row = cloud.diagrams.find((d) => d.name === "Offline");
    assert.deepEqual(moved, [[made.id, row._id]]);
    assert.equal(cloud.diagramVersions.filter((v) => v.diagramId === row._id).length, 2);
    assert.equal((await api.fetchDiagrams()).filter((d) => d.name === "Offline").length, 1);
  });

  test("a server from before diagrams: they stay on this machine until it knows them", { skip }, async () => {
    cloud.diagramSupport = false;
    api.resetDiagramSupport();
    assert.equal((await api.fetchDiagrams()).length, 0);
    assert.equal(api.diagramsSupported(), false);
    const saved = await store.addDiagram({ projectName: "Shop", name: "Early", document: draw("Early"), source: "ide" });
    assert.match(saved._id, /^local-/);
    await syncLocalToCloud({ progress: () => undefined, askConflict: async () => "skip" });
    assert.equal((await api.fetchDiagrams()).length, 1);

    cloud.diagramSupport = true;
    api.resetDiagramSupport();
    await syncLocalToCloud({ progress: () => undefined, askConflict: async () => "skip" });
    assert.ok(cloud.diagrams.some((d) => d.name === "Early"));
  });

  test("the IDE and Claude Code know the server, and forget it again", { skip }, async () => {
    fs.mkdirSync(path.join(os.homedir(), ".claude"), { recursive: true });
    const { mcpPath, skillPath, claudeCode } = await registerAiTools();
    const info = getCredentialsMcpInfo()!;
    const ide = JSON.parse(fs.readFileSync(mcpPath, "utf-8")).servers;
    assert.deepEqual(Object.keys(ide), ["anamnesis", "anamnesis-credentials", "anamnesis-diagram"]);
    assert.equal(ide["anamnesis-diagram"].url, info.diagramUrl);
    // Claude Code has one configuration for all IDEs. Each IDE tells the one that runs in it its own port.
    const { mcpServers } = JSON.parse(fs.readFileSync(claudeCode!.configPath, "utf-8"));
    const base = `http://127.0.0.1:\${ANAMNESIS_MCP_PORT:-${info.shared!.port}}`;
    assert.deepEqual(Object.entries<any>(mcpServers).map(([name, server]) => [name, server.url]), [
      ["anamnesis", `${base}/graph/mcp`], ["anamnesis-credentials", `${base}/mcp`], ["anamnesis-diagram", `${base}/diagram/mcp`],
    ]);
    const terminals: string[][] = [];
    setGatewayPort({ environmentVariableCollection: { replace: (...pair: string[]) => terminals.push(pair) } } as any);
    assert.deepEqual([process.env.ANAMNESIS_MCP_PORT, terminals], [String(info.port), [["ANAMNESIS_MCP_PORT", String(info.port)]]]);
    assert.notEqual(info.port, info.shared!.port);
    assert.match(fs.readFileSync(skillPath, "utf-8"), /## Diagrams \(`anamnesis-diagram` MCP server\)/);
    unregisterAiTools();
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpPath, "utf-8")).servers, {});
    assert.deepEqual(JSON.parse(fs.readFileSync(claudeCode!.configPath, "utf-8")).mcpServers, {});
  });

  test("each IDE installs and removes only its own tools, and Claude Code keeps them until the last one", async () => {
    fs.mkdirSync(path.join(os.homedir(), ".claude"), { recursive: true });
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined);
    const code = await registerAiTools();
    const codeConfig = read(code.mcpPath);
    const claude = code.claudeCode!;
    const claudeConfig = read(claude.configPath);

    const { appName, uriScheme, appRoot } = vscode.env;
    try {
      Object.assign(vscode.env, { appName: "Cursor", uriScheme: "cursor", appRoot: "/Applications/Cursor.app" });
      const cursor = await registerAiTools();
      assert.notEqual(cursor.mcpPath, code.mcpPath);
      assert.equal(read(code.mcpPath), codeConfig);
      assert.equal(read(claude.configPath), claudeConfig);

      const first = unregisterAiTools();
      assert.deepEqual([first.ideLabel, first.mcpRemoved, first.skillRemoved, first.claudeCodeKeptFor], ["Cursor", true, true, ["Visual Studio Code"]]);
      assert.deepEqual(JSON.parse(read(cursor.mcpPath)!).mcpServers, {});
      assert.equal(read(cursor.skillPath), undefined);
      assert.equal(read(code.mcpPath), codeConfig);
      assert.equal(read(claude.configPath), claudeConfig);
      assert.ok(read(code.skillPath) && read(claude.skillPath));
      assert.match(read(claudeSettingsPath())!, /\.anamnesis\/credentials/, "the guards of Claude Code stay with its tools");
    } finally {
      Object.assign(vscode.env, { appName, uriScheme, appRoot });
    }

    const last = unregisterAiTools();
    assert.deepEqual(last.claudeCodeKeptFor, []);
    assert.deepEqual(JSON.parse(read(claude.configPath)!).mcpServers, {});
    assert.deepEqual([read(code.skillPath), read(claude.skillPath)], [undefined, undefined]);
    assert.doesNotMatch(read(claudeSettingsPath())!, /\.anamnesis\/credentials/);
  });
}
