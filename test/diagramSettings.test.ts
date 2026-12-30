/** Settings of the diagram application: kept with the account, and joined when two machines changed them. */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { probe } from "../src/mode";
import * as store from "../src/diagram/diagramStore";
import { mergeSetting, resetDiagramSettingsSync, syncDiagramSettings, watchDiagramSettings } from "../src/diagram/settingsSync";
import { CLIENT_ID, FakeCloud, SECRET_KEY, USER } from "./fakeCloud";

const cloud = new FakeCloud();
const cfg = (globalThis as any).__anamnesisConfig as Record<string, string>;
const folder = path.join(os.homedir(), ".anamnesis", "diagrams");
const KEY = store.PRESETS_KEY;

const preset = (id: string, name = id) => ({ id, name, entries: [] });
const presets = (activeId: string | null, ...list: object[]) => JSON.stringify({ presets: list, activeId });
const inCloud = (key = KEY) => cloud.diagramSettings.get(key);
/** What another machine does. */
const elsewhere = (value: string, key = KEY) => cloud.diagramSettings.set(key, { key, value, revision: (inCloud(key)?.revision ?? 0) + 1 });
const read = (text?: string) => JSON.parse(text ?? "null");

before(async () => {
  await cloud.start();
});
beforeEach(async () => {
  fs.rmSync(folder, { recursive: true, force: true });
  cloud.diagramSettings.clear();
  cloud.diagramSupport = true;
  Object.assign(cfg, { serverUrl: cloud.url, clientId: CLIENT_ID, secretKey: SECRET_KEY });
  resetDiagramSettingsSync();
  await probe();
});
after(() => cloud.stop());

test("a change goes to the account by itself, and a new machine gets it", async () => {
  const watch = watchDiagramSettings();
  store.saveDiagramSetting(KEY, presets("a", preset("a")));
  for (let i = 0; i < 100 && !inCloud(); i++) await new Promise((r) => setTimeout(r, 50));
  watch.dispose();
  assert.deepEqual([inCloud()?.value, inCloud()?.revision], [presets("a", preset("a")), 1]);

  fs.rmSync(folder, { recursive: true });
  const heard: unknown[] = [];
  const listener = store.onDiagramSetting((key, _value, isFromHere) => heard.push([key, isFromHere]));
  await syncDiagramSettings();
  listener.dispose();
  assert.equal(store.diagramSettings()[KEY], presets("a", preset("a")));
  assert.deepEqual(heard, [[KEY, false]], "open tabs hear of it, and nothing is sent back");
  await syncDiagramSettings();
  assert.equal(inCloud()?.revision, 1);
});

test("both sides changed: the presets of both are there, and what one side deleted is gone", async () => {
  store.saveDiagramSetting(KEY, presets("a", preset("a"), preset("b"), preset("c")));
  await syncDiagramSettings();
  store.saveDiagramSetting(KEY, presets("mine", preset("a", "A here"), preset("b"), preset("mine")));
  elsewhere(presets("a", preset("a"), preset("c"), preset("theirs")));
  await syncDiagramSettings();
  const { presets: list, activeId } = read(inCloud()?.value);
  assert.deepEqual(list.map(({ id, name }: any) => [id, name]), [["a", "A here"], ["theirs", "theirs"], ["mine", "mine"]]);
  assert.equal(activeId, "mine");
  assert.equal(store.diagramSettings()[KEY], inCloud()?.value);
});

test("someone is faster while a setting is being sent", async () => {
  store.saveDiagramSetting(KEY, presets(null, preset("a")));
  await syncDiagramSettings();
  store.saveDiagramSetting(KEY, presets(null, preset("a"), preset("here")));
  const real = cloud.diagramSettings.get.bind(cloud.diagramSettings);
  cloud.diagramSettings.get = (key) => {
    cloud.diagramSettings.get = real;
    elsewhere(presets(null, preset("a"), preset("there")));
    return real(key);
  };
  await syncDiagramSettings();
  assert.deepEqual(read(inCloud()?.value).presets.map(({ id }: any) => id).sort(), ["a", "here", "there"]);
  assert.equal(store.diagramSettings()[KEY], inCloud()?.value);
});

test("without a connection, or with an old server, everything stays here until later", async () => {
  cloud.diagramSupport = false;
  store.saveDiagramSetting(KEY, presets(null, preset("a")));
  await syncDiagramSettings();
  assert.equal(inCloud(), undefined);
  cloud.diagramSupport = true;
  resetDiagramSettingsSync();
  await syncDiagramSettings();
  assert.equal(inCloud()?.revision, 1);
});

test("each account has its own settings, and begins with those from before it signed in", async () => {
  cfg.clientId = "";
  await probe();
  store.saveDiagramSetting(KEY, presets(null, preset("early")));
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  cfg.clientId = CLIENT_ID;
  await probe();
  assert.equal(store.settingsAccount(), `${USER.companyId}-${USER.userId}`);
  elsewhere(presets("cloud", preset("cloud")));
  await syncDiagramSettings();
  assert.deepEqual(read(inCloud()?.value).presets.map(({ id }: any) => id), ["cloud", "early"]);
  assert.deepEqual(read(JSON.parse(fs.readFileSync(path.join(folder, "settings.json"), "utf-8"))[KEY]).presets.length, 1);
});

test("joining is the same on both machines, so they do not answer each other for ever", () => {
  const base = presets(null, preset("a"));
  const [one, two] = [presets("x", preset("a"), preset("x")), presets(null, preset("a", "new"), preset("y"))];
  const joined = mergeSetting(base, one, two);
  assert.equal(mergeSetting(two, two, joined), joined);
  assert.equal(mergeSetting(one, joined, joined.replace(/^/, " ")), joined.replace(/^/, " "), "the same in another spelling is taken as it is");
  assert.equal(mergeSetting("dark", "light", "dark"), "light");
  assert.equal(mergeSetting("dark", "dark", "light"), "light");
  assert.equal(mergeSetting(undefined, "on", "off"), "on");
  const shapes = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ id })));
  assert.equal(mergeSetting(shapes("a"), shapes("a", "b"), shapes("a", "c")), shapes("a", "c", "b"));
});
