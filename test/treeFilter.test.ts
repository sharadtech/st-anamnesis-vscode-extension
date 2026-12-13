import { test } from "node:test";
import assert from "node:assert/strict";
import { TreeFilter } from "../src/treeFilter";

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
