/** The sidebar list of diagrams: projects as folders, and what its buttons, menus and name fields do. */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchDiagrams } from "../src/api";
import { createDiagram } from "../src/diagram/localDiagrams";
import { registerDiagrams } from "../src/diagram/diagramsView";
import { setExtensionFolder } from "../src/diagram/engine";
import { PROJECTS_KEY, projectFolders } from "../src/diagram/projectFolders";
import { diagramSettings } from "../src/diagram/diagramStore";

const EXTENSION = process.env.ANAMNESIS_TEST_EXTENSION;
const skip = EXTENSION ? false : "vendor/diagram-app is missing";
const ui = (globalThis as any).__anamnesisUi;
const VIEW = "anamnesis.aiDiagrams";
const document = JSON.stringify({ document: { pages: [{ nodes: { a: {} }, connectors: {} }] } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A page of the IDE, as an accordion or a tab. */
class FakePage {
  title = "";
  description?: string;
  visible = true;
  active = true;
  isClosed = false;
  sent: any[] = [];
  private receive: (message: any) => unknown = () => undefined;
  private closing: (() => void)[] = [];
  webview = {
    html: "",
    options: {},
    cspSource: "",
    asWebviewUri: (uri: unknown) => uri,
    onDidReceiveMessage: (listener: any) => ((this.receive = listener), { dispose() {} }),
    postMessage: async (message: any) => this.sent.push(message),
  };
  constructor(readonly type = "") {}
  onDidChangeVisibility = () => ({ dispose() {} });
  onDidChangeViewState = () => ({ dispose() {} });
  onDidDispose = (listener: any) => (this.closing.push(listener), { dispose() {} });
  reveal() {}
  dispose() {
    this.isClosed = true;
    for (const listener of this.closing) listener();
  }
  /** The extension handles a message on its own, so this gives it time. */
  say = async (message: any) => void (await this.receive(message), await wait(60));
}

const list = new FakePage();
const tabs: FakePage[] = [];
const subscriptions: { dispose(): void }[] = [];
const run = (command: string, item?: unknown): Promise<void> => ui.commands[`anamnesis.${command}`](item);
const names = async () => (await fetchDiagrams()).map((row) => `${row.projectName}/${row.name}`).sort();
/** What the list shows, as "Project: Diagram, Diagram". */
const shown = async () => {
  await wait(260); // changes are shown 200 ms later
  const { projects, messages } = list.sent.filter(({ type }) => type === "state").at(-1);
  return [...projects.map((project: any) => `${project.name}: ${project.diagrams.map(({ name }: any) => name).join(", ")}`), ...messages.map(({ text }: any) => text)];
};
const rowOf = async (name: string) => (await fetchDiagrams()).find((row) => row.name === name)!;
const last = (type: string) => list.sent.filter((message) => message.type === type).at(-1);

before(async () => {
  setExtensionFolder(EXTENSION ?? "");
  ui.createPanel = (type: string) => (tabs.push(new FakePage(type)), tabs.at(-1));
  (globalThis as any).__anamnesisExec = async (id: string, ...args: unknown[]) => ui.commands?.[id]?.(...args);
  (globalThis as any).__anamnesisConfig.serverUrl = "";
  const memento = { get: (_key: string, fallback?: unknown) => fallback, update: async () => undefined, keys: () => [] };
  registerDiagrams({ globalState: memento, subscriptions } as any);
  ui.views[VIEW].resolveWebviewView(list);
  await list.say({ type: "ready" });
});
beforeEach(async () => {
  for (const tab of tabs.splice(0)) if (!tab.isClosed) tab.dispose();
  fs.rmSync(path.join(os.homedir(), ".anamnesis", "local", "diagrams"), { recursive: true, force: true });
  fs.rmSync(path.join(os.homedir(), ".anamnesis", "diagrams", "settings.json"), { force: true });
  Object.assign(ui.answers, { pick: undefined, warning: undefined, open: undefined });
  ui.messages.length = 0;
  await run("clearFilterAiDiagrams");
  await run("refreshAiDiagrams");
});
after(() => subscriptions.forEach((one) => one?.dispose?.()));

test("projects hold their diagrams, and the filter reads both names and the details", async () => {
  assert.deepEqual(await shown(), ["No diagrams yet"]);
  for (const [projectName, name] of [["Shop", "Login"], ["shop", "Architecture"], ["Bank", "Login"]]) createDiagram({ projectName, name, document, source: "ide" });
  await run("refreshAiDiagrams");
  assert.deepEqual((await shown()).map((line) => line.toLowerCase()), ["bank: login", "shop: architecture, login"]);
  assert.deepEqual(last("state").projects.map(({ detail }: any) => detail), ["1 diagram", "2 diagrams"]);

  const filtered = async (text: string) => (await list.say({ type: "filter", text }), (await shown()).map((line) => line.toLowerCase()));
  assert.deepEqual(await filtered("bank"), ["bank: login"]);
  assert.equal(list.description, '"bank" · 1 of 3');
  assert.deepEqual(await filtered("login"), ["bank: login", "shop: login"]);
  assert.deepEqual(await filtered("shop archi 1 page"), ["shop: architecture"]);
  assert.deepEqual(await filtered("nothing like it"), ['no diagrams match "nothing like it"']);
  assert.deepEqual(await filtered(""), ["bank: login", "shop: architecture, login"]);
});

test("a new project is asked for in a tab, and stays without diagrams", async () => {
  const making = run("newDiagramProject");
  const tab = tabs.at(-1)!;
  assert.equal(tab.type, "anamnesis.diagramProject");
  await tab.say({ type: "create", name: "  " });
  assert.match(tab.sent.at(-1).text, /Type a name/);
  await tab.say({ type: "create", name: " Shop " });
  await making;
  assert.equal(tab.isClosed, true);
  assert.deepEqual(await shown(), ["Shop: "]);
  assert.equal(last("state").projects[0].detail, "empty");
  assert.equal(last("select").id, "project:shop");

  const again = run("newDiagramProject");
  await tabs.at(-1)!.say({ type: "create", name: "SHOP" });
  assert.match(tabs.at(-1)!.sent.at(-1).text, /already a project "Shop"/);
  await tabs.at(-1)!.say({ type: "cancel" });
  await again;
  assert.deepEqual(projectFolders(), ["Shop"]);
  assert.deepEqual(JSON.parse(diagramSettings()[PROJECTS_KEY]), [{ id: "shop", name: "Shop" }]);
  await list.say({ type: "filter", text: "sho" });
  assert.deepEqual(await shown(), ["Shop: "], "the filter finds a project without diagrams");
});

test("+ on a project opens an untitled diagram at once", { skip }, async () => {
  const add = () => list.say({ type: "command", command: "new", target: { projectName: "Shop" } });
  await add();
  assert.equal(tabs.at(-1)!.type, "anamnesis.diagram");
  await add();
  await add();
  assert.deepEqual(await names(), ["Shop/Untitled", "Shop/Untitled-1", "Shop/Untitled-2"]);
  await run("newDiagram", { projectName: "Bank" });
  assert.deepEqual((await names())[0], "Bank/Untitled", "each project counts for itself");
  const { _id } = await rowOf("Untitled-1");
  await list.say({ type: "rename", id: `diagram:${_id}`, name: "Login" });
  await add();
  assert.deepEqual(await names(), ["Bank/Untitled", "Shop/Login", "Shop/Untitled", "Shop/Untitled-1", "Shop/Untitled-2"]);
  assert.match(last("select").id, /^diagram:/);
  assert.deepEqual(ui.messages, [], "nothing was asked");
});

test("names are changed in the list", { skip }, async () => {
  for (let i = 0; i < 2; i++) await run("newDiagram", { projectName: "Shop" });
  await run("newDiagram", { projectName: "Bank" });
  const { _id } = await rowOf("Untitled-1");
  await run("renameDiagram", { diagramId: _id });
  assert.deepEqual(last("edit"), { type: "edit", id: `diagram:${_id}` });
  await list.say({ type: "rename", id: `diagram:${_id}`, name: "untitled" });
  assert.match(ui.messages.pop(), /already has a diagram "Untitled"/);

  await run("renameDiagramProject", { projectName: "Shop" });
  assert.equal(last("edit").id, "project:shop");
  await list.say({ type: "rename", id: "project:shop", name: "bank" });
  assert.match(ui.messages.pop(), /already a project "Bank"/);
  await list.say({ type: "rename", id: "project:shop", name: "Store: new" });
  assert.deepEqual(await shown(), ["Bank: Untitled", "Store: new: Untitled, Untitled-1"]);
  assert.equal(last("select").id, "project:store: new");
  await list.say({ type: "rename", id: "project:store: new", name: "STORE: new" });
  assert.deepEqual(await shown(), ["Bank: Untitled", "STORE: new: Untitled, Untitled-1"], "only capital letters");
});

test("copies get a free name, and a project stays when its last diagram goes", { skip }, async () => {
  await run("newDiagram", { projectName: "Shop" });
  const row = await rowOf("Untitled");
  for (let i = 0; i < 2; i++) await run("duplicateDiagram", { diagramId: row._id });
  assert.deepEqual(await names(), ["Shop/Untitled", "Shop/Untitled copy", "Shop/Untitled copy 2"]);

  ui.answers.warning = () => "Delete";
  for (const { _id } of (await fetchDiagrams()).slice(1)) await run("deleteDiagram", { diagramId: _id });
  ui.answers.pick = (items: string[]) => items.at(-1);
  const moving = run("moveDiagram", { diagramId: (await fetchDiagrams())[0]._id });
  await wait(20);
  await tabs.at(-1)!.say({ type: "create", name: "Archive" });
  await moving;
  assert.match((await shown()).join(" | "), /^Archive: Untitled.* \| Shop: $/);

  ui.messages.length = 0;
  await run("deleteDiagramProject", { projectName: "Archive" });
  assert.match(ui.messages[0], /project "Archive" with 1 diagram /);
  assert.deepEqual(await shown(), ["Shop: "]);
  await run("deleteDiagramProject", { projectName: "Shop" });
  assert.deepEqual(await shown(), ["No diagrams yet"]);
});

test("the choice of a project offers the folders of the list and nothing else", { skip }, async () => {
  createDiagram({ projectName: "Shop", name: "Login", document, source: "ide" });
  let offered: string[] = [];
  ui.answers.pick = (items: string[]) => ((offered = items), undefined);
  await run("newDiagram");
  assert.deepEqual(offered, ["Shop", "$(new-folder) New project…"]);
});
