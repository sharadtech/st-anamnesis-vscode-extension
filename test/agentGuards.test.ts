import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Never touch a real Claude config: test/run.js gives a throwaway HOME, and CLAUDE_CONFIG_DIR is cleared.
delete process.env.CLAUDE_CONFIG_DIR;

import {
  CURSOR_IGNORE_PATTERN,
  applyClaudeCodeGuards,
  claudeDenyRules,
  claudeSettingsPath,
  mergeClaudeDeny,
  mergeTerminalRules,
} from "../src/agentGuards";

test("claude deny rules: home-relative and absolute paths, read commands, env / printenv", () => {
  const rules = claudeDenyRules("/Users/dev");
  assert.ok(rules.includes("Read(~/.anamnesis/credentials/**)"));
  assert.ok(rules.includes("Read(//Users/dev/.anamnesis/credentials/**)"));
  assert.ok(rules.includes("Edit(//Users/dev/.anamnesis/credentials/**)"));
  assert.ok(rules.includes("Bash(cat *.anamnesis/credentials/*)"));
  assert.ok(rules.includes("Bash(env)") && rules.includes("Bash(printenv:*)"));
  assert.ok(!rules.some((r) => /source|Bash\(\.\s/.test(r)), "loading the file with `.` stays allowed");
});

test("merge into Claude settings keeps the user's rules, is idempotent, removes only ours", () => {
  const rules = claudeDenyRules("/Users/dev");
  const settings: Record<string, any> = { model: "opus", permissions: { allow: ["Bash(ls:*)"], deny: ["Bash(rm -rf:*)"] } };
  assert.equal(mergeClaudeDeny(settings, rules, true), true);
  assert.equal(mergeClaudeDeny(settings, rules, true), false, "second add changes nothing");
  assert.deepEqual(settings.permissions.allow, ["Bash(ls:*)"]);
  assert.equal(settings.permissions.deny[0], "Bash(rm -rf:*)");
  assert.equal(settings.permissions.deny.length, 1 + rules.length);
  assert.equal(mergeClaudeDeny(settings, rules, false), true);
  assert.deepEqual(settings, { model: "opus", permissions: { allow: ["Bash(ls:*)"], deny: ["Bash(rm -rf:*)"] } });
});

test("applyClaudeCodeGuards: skips without ~/.claude, writes atomically keeping mode, refuses invalid JSON", () => {
  const file = claudeSettingsPath();
  assert.ok(file.startsWith(os.homedir()), "test HOME only");
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  assert.equal(applyClaudeCodeGuards(true), "skipped", "Claude Code not used on this machine");

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: "dark" }), { mode: 0o644 });
  assert.equal(applyClaudeCodeGuards(true), "updated");
  assert.equal(applyClaudeCodeGuards(true), "unchanged");
  const written = JSON.parse(fs.readFileSync(file, "utf-8"));
  assert.equal(written.theme, "dark");
  assert.ok(written.permissions.deny.includes("Read(~/.anamnesis/credentials/**)"));
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, "file mode kept");

  assert.equal(applyClaudeCodeGuards(false), "updated");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { theme: "dark", permissions: { deny: [] } });

  fs.writeFileSync(file, "{ not json");
  assert.throws(() => applyClaudeCodeGuards(true), /not valid JSON; Anamnesis did not change it/);
  assert.equal(fs.readFileSync(file, "utf-8"), "{ not json");
});

test("VS Code terminal rules: added as false (ask first), user rules kept, removed again", () => {
  const user = { "npm test": true, rm: false };
  const added = mergeTerminalRules(user, true);
  assert.equal(added.changed, true);
  assert.equal(added.value!.printenv, false);
  assert.equal(added.value!["/^env$/"], false);
  const reader = Object.keys(added.value!).find((k) => k.includes("anamnesis"))!;
  const re = new RegExp(reader.slice(1, -1));
  assert.ok(re.test("cat ~/.anamnesis/credentials/mailing-server.env"));
  assert.ok(re.test("grep PASS /Users/dev/.anamnesis/credentials/x.env"));
  assert.ok(!re.test(". ~/.anamnesis/credentials/x.env"), "loading the file is not flagged");
  assert.equal(mergeTerminalRules(added.value, true).changed, false);
  assert.deepEqual(mergeTerminalRules(added.value, false).value, user);
  assert.equal(mergeTerminalRules(undefined, false).value, undefined);
  assert.equal(CURSOR_IGNORE_PATTERN, "**/.anamnesis/credentials/**");
});
