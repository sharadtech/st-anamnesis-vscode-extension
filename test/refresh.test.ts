import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshIntervalMs, shouldAutoRefresh, structureKey } from "../src/markdownTasks";

const S = (total: number, completed: number, inProgress: number, pending: number) => ({ total, completed, inProgress, pending });
const base = { visible: true, intervalSeconds: 10, watchUntil: 0, now: 1_000 };

test("auto-refresh only while visible, on, and the plan is being built (or right after START)", () => {
  assert.equal(shouldAutoRefresh({ ...base, summary: S(5, 0, 1, 4) }), true, "an item in progress");
  assert.equal(shouldAutoRefresh({ ...base, summary: S(5, 2, 0, 3) }), true, "some done, some pending");
  assert.equal(shouldAutoRefresh({ ...base, summary: S(5, 0, 0, 5) }), false, "not started");
  assert.equal(shouldAutoRefresh({ ...base, summary: S(5, 0, 0, 5), watchUntil: 2_000 }), true, "START pressed recently");
  assert.equal(shouldAutoRefresh({ ...base, summary: S(5, 4, 0, 0), watchUntil: 2_000 }), false, "all completed / cancelled: stop");
  assert.equal(shouldAutoRefresh({ ...base, summary: S(0, 0, 0, 0) }), false, "no TODOs");
  assert.equal(shouldAutoRefresh({ ...base, summary: S(0, 0, 0, 0), watchUntil: 2_000 }), true, "no TODOs yet, but just started");
  assert.equal(shouldAutoRefresh({ ...base, visible: false, summary: S(5, 0, 1, 4) }), false, "hidden panel");
  assert.equal(shouldAutoRefresh({ ...base, intervalSeconds: 0, summary: S(5, 0, 1, 4) }), false, "setting 0 = off");
});

test("refresh interval: 0 off, minimum 5 s, maximum 600 s", () => {
  assert.equal(refreshIntervalMs(10), 10_000);
  assert.equal(refreshIntervalMs(0), 0);
  assert.equal(refreshIntervalMs(undefined), 0);
  assert.equal(refreshIntervalMs(2), 5_000);
  assert.equal(refreshIntervalMs(9999), 600_000);
});

test("structure key ignores task statuses only (so the preview can patch rows instead of re-rendering)", () => {
  const a = "---\ntodos:\n  - id: x\n    content: X\n    status: pending\n---\n# T\n- [ ] one\n  - [~] two\n1. [x] three\n```\n- [x] in code\n```";
  const b = "---\ntodos:\n  - id: x\n    content: X\n    status: completed\n---\n# T\n- [x] one\n  - [-] two\n1. [ ] three\n```\n- [x] in code\n```";
  assert.equal(structureKey(a), structureKey(b));
  assert.notEqual(structureKey(a), structureKey(a.replace("one", "uno")), "wording changes are structural");
  assert.notEqual(structureKey(a), structureKey(a + "\n- [ ] four"), "a new task is structural");
});
