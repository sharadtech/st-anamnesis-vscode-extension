import * as fs from "fs";
import * as vscode from "vscode";
import { fetchAiContextVersion } from "../api";
import { detectIde } from "../aiTools";
import { parseTodos, summarizeTodos } from "../contextTodos";
import { claudeCode } from "./claudeCode";
import { codex } from "./codex";
import { copilot } from "./copilot";
import { cursor } from "./cursor";
import {
  HARNESS_IDS,
  HARNESS_SETTING_KEY,
  Ide,
  chatPromptSuffix,
  modelAndEffort,
  defaultBuildPrompt,
  effectiveBuildPrompt,
  migrateStoredChoices,
  resolveHarness,
  resolveSettings,
  summarizeSettings,
} from "./defaults";
import { HarnessAdapter, HarnessContext, bool } from "./harness";
import { buildPrompt, chatPrompt } from "./prompt";
import type { BuildResult, BuildTarget, HarnessId, HarnessOptions, HarnessSettings } from "./types";

/**
 * BUILD: the defaults come from Anamnesis Settings → Build (anamnesis.build.*); the popup in the AI Context
 * preview only asks for the Project Workspace. START opens the default harness with the prompt typed in.
 */

export const ADAPTERS: HarnessAdapter[] = [claudeCode, cursor, copilot, codex];
/** Global state: Project Workspace last used per AI Context project name (+ the old popup's choices). */
const CHOICES_KEY = "anamnesis.build.choices";
const MIGRATED_KEY = "anamnesis.build.settingsMigrated";

interface StoredChoices {
  folders?: Record<string, string>;
  [k: string]: unknown;
}

export const isDirectory = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function currentIde(): Ide {
  return detectIde().kind === "cursor" ? "cursor" : "vscode";
}

export async function harnessContext(ext: vscode.ExtensionContext): Promise<HarnessContext> {
  return { extension: ext, ide: currentIde(), commands: new Set(await vscode.commands.getCommands(true)) };
}

/** Availability, fields and defaults of every harness in this IDE. */
export async function loadHarnessOptions(ctx: HarnessContext): Promise<HarnessOptions[]> {
  return Promise.all(
    ADAPTERS.map((a) =>
      a.options(ctx).catch(
        (err): HarnessOptions => ({
          id: a.id,
          label: a.id,
          summary: "",
          available: false,
          reason: err instanceof Error ? err.message : String(err),
          fields: [],
          notes: [],
        })
      )
    )
  );
}

const config = () => vscode.workspace.getConfiguration("anamnesis.build");

export interface BuildDefaults {
  /** "auto" or a harness id. */
  defaultHarness: string;
  /** Raw setting ("" = IDE default). */
  defaultPrompt: string;
  perHarness: Partial<Record<HarnessId, unknown>>;
}

export function readBuildDefaults(): BuildDefaults {
  const c = config();
  return {
    defaultHarness: c.get<string>("defaultHarness", "auto") || "auto",
    defaultPrompt: c.get<string>("defaultPrompt", "") ?? "",
    perHarness: Object.fromEntries(HARNESS_IDS.map((h) => [h, c.get(HARNESS_SETTING_KEY[h])])),
  };
}

export async function writeBuildDefaults(
  values: { defaultHarness?: string; defaultPrompt?: string; perHarness?: Partial<Record<HarnessId, HarnessSettings>> },
  target = vscode.ConfigurationTarget.Global
): Promise<void> {
  const c = config();
  if (values.defaultHarness !== undefined) {
    const h = values.defaultHarness;
    await c.update("defaultHarness", HARNESS_IDS.includes(h as HarnessId) ? h : "auto", target);
  }
  if (values.defaultPrompt !== undefined) {
    const ide = currentIde();
    const p = values.defaultPrompt.trim();
    // The IDE default is stored as "" so it follows future changes of the built-in text.
    await c.update("defaultPrompt", p === defaultBuildPrompt(ide) ? "" : p, target);
  }
  for (const [h, s] of Object.entries(values.perHarness ?? {})) {
    const key = HARNESS_SETTING_KEY[h as HarnessId];
    if (key) await c.update(key, s, target);
  }
}

/** Once: move the old popup's choices and anamnesis.build.defaultInstructions into anamnesis.build.*. */
export async function migrateBuildSettings(ext: vscode.ExtensionContext): Promise<void> {
  if (ext.globalState.get<boolean>(MIGRATED_KEY)) return;
  try {
    const c = config();
    const has = (key: string) => {
      const i = c.inspect(key);
      return i?.globalValue !== undefined || i?.workspaceValue !== undefined;
    };
    const updates = migrateStoredChoices(ext.globalState.get(CHOICES_KEY), {
      defaultHarness: has("defaultHarness"),
      defaultPrompt: has("defaultPrompt"),
      oldInstructions: c.inspect<string>("defaultInstructions")?.globalValue,
      ...Object.fromEntries(HARNESS_IDS.map((h) => [h, has(HARNESS_SETTING_KEY[h]) ? {} : undefined])),
    });
    for (const [key, value] of Object.entries(updates)) await c.update(key, value, vscode.ConfigurationTarget.Global);
    if (c.inspect("defaultInstructions")?.globalValue !== undefined) {
      await c.update("defaultInstructions", undefined, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
    }
    await ext.globalState.update(MIGRATED_KEY, true);
  } catch {
    /* retried on the next start */
  }
}

/** What the BUILD popup shows for one AI Context version. */
export interface BuildPlan {
  target: BuildTarget;
  harness?: HarnessId;
  /** "Claude Code · Terminal · Model: Opus …" */
  summary: string;
  /** Why nothing can be built, or a note (e.g. the default harness is not available here). */
  note?: string;
  folder: string;
  todos?: { total: number; completed: number };
}

interface ResolvedBuild {
  ctx: HarnessContext;
  adapter?: HarnessAdapter;
  options?: HarnessOptions;
  settings: HarnessSettings;
  note?: string;
}

async function resolveBuild(ext: vscode.ExtensionContext): Promise<ResolvedBuild> {
  const ctx = await harnessContext(ext);
  const all = await loadHarnessOptions(ctx);
  const d = readBuildDefaults();
  const available = all.filter((o) => o.available).map((o) => o.id);
  const { harness, fallback } = resolveHarness(d.defaultHarness, available, ctx.ide);
  if (!harness) {
    return {
      ctx,
      settings: {},
      note: "None of Claude Code, Cursor, GitHub Copilot or Codex is available in this IDE. Install one of them to build.",
    };
  }
  const options = all.find((o) => o.id === harness)!;
  const wanted = all.find((o) => o.id === d.defaultHarness);
  return {
    ctx,
    adapter: ADAPTERS.find((a) => a.id === harness),
    options,
    settings: resolveSettings(options.fields, d.perHarness[harness]),
    note: fallback ? `${wanted?.label ?? d.defaultHarness} is not available here (${wanted?.reason ?? "not installed"}), so ${options.label} is used.` : undefined,
  };
}

function guessFolder(ext: vscode.ExtensionContext, projectName: string): string {
  const stored = ext.globalState.get<StoredChoices>(CHOICES_KEY, {});
  const remembered = stored.folders?.[projectName];
  if (remembered && isDirectory(remembered)) return remembered;
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({ path: f.uri.fsPath, name: f.name.toLowerCase() }));
  const wanted = projectName.toLowerCase();
  return (
    folders.find((f) => f.name === wanted)?.path ??
    folders.find((f) => wanted.includes(f.name) || f.name.includes(wanted))?.path ??
    folders[0]?.path ??
    ""
  );
}

async function todosOf(target: BuildTarget): Promise<{ total: number; completed: number } | undefined> {
  try {
    const v = await fetchAiContextVersion(target.recordId, target.version);
    const sum = summarizeTodos(parseTodos(v.context));
    return sum.total ? { total: sum.total, completed: sum.completed } : undefined;
  } catch {
    return undefined;
  }
}

export async function planBuild(ext: vscode.ExtensionContext, target: BuildTarget): Promise<BuildPlan> {
  const [r, todos] = await Promise.all([resolveBuild(ext), todosOf(target)]);
  return {
    target,
    harness: r.options?.id,
    summary: r.options ? summarizeSettings(r.options, r.settings) : "",
    note: r.note,
    folder: guessFolder(ext, target.projectName),
    todos,
  };
}

export async function browseFolder(target: BuildTarget, current: string): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: "Use as Project Workspace",
    title: `Project workspace for ${target.projectName}`,
    defaultUri: current && isDirectory(current) ? vscode.Uri.file(current) : vscode.workspace.workspaceFolders?.[0]?.uri,
  });
  return picked?.[0]?.fsPath;
}

/** START: opens the default harness with its default settings and the prompt typed in (not sent). */
export async function startBuild(ext: vscode.ExtensionContext, target: BuildTarget, folderInput: string): Promise<BuildResult> {
  const folder = folderInput.trim();
  if (folder && !isDirectory(folder)) throw new Error(`Project workspace "${folder}" is not a folder.`);
  const [r, todos] = await Promise.all([resolveBuild(ext), todosOf(target)]);
  if (!r.adapter || !r.options) throw new Error(r.note ?? "No harness is available.");
  const d = readBuildDefaults();
  const instructions = effectiveBuildPrompt(d.defaultPrompt, r.ctx.ide);
  const prompt = buildPrompt({
    target,
    workspaceFolder: folder,
    instructions,
    todos,
    ultracode: r.adapter.id === "claude-code" && bool(r.settings.ultracode),
  });
  const stored = ext.globalState.get<StoredChoices>(CHOICES_KEY, {});
  if (folder) await ext.globalState.update(CHOICES_KEY, { ...stored, folders: { ...(stored.folders ?? {}), [target.projectName]: folder } });
  return r.adapter.open({ target, harness: r.adapter.id, settings: r.settings, workspaceFolder: folder, instructions, prompt }, r.ctx);
}

/** AI Context toolbar: the harness, model and effort that Build and Chat use. */
export interface ToolbarDefaults {
  harness?: string;
  model: string;
  effort: string;
  /** Why Build / Chat can't run, or that the configured harness isn't available here. */
  note?: string;
}

export async function toolbarDefaults(ext: vscode.ExtensionContext): Promise<ToolbarDefaults> {
  const r = await resolveBuild(ext);
  if (!r.options) return { model: "", effort: "", note: r.note };
  return { harness: r.options.label, ...modelAndEffort(r.options, r.settings), note: r.note };
}

/**
 * Chat button: opens the default harness, like Build, with only the AI Context to load and the IDE's chat
 * text typed in. Runs in the Project Workspace last used for this project (or the matching workspace folder).
 */
export async function startChat(ext: vscode.ExtensionContext, target: BuildTarget): Promise<BuildResult> {
  const r = await resolveBuild(ext);
  if (!r.adapter || !r.options) throw new Error(r.note ?? "No harness is available.");
  const folder = guessFolder(ext, target.projectName);
  const prompt = chatPrompt(target, chatPromptSuffix(r.ctx.ide));
  return r.adapter.open(
    { kind: "chat", target, harness: r.adapter.id, settings: r.settings, workspaceFolder: folder, instructions: "", prompt },
    r.ctx
  );
}
