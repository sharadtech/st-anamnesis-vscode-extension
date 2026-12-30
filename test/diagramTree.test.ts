/** The sidebar list of diagrams: projects with their diagrams. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDiagram } from "../src/diagram/localDiagrams";
import { DiagramProjectTreeItem, DiagramsProvider } from "../src/diagram/diagramsView";
import { TreeFilter } from "../src/treeFilter";

const memento = () => ({ get: (_key: string, fallback?: unknown) => fallback, update: async () => undefined, keys: () => [] }) as any;
const document = JSON.stringify({ document: { pages: [{ nodes: { a: {} }, connectors: {} }] } });

test("projects hold their diagrams, and the filter reads both names and the details", async () => {
  (globalThis as any).__anamnesisExec = async () => undefined;
  const filter = new TreeFilter(memento(), "aiDiagrams", "diagrams", () => {});
  const view: any = {};
  filter.attach(view, "anamnesis.aiDiagrams");
  const provider = new DiagramsProvider(filter);
  assert.equal((await provider.getChildren())[0].label, "No diagrams yet");

  for (const [projectName, name] of [["Shop", "Login"], ["shop", "Architecture"], ["Bank", "Login"]]) createDiagram({ projectName, name, document, source: "ide" });
  const tree = async () => {
    const roots = await provider.getChildren();
    return Promise.all(roots.map(async (root) => [root.label, root.description, (await provider.getChildren(root)).map(({ label }) => label)]));
  };
  assert.deepEqual((await tree()).map(([label, , diagrams]) => [String(label).toLowerCase(), diagrams]), [["bank", ["Login"]], ["shop", ["Architecture", "Login"]]]);
  assert.deepEqual((await tree()).map(([, description]) => description), ["1 diagram", "2 diagrams"]);

  const [bank] = provider.projects;
  assert.equal(bank.collapsibleState, 2, "open from the start, so all diagrams are seen");
  assert.equal(provider.getParent(bank.diagrams[0]), bank);
  assert.equal(bank.contextValue, "diagramProject");

  filter.set("bank");
  assert.deepEqual((await tree()).map(([label]) => label), ["Bank"], "the name of a project shows all of its diagrams");
  assert.equal(view.description, '"bank" · 1 of 3');
  assert.notEqual(provider.projects[0].id, bank.id, "a project that was closed opens for what is found in it");
  filter.set("login");
  assert.deepEqual((await tree()).map(([, , diagrams]) => diagrams), [["Login"], ["Login"]]);
  filter.set("shop archi 1 page");
  assert.deepEqual((await tree()).map(([, , diagrams]) => diagrams), [["Architecture"]]);
  filter.set("nothing like it");
  const [none] = await provider.getChildren();
  assert.equal(none instanceof DiagramProjectTreeItem, false);
  assert.equal(none.label, 'No diagrams match "nothing like it"');
});
