import { test } from "node:test";
import assert from "node:assert/strict";
import { bracketedPaste, buildPrompt } from "../src/build/prompt";
import { cursorModelSwitchArg, parseCodexConfig, parseCodexModels, parseCursorCatalog } from "../src/build/catalogs";
import { claudeArgs } from "../src/build/claudeCode";
import { codexArgs } from "../src/build/codex";
import { buildAgentFile } from "../src/build/copilot";
// Trimmed copies of the real formats (Cursor 3.28 model catalog, Codex models cache).
import cursorState from "./fixtures/build/cursor-app-state.json";
import codexCache from "./fixtures/build/codex-models-cache.json";

const target = { recordId: "r1", projectName: "my-proj", version: 7, latestVersion: 9 };

test("build prompt: loads the exact version through MCP and names the project workspace", () => {
  const p = buildPrompt({ target, workspaceFolder: "/w/my-proj", instructions: "Do it." });
  assert.match(p, /fetch the project context against the key = my-proj/);
  assert.match(p, /get_project_context with key "my-proj" and version 7/);
  assert.match(p, /build it in the project workspace \/w\/my-proj\./);
  assert.ok(p.endsWith("Do it."));
  assert.ok(!p.includes("ultracode"));
  assert.ok(!p.includes("get_build_progress"), "no TODO list: no progress tracking");
});

test("build prompt: TODO list -> resume from progress and record it; ultracode; no folder", () => {
  const p = buildPrompt({
    target: { ...target, version: 9 },
    workspaceFolder: "",
    instructions: "  ",
    todos: { total: 12, completed: 5 },
    ultracode: true,
  });
  assert.match(p, /build it in this workspace\./);
  assert.match(p, /It has a TODO list \(12 items, 5 completed\)/);
  assert.match(p, /call get_build_progress \(key "my-proj", version 9\) before you start and continue from the item it reports as next/);
  assert.match(p, /update_build_progress \(key "my-proj", version 9\) to set each item to "in_progress"/);
  assert.match(p, /resumes from these statuses/);
  assert.ok(p.endsWith("\n\nultracode"));
});

test("bracketed paste", () => {
  const pasted = bracketedPaste("a\r\nb\x1b[201~c");
  assert.equal(pasted, "\x1b[200~a\nbc\x1b[201~");
});

test("cursor catalog: models with Context / Effort / Fast, agent models only, current defaults", () => {
  const c = parseCursorCatalog(cursorState);
  assert.ok(c.models.every((m) => m.id !== "no-agent-model"));
  const opus = c.models.find((m) => m.id === "claude-opus-5-5")!;
  assert.equal(opus.label, "Claude Opus 5.5");
  assert.deepEqual(opus.params.map((p) => p.id), ["context", "effort", "fast"]);
  // Defaults follow the current composer selection for that model.
  assert.deepEqual(Object.fromEntries(opus.params.map((p) => [p.id, p.default])), { context: "1m", effort: "max", fast: "false" });
  assert.deepEqual(opus.params.find((p) => p.id === "fast")!.options.map((o) => o.label), ["Off", "On"]);
  assert.equal(opus.params.find((p) => p.id === "context")!.options.find((o) => o.value === "1m")!.hint, "costs more");
  const codex = c.models.find((m) => m.id === "gpt-5.3-codex")!;
  assert.equal(codex.params.find((p) => p.id === "reasoning")!.default, "high");
  assert.deepEqual(c.current, { modelId: "claude-opus-5-5", params: { context: "1m", effort: "max", fast: "false" } });
  assert.deepEqual(parseCursorCatalog(null), { models: [], current: undefined });
});

test("cursor model switch argument keeps only parameters the model defines", () => {
  const c = parseCursorCatalog(cursorState);
  const opus = c.models.find((m) => m.id === "claude-opus-5-5");
  const arg = cursorModelSwitchArg(opus, "claude-opus-5-5", { context: "300k", effort: "bogus", fast: "true", other: "x" });
  assert.deepEqual(JSON.parse(arg.modelIdWithParams), {
    modelId: "claude-opus-5-5",
    params: [
      { id: "context", value: "300k" },
      { id: "fast", value: "true" },
    ],
  });
});

test("codex models cache and config", () => {
  const models = parseCodexModels(codexCache);
  assert.equal(models.length, 2);
  assert.ok(models[0].efforts.some((e) => e.value === "high"));
  assert.ok(models[0].defaultEffort);
  assert.deepEqual(parseCodexModels({ nope: 1 }), []);
  assert.deepEqual(
    parseCodexConfig('model = "gpt-6-astra"\nmodel_reasoning_effort = "high"\n[projects."/x"]\nmodel = "ignored"\n'),
    { model: "gpt-6-astra", effort: "high" }
  );
  assert.deepEqual(parseCodexConfig(""), {});
});

test("CLI arguments: Claude Code and Codex", () => {
  assert.deepEqual(claudeArgs({ model: "opus", effort: "max", permissionMode: "plan" }, "Build p v1"), [
    "--model", "opus", "--effort", "max", "--permission-mode", "plan", "--name", "Build p v1",
  ]);
  assert.deepEqual(claudeArgs({ model: "opus", customModel: " claude-opus-5-5 ", effort: "" }, ""), ["--model", "claude-opus-5-5"]);
  assert.deepEqual(claudeArgs({}, ""), []);
  assert.deepEqual(codexArgs({ model: "gpt-6-astra", params: { effort: "xhigh" } }), ["-m", "gpt-6-astra", "-c", 'model_reasoning_effort="xhigh"']);
  // The Anamnesis MCP gateway is added for the session only; the token comes from an env variable.
  assert.deepEqual(codexArgs({}, "http://127.0.0.1:17841/graph/mcp"), [
    "-c", 'mcp_servers.anamnesis.url="http://127.0.0.1:17841/graph/mcp"',
    "-c", 'mcp_servers.anamnesis.bearer_token_env_var="ANAMNESIS_MCP_TOKEN"',
  ]);
  assert.deepEqual(codexArgs({ model: "" }), []);
});

test("copilot build agent file carries model and reasoning effort", () => {
  const md = buildAgentFile("GPT-6 Sol (copilot)", "high");
  assert.match(md, /^---\nname: "Anamnesis Build"\n/);
  assert.match(md, /\nmodel: "GPT-6 Sol \(copilot\)"\n/);
  assert.match(md, /\nreasoning-effort: "high"\n---\n/);
  assert.ok(!buildAgentFile(undefined, "low").includes("model:"));
});

test("CLI readiness: Claude Code onboarding + folder trust, Codex folder trust", async () => {
  const { claudeCliReady, codexTrusts, folderAndAncestors } = await import("../src/build/catalogs");
  assert.deepEqual(folderAndAncestors("/a/b/c/"), ["/a/b/c", "/a/b", "/a", "/"]);
  assert.equal(claudeCliReady({}, "/w/p").ready, false);
  assert.match(claudeCliReady({}, "/w/p").reason!, /first-run/);
  const cfg = { hasCompletedOnboarding: true, projects: { "/w": { hasTrustDialogAccepted: true }, "/x": {} } };
  assert.equal(claudeCliReady(cfg, "/w/p").ready, true, "a trusted parent counts");
  assert.equal(claudeCliReady(cfg, "/x/p").ready, false);
  assert.match(claudeCliReady(cfg, "/x/p").reason!, /trust/);
  const toml = 'model = "m"\n[projects."/w/p"]\ntrust_level = "trusted"\n\n[projects."/u"]\ntrust_level = "untrusted"\n';
  assert.equal(codexTrusts(toml, "/w/p"), true);
  assert.equal(codexTrusts(toml, "/w/p/sub"), true);
  assert.equal(codexTrusts(toml, "/u/p"), false);
  assert.equal(codexTrusts(toml, "/other"), false);
  assert.equal(codexTrusts("", ""), true, "no folder: nothing to trust");
});
