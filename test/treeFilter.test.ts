import { test } from "node:test";
import assert from "node:assert/strict";
import { TreeFilter } from "../src/treeFilter";
import { AiContextProvider, AiContextRecordTreeItem } from "../src/extension";
import * as local from "../src/localStore";

const memento = () => {
  const m = new Map<string, unknown>();
  return { get: (k: string, d?: unknown) => (m.has(k) ? m.get(k) : d), update: async (k: string, v: unknown) => void m.set(k, v), keys: () => [...m.keys()] } as any;
};

test("Filter button: focuses the view, then opens the IDE's find box inside it (list.find)", async () => {
  const calls: unknown[][] = [];
  (globalThis as any).__anamnesisExec = async (...a: unknown[]) => void calls.push(a);
  let boxes = 0;
  (globalThis as any).__anamnesisInputBox = () => (boxes++, { show() {}, hide() {}, dispose() {}, onDidChangeValue() {}, onDidAccept() {}, onDidHide() {} });
  const f = new TreeFilter(memento(), "aiContext", "AI Context records", () => {});
  f.attach({} as any, "anamnesis.aiContext");
  await f.find();
  assert.deepEqual(calls.filter((c) => c[0] !== "setContext"), [["anamnesis.aiContext.focus"], ["list.find"]]);
  assert.equal(boxes, 0, "no input box in the middle of the window");
});

test("Filter button falls back to the Saved Filter input box when list.find is not available", async () => {
  (globalThis as any).__anamnesisExec = async (cmd: string) => {
    if (cmd === "list.find") throw new Error("command 'list.find' not found");
  };
  let boxes = 0;
  (globalThis as any).__anamnesisInputBox = () => (boxes++, { show() {}, hide() {}, dispose() {}, onDidChangeValue() {}, onDidAccept() {}, onDidHide() {} });
  const f = new TreeFilter(memento(), "projects", "knowledge graphs", () => {});
  f.attach({} as any, "anamnesis.projects");
  await f.find();
  assert.equal(boxes, 1);
});

test("Saved filter still matches every word in name or details", () => {
  (globalThis as any).__anamnesisExec = async () => undefined;
  const f = new TreeFilter(memento(), "credentials", "credential sets", () => {});
  f.set("mail prod");
  assert.equal(f.matches("MAILING-SERVER", "prod smtp"), true);
  assert.equal(f.matches("MAILING-SERVER", "stage"), false);
});

test("AI Context rows are plain, so the IDE's find box can hide them; the history opens one row", async () => {
  (globalThis as any).__anamnesisExec = async () => undefined;
  for (const projectName of ["ALPHA", "BETA", "GAMMA"]) local.saveAiContextVersioned({ projectName, context: "# One", mode: "replace", source: "ide" } as any);
  const filter = new TreeFilter(memento(), "aiContext", "AI Context records", () => {});
  const provider = new AiContextProvider(filter);
  const rows = async () => (await provider.getChildren()) as AiContextRecordTreeItem[];
  const states = async () => Object.fromEntries((await rows()).map((r) => [r.projectName, r.collapsibleState]));
  assert.deepEqual(await states(), { ALPHA: 0, BETA: 0, GAMMA: 0 });

  const beta = (await rows()).find((r) => r.projectName === "BETA")!;
  const opened = provider.setHistoryOpen(beta, true);
  assert.notEqual(opened.id, beta.id, "a new id, or the IDE keeps the row as it was");
  assert.ok((await rows()).some((r) => r.id === opened.id), "the row that is revealed is in the list");
  assert.deepEqual(await states(), { ALPHA: 0, BETA: 2, GAMMA: 0 }, "stays open when the list is refreshed");
  assert.deepEqual((await provider.getChildren(beta)).map((v) => v.label), ["v1 (latest)"]);
  provider.setHistoryOpen(beta, false);
  assert.deepEqual(await states(), { ALPHA: 0, BETA: 0, GAMMA: 0 }, "closed: a plain row again");

  filter.set("bet v1");
  assert.deepEqual((await rows()).map((r) => r.projectName), ["BETA"], "the Saved Filter also reads the details");
});
