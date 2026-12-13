import { test } from "node:test";
import assert from "node:assert/strict";
import { MERMAID_RENDER_JS, renderMarkdown } from "../src/aiContextPanel";
import { splitFrontMatter } from "../src/markdownTasks";

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

test("checklists render as task rows with status, next item, section counts and a progress card", () => {
  const md = [
    "# Plan",
    "",
    "## Phase 0",
    "- [x] scaffold with `npm init`",
    "- [~] cart API",
    "- [ ] checkout",
    "",
    "## Phase 1",
    "- [ ] orders",
    "- [-] legacy import",
    "  - [ ] nested follow-up",
  ].join("\n");
  const { html } = renderMarkdown(md);
  assert.equal(count(html, /<li class="task /g), 6);
  assert.match(html, /<li class="task completed"><span class="ts ts-completed"[^>]*><\/span><span class="tt">scaffold with <code>npm init<\/code><\/span><\/li>/);
  assert.match(html, /<li class="task cancelled">/);
  // The in-progress item is the one a build continues from (same rule as get_build_progress).
  assert.match(html, /<li class="task in_progress next">.*cart API.*Next<\/span><\/li>/);
  assert.equal(count(html, /next-badge/g), 1);
  assert.ok(!html.includes("[x]") && !html.includes("[ ]"), "no raw boxes");
  // Nested item is indented.
  assert.match(html, /<li class="task pending" style="margin-left:1.4em">.*nested follow-up/);
  // Section chips: Plan 1/6 (both phases), Phase 0 1/3, Phase 1 0/3.
  assert.match(html, /<h2 class="sec has-tasks" data-level="2"><button class="sec-toggle"[^>]*>▾<\/button><span>Plan<\/span><span class="sec-chip"[^>]*>1\/6<\/span>/);
  assert.match(html, /<span>Phase 0<\/span><span class="sec-chip"[^>]*>1\/3<\/span>/);
  assert.match(html, /<span>Phase 1<\/span><span class="sec-chip"[^>]*>0\/3<\/span>/);
  // Overall card with filters at the top.
  assert.ok(html.startsWith('<section class="plan-card"'));
  assert.match(html, /<span class="plan-name">Plan progress<\/span><span class="plan-count">1 of 6 completed · 1 in progress · 1 cancelled<\/span>/);
  assert.match(html, /data-filter="open">Open<\/button>/);
});

test("plan front-matter becomes a plan card (name, overview, its todos); the YAML is not shown as text", () => {
  const md = [
    "---",
    'name: Credentials without plaintext',
    'overview: "Write an env file; return no <values>."',
    "todos:",
    "  - id: export",
    '    content: "Export to ~/.anamnesis/credentials"',
    "    status: completed",
    "  - id: guards",
    "    content: Guards",
    "    status: pending",
    "---",
    "",
    "# Body",
    "Text.",
  ].join("\n");
  const fm = splitFrontMatter(md);
  assert.equal(fm.name, "Credentials without plaintext");
  assert.equal(fm.overview, "Write an env file; return no <values>.");
  const { html } = renderMarkdown(md);
  assert.match(html, /<span class="plan-name">Credentials without plaintext<\/span><span class="plan-count">1 of 2 completed<\/span>/);
  assert.match(html, /<div class="plan-overview">Write an env file; return no &lt;values&gt;\.<\/div>/);
  assert.match(html, /<li class="task pending next">.*Guards/);
  assert.ok(!/<p>[^<]*todos:/.test(html), "front-matter is not rendered as a paragraph");
  assert.ok(!html.includes("<hr>"), "the --- fences are not horizontal rules");
  assert.match(html, /<details class="fm"><summary>Front matter<\/summary>/);
  assert.match(html, /<h2 class="sec" data-level="2"><span>Body<\/span><\/h2>/);
});

test("documents without TODOs are unchanged in shape; code and mermaid blocks keep their checkboxes as text", () => {
  const { html } = renderMarkdown("## Title\n\n- a\n- b\n\n```md\n- [ ] not a task\n```\n\n~~~\n- [x] nor this\n~~~\n");
  assert.ok(!html.includes("plan-card"));
  assert.ok(!html.includes('class="task'));
  assert.match(html, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(html, /<pre><code class="language-md">- \[ \] not a task<\/code><\/pre>/);
  assert.match(html, /<pre><code>- \[x\] nor this<\/code><\/pre>/);
  // A plain list followed directly by tasks: tasks are not swallowed as plain bullets.
  const mixed = renderMarkdown("- plain\n- [ ] task").html;
  assert.match(mixed, /<ul><li>plain<\/li><\/ul>\n<ul class="tasks"><li class="task pending next">/);
});

test("task text is escaped (no HTML injection)", () => {
  const { html } = renderMarkdown('- [ ] <img src=x onerror="alert(1)"> **bold**');
  assert.ok(!html.includes("<img"));
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; <strong>bold<\/strong>/);
});

test("mermaid: parsed before drawing; errors shown in place, leftovers removed", () => {
  assert.match(MERMAID_RENDER_JS, /await window\.mermaid\.parse\(src\)/);
  assert.match(MERMAID_RENDER_JS, /el\.replaceWith\(box\)/);
  assert.match(MERMAID_RENDER_JS, /body > div\[id\^="danm"\]/);
  assert.match(MERMAID_RENDER_JS, /split\("\\n"\)/, "the webview gets a real \\n escape");
  const { html, hasMermaid } = renderMarkdown("```mermaid\nsequenceDiagram\n  A->>B: one#59; two\n```");
  assert.equal(hasMermaid, true);
  assert.match(html, /<div class="mermaid">sequenceDiagram\n  A-&gt;&gt;B: one#59; two<\/div>/);
});

test("page find bar is injected in the preview script (no IDE find widget)", async () => {
  const { PAGE_FIND_JS, PAGE_FIND_CSS } = await import("../src/pageFind");
  assert.ok(!PAGE_FIND_JS.includes("`") && !PAGE_FIND_JS.includes("${"), "plain JS, safe inside the webview template");
  assert.match(PAGE_FIND_JS, /window\.anamnesisFind = \{ open: open, close: close, refresh: refresh \}/);
  assert.match(PAGE_FIND_JS, /CSS\.highlights\.set\("anm-find"/);
  assert.match(PAGE_FIND_CSS, /::highlight\(anm-find-current\)/);
  new Function(PAGE_FIND_JS); // parses
});
