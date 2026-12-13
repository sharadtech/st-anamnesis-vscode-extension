import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

/**
 * Guards that stop agents from reading the credential env files in ~/.anamnesis/credentials (see
 * credentialsExport.ts). Written by Install MCP & Skill and on activation, removed by Remove AI Tools.
 * Our entries are exact strings, so they can be removed again without touching the user's own rules.
 *
 * - Claude Code: `permissions.deny` in ~/.claude/settings.json. Read/Edit deny blocks the Read tool,
 *   Grep/Glob (best effort) and file commands Claude Code recognises; Bash rules block cat/head/… of the
 *   folder, bare `env` and `printenv`. Loading the file with `. file` inside a command stays allowed
 *   (checked with Claude Code 2.1.346).
 * - VS Code (Copilot agent): `chat.tools.terminal.autoApprove` entries set to false, so the agent must ask
 *   before running commands that read the folder, `env` or `printenv`.
 * - Cursor: `cursor.general.globalCursorIgnoreList` (acts like a .cursorignore in every workspace; whether
 *   it covers files outside the workspace is not documented, so this is best effort).
 *
 * These stop accidental reads, not an agent determined to get around them (e.g. `python -c`).
 */

const READ_COMMANDS = ["cat", "head", "tail", "less", "more", "grep", "cp"];

/** Claude Code deny rules for this machine (exported for tests). */
export function claudeDenyRules(home = os.homedir()): string[] {
  const rules = ["Read(~/.anamnesis/credentials/**)", "Edit(~/.anamnesis/credentials/**)"];
  if (home.startsWith("/")) {
    // `//path` = absolute path; agents often write the expanded home path.
    const abs = `/${path.posix.join(home, ".anamnesis", "credentials")}/**`;
    rules.push(`Read(${abs})`, `Edit(${abs})`);
  }
  rules.push(...READ_COMMANDS.map((c) => `Bash(${c} *.anamnesis/credentials/*)`), "Bash(env)", "Bash(printenv:*)");
  return rules;
}

/** VS Code terminal rules: false = the agent must ask before running it. */
export const VSCODE_TERMINAL_RULES: Record<string, false> = {
  "/^(cat|head|tail|less|more|grep|cp|od|xxd|strings)\\b.*\\.anamnesis\\/credentials/": false,
  "/^env$/": false,
  printenv: false,
};

export const CURSOR_IGNORE_PATTERN = "**/.anamnesis/credentials/**";

/** Adds or removes our entries in a Claude Code settings object. Returns whether it changed. */
export function mergeClaudeDeny(settings: Record<string, any>, rules: string[], add: boolean): boolean {
  const perms = settings.permissions && typeof settings.permissions === "object" ? settings.permissions : undefined;
  const deny: unknown[] = Array.isArray(perms?.deny) ? perms.deny : [];
  if (add) {
    const missing = rules.filter((r) => !deny.includes(r));
    if (!missing.length) return false;
    settings.permissions = { ...(perms ?? {}), deny: [...deny, ...missing] };
    return true;
  }
  const kept = deny.filter((r) => !(typeof r === "string" && rules.includes(r)));
  if (kept.length === deny.length) return false;
  settings.permissions = { ...perms, deny: kept };
  return true;
}

/** Adds or removes our entries in VS Code's `chat.tools.terminal.autoApprove` value (returns the new value). */
export function mergeTerminalRules(
  current: Record<string, unknown> | undefined,
  add: boolean
): { value: Record<string, unknown> | undefined; changed: boolean } {
  const value: Record<string, unknown> = { ...(current ?? {}) };
  let changed = false;
  for (const [k, v] of Object.entries(VSCODE_TERMINAL_RULES)) {
    if (add && value[k] !== v) {
      value[k] = v;
      changed = true;
    } else if (!add && value[k] === v) {
      delete value[k];
      changed = true;
    }
  }
  return { value: Object.keys(value).length ? value : undefined, changed };
}

export function claudeSettingsPath(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
}

/**
 * Claude Code user settings: add (only if Claude Code is used on this machine) or remove our deny rules.
 * Refuses to touch a settings file that is not valid JSON.
 */
export function applyClaudeCodeGuards(add: boolean): "updated" | "unchanged" | "skipped" {
  const file = claudeSettingsPath();
  const exists = fs.existsSync(file);
  if (add && !exists && !fs.existsSync(path.dirname(file))) return "skipped";
  if (!add && !exists) return "unchanged";
  let settings: Record<string, any> = {};
  let mode = 0o600;
  if (exists) {
    const raw = fs.readFileSync(file, "utf-8");
    try {
      settings = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      throw new Error(`${file} is not valid JSON; Anamnesis did not change it.`);
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error(`${file} is not a JSON object; Anamnesis did not change it.`);
    }
    mode = fs.statSync(file).mode & 0o777;
  }
  if (!mergeClaudeDeny(settings, claudeDenyRules(), add)) return "unchanged";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { encoding: "utf-8", mode });
  fs.renameSync(tmp, file);
  return "updated";
}

/** VS Code: terminal approval rules. Cursor: global ignore list. Only for the IDE running this code. */
export async function applyIdeGuards(ide: "cursor" | "vscode", add: boolean): Promise<"updated" | "unchanged"> {
  if (ide === "cursor") {
    const cfg = vscode.workspace.getConfiguration("cursor.general");
    const list = cfg.inspect<string[]>("globalCursorIgnoreList")?.globalValue ?? [];
    const has = list.includes(CURSOR_IGNORE_PATTERN);
    if (add === has) return "unchanged";
    const next = add ? [...list, CURSOR_IGNORE_PATTERN] : list.filter((p) => p !== CURSOR_IGNORE_PATTERN);
    await cfg.update("globalCursorIgnoreList", next.length ? next : undefined, vscode.ConfigurationTarget.Global);
    return "updated";
  }
  const cfg = vscode.workspace.getConfiguration("chat.tools.terminal");
  const current = cfg.inspect<Record<string, unknown>>("autoApprove")?.globalValue;
  const { value, changed } = mergeTerminalRules(current, add);
  if (!changed) return "unchanged";
  await cfg.update("autoApprove", value, vscode.ConfigurationTarget.Global);
  return "updated";
}
