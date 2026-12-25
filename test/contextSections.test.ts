import { test } from "node:test";
import assert from "node:assert/strict";
import { contextOutline, sectionOptions, selectSections, shapeContextAnswer, shapeContextToolResult } from "../src/contextSections";

const DOC = [
  "Source path: /x",
  "",
  "# project (Anamnesis)",
  "",
  "Intro text.",
  "",
  "## Settings",
  "",
  "| Setting | Purpose |",
  "|---|---|",
  "",
  "### Build",
  "build settings",
  "",
  "## Release and publish (Jenkins)",
  "",
  "Release first.",
  "",
  "```bash",
  "# this is a shell comment, not a heading",
  "curl ...",
  "```",
  "",
  "- History: #27",
  "",
  "## Conventions",
  "Use tests.",
  "",
].join("\n");

test("sections: partial heading match, case-insensitive; code-fence comments are not headings", () => {
  const r = selectSections(DOC, ["Release and Publish"]);
  assert.deepEqual(r.matched, ["project (Anamnesis) > Release and publish (Jenkins)"]);
  assert.deepEqual(r.missing, []);
  assert.equal(
    r.context,
    "# project (Anamnesis)\n## Release and publish (Jenkins)\n\nRelease first.\n\n```bash\n# this is a shell comment, not a heading\ncurl ...\n```\n\n- History: #27"
  );
  assert.ok(!r.context.includes("Intro text"), "the parent's own text is not included, only its heading");
  assert.ok(!r.context.includes("Conventions"));
});

test("sections: exact match wins over partial; Parent > Child paths; several sections share one parent heading", () => {
  const r = selectSections(DOC, ["Settings > Build", "conventions"]);
  assert.deepEqual(r.matched, ["project (Anamnesis) > Settings > Build", "project (Anamnesis) > Conventions"]);
  assert.equal(r.context, "# project (Anamnesis)\n## Settings\n### Build\nbuild settings\n\n## Conventions\nUse tests.");
  assert.equal((r.context.match(/^# project/gm) ?? []).length, 1);
  // "Build" alone matches the Build subsection exactly (not "Release and publish" etc.).
  assert.deepEqual(selectSections(DOC, ["build"]).matched, ["project (Anamnesis) > Settings > Build"]);
});

test("sections: a subsection inside a requested section is not repeated; missing names are reported", () => {
  const r = selectSections(DOC, ["Settings", "Build", "Deployment"]);
  assert.deepEqual(r.matched, ["project (Anamnesis) > Settings"]);
  assert.deepEqual(r.missing, ["Deployment"]);
  assert.equal((r.context.match(/### Build/g) ?? []).length, 1);
});

test("outline: every heading with level and token estimate", () => {
  const o = contextOutline(DOC);
  assert.deepEqual(o.map((x) => [x.path, x.level]), [
    ["project (Anamnesis)", 1],
    ["project (Anamnesis) > Settings", 2],
    ["project (Anamnesis) > Settings > Build", 3],
    ["project (Anamnesis) > Release and publish (Jenkins)", 2],
    ["project (Anamnesis) > Conventions", 2],
  ]);
  assert.ok(o.every((x) => x.tokens > 0));
  assert.ok(o[0].tokens > o[1].tokens, "a section's size includes its subsections");
});

test("options and answer shaping", () => {
  assert.deepEqual(sectionOptions({}), { sections: undefined, outline: false, active: false });
  assert.deepEqual(sectionOptions({ sections: "Release" }), { sections: ["Release"], outline: false, active: true });
  assert.deepEqual(sectionOptions({ sections: ["", " A "], outline: "true" }), { sections: ["A"], outline: true, active: true });

  const answer = { key: "p", version: 4, tokens: 999, context: DOC };
  const part = shapeContextAnswer(answer, sectionOptions({ sections: ["release"] }));
  assert.equal(part.partial, true);
  assert.equal(part.version, 4);
  assert.ok((part.tokens as number) < (part.fullTokens as number));
  const out = shapeContextAnswer(answer, sectionOptions({ outline: true }));
  assert.equal(out.context, undefined);
  assert.ok(Array.isArray(out.outline));

  // Tool results that are not a JSON answer (not found, errors) pass through unchanged.
  const notFound = { content: [{ type: "text", text: 'No AI Context is stored for key "x".' }] };
  assert.equal(shapeContextToolResult(notFound, sectionOptions({ sections: ["a"] })), notFound);
  const err = { isError: true, content: [{ type: "text", text: "{}" }] };
  assert.equal(shapeContextToolResult(err, sectionOptions({ sections: ["a"] })), err);
});
