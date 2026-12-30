import { test } from "node:test";
import assert from "node:assert/strict";
import { bracketedPaste, buildPrompt, chatPrompt } from "../src/build/prompt";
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
  assert.deepEqual(codexArgs({}, { anamnesis: "http://127.0.0.1:17841/graph/mcp", "anamnesis-diagram": "http://127.0.0.1:17841/diagram/mcp" }), [
    "-c", 'mcp_servers.anamnesis.url="http://127.0.0.1:17841/graph/mcp"',
    "-c", 'mcp_servers.anamnesis.bearer_token_env_var="ANAMNESIS_MCP_TOKEN"',
    "-c", 'mcp_servers.anamnesis-diagram.url="http://127.0.0.1:17841/diagram/mcp"',
    "-c", 'mcp_servers.anamnesis-diagram.bearer_token_env_var="ANAMNESIS_MCP_TOKEN"',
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

// ---- Anamnesis Settings → Build defaults

import {
  chatPromptSuffix,
  modelAndEffort,
  defaultBuildPrompt,
  effectiveBuildPrompt,
  migrateStoredChoices,
  resolveHarness,
  resolveSettings,
  summarizeSettings,
} from "../src/build/defaults";
import { companionsFor, companionsToInstall } from "../src/companions";
import type { Field } from "../src/build/types";

test("default build prompt: VS Code and Cursor texts; empty setting uses the IDE default", () => {
  assert.equal(
    defaultBuildPrompt("vscode"),
    "Implement everything it describes, following its architecture, conventions and constraints. Start with a short plan, then build and test it step by step. Use Integrated Browser MCP Tool to test within VS Code Integrated browser. Ask before destructive or irreversible actions."
  );
  assert.equal(
    defaultBuildPrompt("cursor"),
    "Implement everything it describes, following its architecture, conventions and constraints. Start with a short plan, then build and test it step by step. Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser. Ask before destructive or irreversible actions."
  );
  assert.equal(effectiveBuildPrompt("  ", "cursor"), defaultBuildPrompt("cursor"));
  assert.equal(effectiveBuildPrompt(" Mine. ", "vscode"), "Mine.");
  const p = buildPrompt({ target, workspaceFolder: "/w", instructions: effectiveBuildPrompt("", "cursor") });
  assert.ok(p.endsWith("Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser. Ask before destructive or irreversible actions."));
});

test("default harness: configured if available, else the IDE's order", () => {
  assert.deepEqual(resolveHarness("auto", ["claude-code", "cursor", "codex"], "cursor"), { harness: "cursor", fallback: false });
  assert.deepEqual(resolveHarness("auto", ["claude-code", "copilot", "codex"], "vscode"), { harness: "claude-code", fallback: false });
  assert.deepEqual(resolveHarness("auto", ["copilot", "codex"], "vscode"), { harness: "copilot", fallback: false });
  assert.deepEqual(resolveHarness("codex", ["claude-code", "codex"], "vscode"), { harness: "codex", fallback: false });
  // Copilot configured (e.g. synced from VS Code) but this is Cursor.
  assert.deepEqual(resolveHarness("copilot", ["claude-code", "cursor"], "cursor"), { harness: "cursor", fallback: true });
  assert.deepEqual(resolveHarness("auto", [], "vscode"), { harness: undefined, fallback: false });
});

const fields: Field[] = [
  { id: "route", type: "select", label: "Open in", options: [{ value: "terminal", label: "Terminal (applies model, effort and mode)" }, { value: "panel", label: "Chat panel (choose…)" }], value: "terminal" },
  { id: "model", type: "select", label: "Model", options: [{ value: "", label: "Default" }, { value: "opus", label: "Opus (latest)" }], value: "" },
  { id: "customModel", type: "text", label: "Other model id", value: "" },
  { id: "ultracode", type: "checkbox", label: "Ultracode (multi-agent orchestration for large builds)", value: false },
  {
    id: "params",
    type: "params",
    label: "Model settings",
    modelField: "model",
    byModel: {
      opus: [
        { id: "effort", label: "Effort", options: [{ value: "high", label: "High" }, { value: "max", label: "Max" }], default: "high" },
        { id: "fast", label: "Fast", options: [{ value: "false", label: "Off" }, { value: "true", label: "On" }], default: "false" },
      ],
    },
    value: {},
  },
];

test("resolve settings: keeps valid stored values, falls back to field defaults, keeps the model's params only", () => {
  assert.deepEqual(resolveSettings(fields, undefined), { route: "terminal", model: "", customModel: "", ultracode: false, params: {} });
  assert.deepEqual(
    resolveSettings(fields, { route: "panel", model: "opus", ultracode: true, params: { effort: "max", fast: "maybe", context: "1m" } }),
    { route: "panel", model: "opus", customModel: "", ultracode: true, params: { effort: "max", fast: "false" } }
  );
  // A model that no longer exists falls back to the default; its parameters go with it.
  assert.deepEqual(resolveSettings(fields, { model: "gone", params: { effort: "max" } }).params, {});
  assert.equal(resolveSettings(fields, { model: "gone" }).model, "");
});

test("popup summary line", () => {
  const opts = { label: "Claude Code", fields };
  assert.equal(summarizeSettings(opts, resolveSettings(fields, {})), "Claude Code · Terminal");
  assert.equal(
    summarizeSettings(opts, resolveSettings(fields, { model: "opus", ultracode: true, params: { effort: "max" } })),
    "Claude Code · Terminal · Model: Opus · Ultracode · Effort: Max · Fast: Off"
  );
  assert.equal(summarizeSettings(opts, { ...resolveSettings(fields, { model: "opus" }), customModel: "claude-opus-5-5" }).split(" · ")[2], "Model: claude-opus-5-5");
});

test("migration from the old Build page's choices", () => {
  const stored = {
    harness: "codex",
    // The old built-in text (before the browser line): not a customisation.
    instructions:
      "Implement everything it describes, following its architecture, conventions and constraints. Start with a short plan, then build and test it step by step. Ask before destructive or irreversible actions.",
    perHarness: { codex: { settings: { model: "gpt-6", params: { effort: "high" } } }, cursor: { settings: { mode: "plan" } } },
    folders: { p: "/x" },
  };
  assert.deepEqual(migrateStoredChoices(stored, {}), {
    defaultHarness: "codex",
    codex: { model: "gpt-6", params: { effort: "high" } },
    cursor: { mode: "plan" },
  });
  // Already-set settings are not overwritten; a custom text is kept.
  assert.deepEqual(migrateStoredChoices({ ...stored, instructions: "Custom." }, { defaultHarness: true, codex: {} }), {
    defaultPrompt: "Custom.",
    cursor: { mode: "plan" },
  });
  assert.deepEqual(migrateStoredChoices(undefined, { oldInstructions: "Old setting." }), { defaultPrompt: "Old setting." });
  assert.deepEqual(migrateStoredChoices(null, {}), {});
});

test("companion extensions per IDE, installed once", () => {
  assert.deepEqual(companionsFor("vscode"), ["mermaidchart.vscode-mermaid-chart", "thimo.integrated-browser-mcp"]);
  assert.deepEqual(companionsFor("cursor"), ["mermaidchart.vscode-mermaid-chart", "bcharleson.cursor-browser-cli"]);
  const installed = (id: string) => id === "bcharleson.cursor-browser-cli";
  assert.deepEqual(companionsToInstall("cursor", installed, [], false), ["mermaidchart.vscode-mermaid-chart"]);
  // Handled before (installed, then removed by the user): not reinstalled on start, only by the command.
  assert.deepEqual(companionsToInstall("cursor", installed, ["mermaidchart.vscode-mermaid-chart"], false), []);
  assert.deepEqual(companionsToInstall("cursor", installed, ["mermaidchart.vscode-mermaid-chart"], true), ["mermaidchart.vscode-mermaid-chart"]);
});

test("chat prompt: loads that AI Context version, then the IDE's chat text only", () => {
  assert.equal(
    chatPrompt({ projectName: "zz-web-version-test", version: 7 }, chatPromptSuffix("cursor")),
    'Use Anamnesis and fetch the project context against the key = zz-web-version-test (version 7: call get_project_context with key "zz-web-version-test" and version 7).\n' +
      "Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser. Ask before destructive or irreversible actions."
  );
  assert.equal(
    chatPromptSuffix("vscode"),
    "Use Integrated Browser MCP Tool to test within VS Code Integrated browser. Ask before destructive or irreversible actions."
  );
});

test("toolbar model and effort names", () => {
  // Claude Code: model select + effort select, custom model id wins.
  const claude: Field[] = [
    { id: "model", type: "select", label: "Model", options: [{ value: "", label: "Default (your Claude Code setting)", short: "Claude Code default" }, { value: "opus", label: "Opus (latest)" }], value: "" },
    { id: "customModel", type: "text", label: "Other model id", value: "" },
    { id: "effort", type: "select", label: "Effort", options: [{ value: "", label: "Default", short: "Default" }, { value: "xhigh", label: "Extra high" }], value: "" },
  ];
  assert.deepEqual(modelAndEffort({ fields: claude }, { model: "", customModel: "", effort: "" }), { model: "Claude Code default", effort: "Default" });
  assert.deepEqual(modelAndEffort({ fields: claude }, { model: "opus", customModel: "", effort: "xhigh" }), { model: "Opus", effort: "Extra high" });
  assert.equal(modelAndEffort({ fields: claude }, { model: "opus", customModel: "claude-opus-5-5", effort: "" }).model, "claude-opus-5-5");
  // Cursor / Codex: effort is a per-model parameter ("effort" or "reasoning").
  assert.deepEqual(modelAndEffort({ fields }, resolveSettings(fields, { model: "opus", params: { effort: "max" } })), { model: "Opus", effort: "Max" });
  const reasoning: Field[] = [
    { id: "model", type: "select", label: "Model", options: [{ value: "gpt", label: "GPT-5.3 Codex" }], value: "gpt" },
    { id: "params", type: "params", label: "Model settings", modelField: "model", value: {}, byModel: { gpt: [{ id: "reasoning", label: "Reasoning", options: [{ value: "high", label: "High" }], default: "high" }] } },
  ];
  assert.deepEqual(modelAndEffort({ fields: reasoning }, resolveSettings(reasoning, {})), { model: "GPT-5.3 Codex", effort: "High" });
});
