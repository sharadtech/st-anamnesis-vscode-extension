/** The tab of a diagram, with a pretend application that behaves like src/host/ideDocument.ts of the real one. */
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { restoreDiagramVersion } from "../src/api";
import { DiagramTab, openDiagram } from "../src/diagram/diagramPanel";
import * as store from "../src/diagram/diagramStore";
import { engine, setExtensionFolder } from "../src/diagram/engine";
import { probe } from "../src/mode";
import { syncLocalToCloud } from "../src/sync";
import { CLIENT_ID, FakeCloud, SECRET_KEY } from "./fakeCloud";

const EXTENSION = process.env.ANAMNESIS_TEST_EXTENSION;
const skip = EXTENSION ? false : "vendor/diagram-app is missing";
const TEXT = 'arc 1\nweb: rectangle "Shop"\napi: rectangle "Order API"\nweb -> api "orders"\n';
const ui = (globalThis as any).__anamnesisUi;
const cloud = new FakeCloud();
let port = 0;

const set = (document: string, element: string, label: string) => engine().edit(document, [{ op: "set", element, label }]).document;
const textOf = (document: string) => engine().toText(document);
const until = async (isDone: () => boolean, what: string) => {
  for (let i = 0; i < 160 && !isDone(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(isDone(), what);
};

/** A panel of the IDE with the application in it. */
class FakePanel {
  title = "";
  active = true;
  visible = true;
  bar: any;
  init: any;
  sent: any[] = [];
  /** What the application shows, the last state that both sides know, and the last one that was sent. */
  document = "";
  synced = "";
  info: any;
  isReadOnly = false;
  round = 0;
  sequence = 0;
  /** An edit that the application did not send yet. */
  isHolding = false;
  isDisposed = false;
  private receive: (message: any) => void = () => undefined;
  private onDispose: () => void = () => undefined;
  private onViewState: () => void = () => undefined;
  webview: any;

  constructor() {
    const panel = this;
    let html = "";
    this.webview = {
      cspSource: "vscode-webview:",
      options: {},
      asWebviewUri: (uri: any) => `vscode-webview://${uri.fsPath}`,
      onDidReceiveMessage: (listener: any) => ((panel.receive = listener), { dispose: () => undefined }),
      postMessage: async (message: any) => panel.hear(message),
      get html() {
        return html;
      },
      set html(value: string) {
        html = value;
        panel.say({ type: "ready", api: 1, version: "test" });
      },
    };
  }
  onDidDispose = (listener: any) => ((this.onDispose = listener), { dispose: () => undefined });
  onDidChangeViewState = (listener: any) => ((this.onViewState = listener), { dispose: () => undefined });
  reveal = () => undefined;
  dispose() {
    this.isDisposed = true;
    this.onDispose();
  }
  focus = () => this.onViewState();
  say = (message: any) => setTimeout(() => this.receive({ channel: "arc-host", api: 1, ...message }));
  press = (action: string) => this.receive({ channel: "anamnesis-bar", action });

  edit(change: (document: string) => string, isHeld = false) {
    this.document = change(this.document);
    if (isHeld) this.isHolding = true;
    else this.send();
  }
  private send() {
    this.isHolding = false;
    if (this.isReadOnly || this.document === this.synced) return;
    this.say({ type: "change", document: this.document, name: engine().summarize(this.document).name, sequence: ++this.sequence, round: this.round });
  }
  private hear(message: any) {
    if (message.channel === "anamnesis-bar") return void (this.bar = message.state);
    this.sent.push(message);
    if (message.type === "init" || message.type === "open") {
      this.document = this.synced = message.document;
      this.info = message.info;
      this.isReadOnly = message.isReadOnly;
      this.round = 0;
      if (message.type === "init") setTimeout(() => this.press("started"));
    } else if (message.type === "saved") {
      if (message.sequence === this.sequence) this.synced = this.document;
      this.info = { ...this.info, revision: message.revision };
    } else if (message.type === "remote") {
      this.document = engine().merge(this.synced, this.document, message.document).document;
      this.synced = message.document;
      this.info = message.info;
      this.round = message.round;
      this.send();
    } else if (message.type === "flush") {
      if (this.isHolding) this.send();
      this.say({ type: "flushed", id: message.id });
    }
  }
}

const panels: FakePanel[] = [];
ui.createPanel = () => {
  const panel = new FakePanel();
  panels.push(panel);
  return panel;
};

async function openTab(id: string): Promise<{ tab: DiagramTab; panel: FakePanel }> {
  const tab = openDiagram(id);
  const panel = panels.at(-1)!;
  await until(() => panel.bar?.tone !== "busy" && (Boolean(panel.info) || Boolean(panel.bar?.note)), "loaded");
  await new Promise((r) => setTimeout(r, 30));
  return { tab, panel };
}

const make = async (name: string) => (await store.addDiagram({ projectName: "Shop", name, document: engine().createFromText(TEXT, name).document, source: "ide" }))._id;
const stored = (id: string) => cloud.diagrams.find((row) => row._id === id);

before(async () => {
  setExtensionFolder(EXTENSION ?? "");
  await cloud.start();
  port = cloud.port;
  Object.assign((globalThis as any).__anamnesisConfig, { serverUrl: cloud.url, clientId: CLIENT_ID, secretKey: SECRET_KEY });
  await probe();
});
afterEach(() => {
  for (const panel of panels.splice(0)) if (!panel.isDisposed) panel.dispose();
});
after(() => cloud.stop());

test("loads the diagram and stores an edit", { skip }, async () => {
  const id = await make("One");
  const { tab, panel } = await openTab(id);
  assert.equal(panel.title, "One");
  assert.match(panel.webview.html, /Content-Security-Policy.*default-src 'none'/);
  assert.match(panel.webview.html, /src="vscode-webview:[^"]+\.js"/);
  assert.equal(panel.bar.label, "Shop / One · revision 1");
  panel.edit((document) => set(document, "web", "Web shop"));
  await until(() => panel.bar.status === "Saving…", "saving");
  assert.ok(store.readDraft(id), "the edit is on the disk before it is in the cloud");
  await tab.flush();
  assert.match(textOf(stored(id).document), /Web shop/);
  assert.equal(stored(id).updatedSource, "ide");
  assert.equal(panel.bar.status, "Saved");
  assert.equal(panel.info.revision, 2);
  assert.equal(store.readDraft(id), undefined);
});

test("an agent gets the edit that the application still holds back, and the tab gets the agent's", { skip }, async () => {
  const id = await make("Two");
  const { panel } = await openTab(id);
  panel.edit((document) => set(document, "web", "Held back"), true);
  await store.flushTab(id);
  const { document, revision } = stored(id);
  assert.match(textOf(document), /Held back/);
  await store.saveDocument(id, { document: set(document, "api", "By AI"), baseRevision: revision, source: "mcp" });
  await until(() => panel.bar.status === "Changed by AI", "the tab shows it");
  assert.match(textOf(panel.document), /By AI/);
  assert.equal(panel.info.revision, revision + 1);
  assert.equal(stored(id).revision, revision + 1, "nothing is stored once more");
});

test("edits on both sides are joined", { skip }, async () => {
  const id = await make("Three");
  const { tab, panel } = await openTab(id);
  // Another machine: no event comes.
  Object.assign(stored(id), { document: set(stored(id).document, "api", "Elsewhere"), revision: 2, updatedSource: "ide" });
  panel.edit((document) => set(document, "web", "Here"));
  await until(() => panel.bar.status === "Saving…", "edit arrives");
  await tab.flush();
  await tab.flush();
  assert.match(textOf(stored(id).document), /Here/);
  assert.match(textOf(stored(id).document), /Elsewhere/);
  assert.equal(stored(id).revision, 3);
  assert.equal(panel.bar.status, "Saved");
  // The window comes to the front, and there is something newer.
  Object.assign(stored(id), { document: set(stored(id).document, "api", "Later"), revision: 4 });
  panel.focus();
  await until(() => textOf(panel.document).includes("Later"), "seen on focus");
});

test("without a connection the edits stay here and are stored later, also after a restart", { skip }, async () => {
  const id = await make("Four");
  const { tab, panel } = await openTab(id);
  await cloud.stop();
  panel.edit((document) => set(document, "web", "Offline one"));
  await until(() => panel.bar.status === "Saving…", "edit arrives");
  await tab.flush();
  assert.match(panel.bar.status, /No connection/);
  await probe();
  panel.dispose();

  // A new tab without a connection begins with the draft.
  const again = await openTab(id);
  assert.match(textOf(again.panel.document), /Offline one/);
  assert.equal(again.panel.bar.tone, "warning");
  again.panel.edit((document) => set(document, "web", "Offline two"));
  await new Promise((r) => setTimeout(r, 20));
  Object.assign(stored(id), { document: set(stored(id).document, "api", "Meanwhile"), revision: 2 });
  again.panel.visible = false; // another tab is in front
  await cloud.start(port);
  await probe(); // the change of the mode makes the tab try again
  await until(() => again.panel.bar.status === "Saved", "stored when the connection is back");
  for (const document of [stored(id).document, again.panel.document]) {
    assert.match(textOf(document), /Offline two/);
    assert.match(textOf(document), /Meanwhile/);
  }
  assert.equal(store.readDraft(id), undefined);
});

test("earlier versions are shown read-only, and one can be restored", { skip }, async () => {
  const id = await make("Five");
  const { tab, panel } = await openTab(id);
  assert.equal(panel.bar.canOlder, false);
  for (const label of ["Second", "Third"]) {
    panel.edit((document) => set(document, "web", label));
    await new Promise((r) => setTimeout(r, 20));
    await tab.flush();
  }
  assert.equal(panel.bar.canOlder, true);
  panel.press("older");
  await until(() => Boolean(panel.bar.version), "an earlier version");
  assert.match(panel.bar.version, /Revision 2, by you/);
  assert.equal(panel.isReadOnly, true);
  assert.match(textOf(panel.document), /Second/);
  panel.press("older");
  await until(() => /Revision 1/.test(panel.bar.version) && !panel.bar.canOlder, "the first version");
  panel.press("restore");
  await until(() => !panel.bar.version && panel.bar.status === "Saved", "restored");
  assert.equal(panel.isReadOnly, false);
  assert.equal(stored(id).revision, 4);
  assert.match(textOf(panel.document), /"Shop"/);
  // A restore somewhere else arrives as a change of the user.
  const { revision } = await restoreDiagramVersion(id, 3);
  store.announce({ id, kind: "saved", revision, source: "restore" });
  await until(() => textOf(panel.document).includes("Third"), "restored from the sidebar");
});

test("names: renamed in the diagram, in the sidebar, and one that is taken", { skip }, async () => {
  const id = await make("Six");
  await make("Taken");
  const { tab, panel } = await openTab(id);
  const rename = async (name: string) => {
    panel.edit((document) => engine().rename(document, name));
    await new Promise((r) => setTimeout(r, 20));
    await tab.flush();
  };
  await rename("Seven");
  assert.equal(stored(id).name, "Seven");
  await rename("Taken");
  assert.equal(stored(id).name, "Seven");
  assert.ok(ui.messages.some((text: string) => /already has a diagram "Taken"/.test(text)));
  assert.equal(panel.bar.status, "Saved");
  await store.renameDiagram(id, { projectName: "Store" });
  await until(() => panel.info.project === "Store", "the application knows the new project");
  assert.match(panel.bar.label, /^Store \/ Seven/);
});

test("a diagram made without a connection stays open when it is uploaded", { skip }, async () => {
  await cloud.stop();
  await probe();
  const local = await make("Eight");
  const { panel } = await openTab(local);
  assert.match(panel.bar.status, /on this machine/);
  await cloud.start(port);
  await probe();
  await syncLocalToCloud({ progress: () => undefined, askConflict: async () => "skip", diagramUploaded: (from, to) => store.announce({ id: from, kind: "uploaded", to }) });
  const id = cloud.diagrams.find((row) => row.name === "Eight")._id;
  await until(() => panel.info.id === id && panel.bar.id === id && panel.bar.status === "Saved", "follows the new id");
  assert.equal(store.isOpenHere(id), true);
  assert.equal(store.isOpenHere(local), false);
});

test("a deleted diagram closes its tab, and one that does not exist says so", { skip }, async () => {
  const id = await make("Nine");
  const { panel } = await openTab(id);
  await store.removeDiagram(id);
  await until(() => panel.isDisposed, "closed");
  const missing = await openTab("000000000000000000000000");
  assert.match(missing.panel.bar.note, /does not exist/);
});

test("closing a tab stores the last edit", { skip }, async () => {
  const id = await make("Ten");
  const { panel } = await openTab(id);
  panel.edit((document) => set(document, "web", "Last words"));
  await until(() => panel.bar.status === "Saving…", "edit arrives");
  panel.dispose();
  await until(() => textOf(stored(id).document).includes("Last words"), "stored");
});

test("files, clipboard, settings and links", { skip }, async () => {
  const { panel } = await openTab(await make("Eleven"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-files-"));
  const answer = async (message: any) => {
    panel.say(message);
    await until(() => panel.sent.some((one) => one.type === "answer" && one.id === message.id), message.type);
    return panel.sent.find((one) => one.type === "answer" && one.id === message.id);
  };
  const file = { fsPath: path.join(folder, "a.png") };
  assert.equal((await answer({ type: "save-file", id: 1, name: "a.png", mime: "image/png", data: new Uint8Array([1, 2]) })).isDone, false);
  ui.answers.save = file;
  assert.equal((await answer({ type: "save-file", id: 2, name: "a.png", mime: "image/png", data: new Uint8Array([1, 2]) })).isDone, true);
  assert.deepEqual([...fs.readFileSync(file.fsPath)], [1, 2]);
  ui.answers.open = [file];
  assert.deepEqual([...(await answer({ type: "pick-file", id: 3, accept: ".png" })).file.data], [1, 2]);
  await answer({ type: "copy-text", id: 4, text: "copied" });
  assert.equal(ui.clipboard, "copied");
  panel.press("copy");
  await until(() => /^Anamnesis diagram: Shop \/ Eleven \(id \S+, revision 1\)/.test(ui.clipboard), "reference");

  const other = (await openTab(await make("Twelve"))).panel;
  panel.say({ type: "setting", key: "arc.theme", value: "dark" });
  await until(() => other.sent.some((one) => one.type === "setting" && one.value === "dark"), "the other tab gets the setting");
  assert.ok(!panel.sent.some((one) => one.type === "setting"), "and the tab that sent it does not");

  ui.messages.length = 0;
  panel.say({ type: "open-link", url: "command:workbench.action.quit" });
  panel.say({ type: "open-link", url: "https://example.com/" });
  await until(() => ui.messages.length > 0, "link");
  assert.deepEqual(ui.messages, ["open https://example.com/"]);
});

test("autosave off: an edit waits for Save, also after the tab was closed", { skip }, async () => {
  const id = await make("Thirteen");
  const first = await openTab(id);
  assert.deepEqual([first.panel.bar.isAutosave, first.panel.bar.canSave], [true, false], "autosave is on by default");
  assert.match(first.panel.sent[0].logo.dark, /^data:image\/svg\+xml;base64,/);
  first.panel.press("autosave");
  await until(() => first.panel.bar.isAutosave === false, "switched off");
  try {
    first.panel.edit((document) => set(document, "web", "Held"));
    await until(() => first.panel.bar.status === "Not saved", "held");
    assert.deepEqual([first.panel.bar.canSave, first.panel.title], [true, "● Thirteen"]);
    await first.tab.flush();
    await store.uploadDrafts(() => false);
    await new Promise((r) => setTimeout(r, 2_200));
    assert.equal(stored(id).revision, 1, "neither time, nor an agent, nor another window stores it");
    assert.equal(store.hasHeldDraft(id), true);
    assert.match(textOf((await store.fetchShown(id)).document), /Held/, "an export has what the user sees");

    // An agent changes the stored diagram. Both changes are in the tab then, and the user's still waits.
    await store.saveDocument(id, { document: set(stored(id).document, "api", "By AI"), baseRevision: 1, source: "mcp" });
    await until(() => /By AI/.test(textOf(first.panel.document)), "the change of the agent arrives");
    assert.match(textOf(first.panel.document), /Held/);
    await until(() => first.panel.bar.status === "Not saved", "still held");
    assert.doesNotMatch(textOf(stored(id).document), /Held/);

    // Closed without an answer: the changes are there when it is opened again.
    ui.messages.length = 0;
    first.panel.dispose();
    await until(() => ui.messages.some((text: string) => /save the changes to "Thirteen"/.test(text)), "asks");
    const second = await openTab(id);
    assert.equal(second.panel.bar.status, "Not saved");
    assert.match(textOf(second.panel.document), /Held/);
    assert.match(textOf(second.panel.document), /By AI/);

    // The application takes the draft for the stored state, and a newer one must not undo it.
    await store.saveDocument(id, { document: set(stored(id).document, "api", "By AI again"), baseRevision: 2, source: "mcp" });
    await until(() => /By AI again/.test(textOf(second.panel.document)), "the second change of the agent arrives");
    assert.match(textOf(second.panel.document), /Held/);

    second.panel.say({ type: "save" });
    await until(() => second.panel.bar.status === "Saved", "saved with the key");
    assert.equal(stored(id).revision, 4);
    assert.match(textOf(stored(id).document), /Held[^]*By AI again/);
    assert.equal(store.hasHeldDraft(id), false);
    assert.equal(second.panel.title, "Thirteen");
  } finally {
    store.saveDiagramSetting(store.AUTOSAVE_KEY, "on");
  }
});

test("autosave off: reloading and closing ask, and switching it on stores", { skip }, async () => {
  const id = await make("Fourteen");
  const { panel, tab } = await openTab(id);
  store.saveDiagramSetting(store.AUTOSAVE_KEY, "off");
  try {
    const hold = async (label: string) => {
      panel.edit((document) => set(document, "web", label));
      await until(() => panel.bar.canSave, label);
    };
    await hold("One");
    await tab.reload();
    assert.match(textOf(panel.document), /One/, "without an answer nothing is lost");
    ui.answers.warning = () => "Discard Changes";
    await tab.reload();
    await until(() => !panel.bar.canSave, "discarded");
    assert.doesNotMatch(textOf(panel.document), /One/);
    assert.equal(store.readDraft(id), undefined);

    await hold("Two");
    ui.answers.warning = () => "Save";
    await tab.reload();
    assert.match(textOf(stored(id).document), /Two/);

    await hold("Three");
    store.saveDiagramSetting(store.AUTOSAVE_KEY, "on");
    await until(() => /Three/.test(textOf(stored(id).document)), "stored when it is switched on");

    store.saveDiagramSetting(store.AUTOSAVE_KEY, "off");
    await hold("Four");
    panel.dispose();
    await until(() => /Four/.test(textOf(stored(id).document)), "stored after the answer Save");
    await until(() => store.readDraft(id) === undefined, "and the draft is gone");
  } finally {
    delete ui.answers.warning;
    store.saveDiagramSetting(store.AUTOSAVE_KEY, "on");
  }
});
