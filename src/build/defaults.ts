import type { Field, HarnessId, HarnessOptions, HarnessSettings } from "./types";

/**
 * BUILD defaults (Anamnesis Settings → Build): which harness BUILD uses, each harness's settings and the
 * "Default Prompt for BUILDING Project". Kept free of `vscode` imports so it can be unit tested.
 *
 * Stored in the IDE's settings (anamnesis.build.*). VS Code and Cursor have separate settings, so each IDE
 * keeps its own defaults.
 */

export type Ide = "cursor" | "vscode";

export const HARNESS_IDS: HarnessId[] = ["claude-code", "cursor", "copilot", "codex"];

/** Setting key (under anamnesis.build) holding each harness's settings object. */
export const HARNESS_SETTING_KEY: Record<HarnessId, string> = {
  "claude-code": "claudeCode",
  cursor: "cursor",
  copilot: "copilot",
  codex: "codex",
};

const PROMPT_START = "Implement everything it describes, following its architecture, conventions and constraints. ";
const PROMPT_PLAN = "Start with a short plan, then build and test it step by step. ";
const PROMPT_END = "Ask before destructive or irreversible actions.";
/** Line asking the agent to test web UIs in the IDE's own browser (Build and Chat prompts). */
const BROWSER_LINE: Record<Ide, string> = {
  cursor: "Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser. ",
  vscode: "Use Integrated Browser MCP Tool to test within VS Code Integrated browser. ",
};
/** Built-in text before the browser line was added (treated as "not customised" when migrating). */
const LEGACY_DEFAULT_PROMPT = PROMPT_START + PROMPT_PLAN + PROMPT_END;

/** "Default Prompt for BUILDING Project" when the setting is empty: names the IDE's browser testing tool. */
export function defaultBuildPrompt(ide: Ide): string {
  return PROMPT_START + PROMPT_PLAN + BROWSER_LINE[ide] + PROMPT_END;
}

/** Second line of the Chat button's prompt (no build instructions). */
export function chatPromptSuffix(ide: Ide): string {
  return BROWSER_LINE[ide] + PROMPT_END;
}

/** The prompt text to use: the setting, or the IDE default when it is empty. */
export function effectiveBuildPrompt(setting: string | undefined, ide: Ide): string {
  return (setting ?? "").trim() || defaultBuildPrompt(ide);
}

/** Harness tried first when the default harness is "auto". */
export function autoHarnessOrder(ide: Ide): HarnessId[] {
  return ide === "cursor" ? ["cursor", "claude-code", "codex", "copilot"] : ["claude-code", "copilot", "codex", "cursor"];
}

/**
 * The harness BUILD uses: the configured one if it is available here, otherwise the first available one in
 * the IDE's order. `fallback` is true when a configured harness was not available.
 */
export function resolveHarness(
  configured: string | undefined,
  available: HarnessId[],
  ide: Ide
): { harness?: HarnessId; fallback: boolean } {
  const wanted = HARNESS_IDS.includes(configured as HarnessId) ? (configured as HarnessId) : undefined;
  if (wanted && available.includes(wanted)) return { harness: wanted, fallback: false };
  const harness = autoHarnessOrder(ide).find((h) => available.includes(h));
  return { harness, fallback: !!wanted };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Settings for one harness: stored values that are still valid (the model still exists, the option is still
 * offered), otherwise the field's default. Per-model parameters keep only the chosen model's parameters.
 */
export function resolveSettings(fields: Field[], stored: unknown): HarnessSettings {
  const st = isObject(stored) ? stored : {};
  const out: HarnessSettings = {};
  for (const f of fields) {
    const s = st[f.id];
    if (f.type === "select") out[f.id] = typeof s === "string" && f.options.some((o) => o.value === s) ? s : f.value;
    else if (f.type === "checkbox") out[f.id] = typeof s === "boolean" ? s : f.value;
    else if (f.type === "text") out[f.id] = typeof s === "string" ? s : f.value;
  }
  for (const f of fields) {
    if (f.type !== "params") continue;
    const model = String(out[f.modelField] ?? "");
    const given = isObject(st[f.id]) ? (st[f.id] as Record<string, unknown>) : {};
    const params: Record<string, string> = {};
    for (const p of f.byModel[model] ?? []) {
      const v = given[p.id];
      params[p.id] = typeof v === "string" && p.options.some((o) => o.value === v) ? v : p.default;
    }
    out[f.id] = params;
  }
  return out;
}

/** Parameter ids that hold a model's reasoning effort (Cursor: "effort" or "reasoning"; Codex: "effort"). */
const EFFORT_PARAMS = ["effort", "reasoning"];

/** Model and effort names for the AI Context toolbar ("Claude Opus 5.5", "Max"). */
export function modelAndEffort(opts: Pick<HarnessOptions, "fields">, settings: HarnessSettings): { model: string; effort: string } {
  const name = (o: { label: string; short?: string } | undefined, fallback: string) => o?.short ?? (o ? short(o.label) : fallback);
  let model = "Default";
  let effort = "Default";
  const custom = String(settings.customModel ?? "").trim();
  for (const f of opts.fields) {
    const v = settings[f.id];
    if (f.type === "select" && f.id === "model") {
      model = custom || name(f.options.find((o) => o.value === v), String(v || "Default"));
    } else if (f.type === "select" && f.id === "effort") {
      effort = name(f.options.find((o) => o.value === v), String(v || "Default"));
    } else if (f.type === "params") {
      const p = (f.byModel[String(settings[f.modelField] ?? "")] ?? []).find((x) => EFFORT_PARAMS.includes(x.id));
      const pv = isObject(v) ? v[p?.id ?? ""] : undefined;
      if (p && typeof pv === "string") effort = name(p.options.find((o) => o.value === pv), pv);
    }
  }
  return { model, effort };
}

/** "Terminal (applies model…)" -> "Terminal". */
const short = (label: string) => label.replace(/\s*\([^)]*\)\s*$/, "").trim();

/** Fields shown as a bare value in the summary (no "Label:"). */
const BARE = new Set(["route", "mode"]);

/** One line for the BUILD popup, e.g. "Claude Code · Terminal · Model: Opus · Effort: High · Ultracode". */
export function summarizeSettings(opts: Pick<HarnessOptions, "label" | "fields">, settings: HarnessSettings): string {
  const parts: string[] = [opts.label];
  const custom = opts.fields.find((f) => f.id === "customModel");
  const customValue = custom ? String(settings.customModel ?? "").trim() : "";
  for (const f of opts.fields) {
    const v = settings[f.id];
    if (f.type === "select") {
      if (f.id === "model" && customValue) {
        parts.push(`Model: ${customValue}`);
        continue;
      }
      if (typeof v !== "string" || v === "") continue;
      const label = short(f.options.find((o) => o.value === v)?.label ?? v);
      parts.push(BARE.has(f.id) ? label : `${f.label}: ${label}`);
    } else if (f.type === "checkbox") {
      if (v === true) parts.push(short(f.label));
    } else if (f.type === "params") {
      const model = String(settings[f.modelField] ?? "");
      const values = isObject(v) ? v : {};
      for (const p of f.byModel[model] ?? []) {
        const pv = values[p.id];
        if (typeof pv !== "string") continue;
        parts.push(`${p.label}: ${p.options.find((o) => o.value === pv)?.label ?? pv}`);
      }
    }
  }
  return parts.join(" · ");
}

/**
 * Settings from the old BUILD popup (global state "anamnesis.build.choices") moved to anamnesis.build.*:
 * returns the values to write (only for settings the user has not set yet).
 */
export function migrateStoredChoices(
  stored: unknown,
  existing: { defaultHarness?: unknown; defaultPrompt?: unknown; oldInstructions?: unknown } & Partial<Record<HarnessId, unknown>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const st = isObject(stored) ? stored : {};
  if (!existing.defaultHarness && typeof st.harness === "string" && HARNESS_IDS.includes(st.harness as HarnessId)) {
    out.defaultHarness = st.harness;
  }
  const prompt = typeof existing.oldInstructions === "string" && existing.oldInstructions.trim()
    ? existing.oldInstructions
    : typeof st.instructions === "string" && st.instructions.trim()
      ? st.instructions
      : "";
  // The old built-in text is the VS Code default now: leave the setting empty so each IDE uses its own default.
  const builtIn = [defaultBuildPrompt("vscode"), defaultBuildPrompt("cursor"), LEGACY_DEFAULT_PROMPT];
  if (!existing.defaultPrompt && prompt.trim() && !builtIn.includes(prompt.trim())) out.defaultPrompt = prompt.trim();
  const per = isObject(st.perHarness) ? st.perHarness : {};
  for (const h of HARNESS_IDS) {
    const settings = isObject(per[h]) && isObject((per[h] as Record<string, unknown>).settings) ? (per[h] as { settings: object }).settings : undefined;
    if (settings && !isObject(existing[h])) out[HARNESS_SETTING_KEY[h]] = settings;
  }
  return out;
}
