import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeMarkdown } from "../src/contextMerge";
// Same fixtures as st-ck-server/scripts/fixtures/merge/cases.json: both copies of the merge must agree.
import cases from "./fixtures/merge/cases.json";

const NOW = new Date("2026-12-11T00:00:00Z");

for (const c of cases as Array<{ name: string; base: string; incoming: string; removeSections?: string[]; expected: string; report: any }>) {
  test(`merge: ${c.name}`, () => {
    const r = mergeMarkdown(c.base, c.incoming, c.removeSections ?? [], NOW);
    assert.equal(r.text, c.expected);
    assert.deepEqual(
      {
        replaced: r.report.replaced,
        added: r.report.added,
        removed: r.report.removed,
        keptUnchangedCount: r.report.keptUnchangedCount,
        preambleReplaced: r.report.preambleReplaced,
        warnings: r.report.warnings.length,
      },
      c.report
    );
  });
}
