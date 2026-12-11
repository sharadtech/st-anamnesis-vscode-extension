import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTodoStatuses, parseTodos, summarizeTodos } from "../src/contextTodos";
// Same fixtures as st-ck-server/scripts/fixtures/todos/cases.json: both copies must agree.
import cases from "./fixtures/todos/cases.json";

for (const c of cases as any[]) {
  test(`todos: ${c.name}`, () => {
    const before = parseTodos(c.text).map((i) => [i.id, i.status, i.text]);
    const r = applyTodoStatuses(c.text, c.updates);
    const s = summarizeTodos(parseTodos(r.text));
    assert.deepEqual(
      { before, text: r.text, changed: r.changed, unchanged: r.unchanged, notFound: r.notFound, summary: { ...s, next: s.next?.id ?? null } },
      c.expected
    );
  });
}
