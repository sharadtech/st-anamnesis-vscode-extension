import type { FieldOption, ModelParam } from "./types";

/**
 * Parsers for the model catalogs of Cursor and Codex (no vscode / fs here, so they are unit tested).
 * Both formats are internal to those products and may change: parse defensively and return [] when unsure.
 */

// ---------------------------------------------------------------- Cursor

export interface CursorModel {
  id: string;
  label: string;
  params: ModelParam[];
  supportsPlanMode: boolean;
}

export interface CursorCatalog {
  models: CursorModel[];
  /** The model and parameters currently selected for Cursor's chat (composer). */
  current?: { modelId: string; params: Record<string, string> };
}

const stripHtml = (s: unknown) => String(s ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();

const EFFORT_IDS = new Set(["effort", "reasoning_effort", "reasoning"]);

function paramDefault(id: string, options: FieldOption[]): string {
  const has = (v: string) => options.some((o) => o.value === v);
  if (EFFORT_IDS.has(id) && has("high")) return "high";
  if (id === "thinking" && has("true")) return "true";
  if (id === "fast" && has("false")) return "false";
  return options[0]?.value ?? "";
}

function parseParams(defs: unknown): ModelParam[] {
  if (!Array.isArray(defs)) return [];
  const out: ModelParam[] = [];
  for (const d of defs as any[]) {
    const id = typeof d?.id === "string" ? d.id : "";
    const type = d?.parameterType ?? {};
    const raw = type.enumParameter?.values ?? type.booleanParameter?.values;
    if (!id || !Array.isArray(raw) || !raw.length) continue;
    const isBool = !!type.booleanParameter;
    const options: FieldOption[] = raw
      .filter((v: any) => typeof v?.value === "string")
      .map((v: any) => ({
        value: v.value,
        label: isBool ? (v.value === "true" ? "On" : "Off") : stripHtml(v.displayName) || v.value,
        ...(v.increasesModelCost ? { hint: "costs more" } : {}),
      }));
    if (!options.length) continue;
    out.push({
      id,
      label: stripHtml(d.name) || id,
      options,
      default: paramDefault(id, options),
      ...(d.markdownTooltip ? { help: stripHtml(d.markdownTooltip) } : {}),
    });
  }
  return out;
}

/** Parses Cursor's persisted application state (the `...persistentStorage.applicationUser` JSON). */
export function parseCursorCatalog(appState: unknown): CursorCatalog {
  const s = (appState ?? {}) as any;
  const raw: any[] = Array.isArray(s.availableDefaultModels2) ? s.availableDefaultModels2 : [];
  const models: CursorModel[] = raw
    .filter((m) => typeof m?.name === "string" && m.supportsAgent !== false)
    .map((m) => ({
      id: m.name,
      label: stripHtml(m.clientDisplayName) || m.name,
      params: parseParams(m.parameterDefinitions),
      supportsPlanMode: m.supportsPlanMode !== false,
    }));
  const sel = s.aiSettings?.modelConfig?.composer?.selectedModels?.[0];
  const current =
    sel && typeof sel.modelId === "string"
      ? {
          modelId: sel.modelId,
          params: Object.fromEntries(
            (Array.isArray(sel.parameters) ? sel.parameters : [])
              .filter((p: any) => typeof p?.id === "string" && typeof p?.value === "string")
              .map((p: any) => [p.id, p.value])
          ),
        }
      : undefined;
  // Current selections become the defaults of that model's parameters.
  if (current) {
    const m = models.find((x) => x.id === current.modelId);
    for (const p of m?.params ?? []) {
      const v = current.params[p.id];
      if (v !== undefined && p.options.some((o) => o.value === v)) p.default = v;
    }
  }
  return { models, current };
}

/** Argument for `cursorai.action.switchToModelSlug`. Only parameters the model defines are sent. */
export function cursorModelSwitchArg(model: CursorModel | undefined, modelId: string, params: Record<string, string>) {
  const allowed = model ? new Map(model.params.map((p) => [p.id, new Set(p.options.map((o) => o.value))])) : undefined;
  const list = Object.entries(params)
    .filter(([id, value]) => typeof value === "string" && value !== "" && (!allowed || allowed.get(id)?.has(value)))
    .map(([id, value]) => ({ id, value }));
  return { modelIdWithParams: JSON.stringify({ modelId, params: list }) };
}

// ---------------------------------------------------------------- Codex

export interface CodexModel {
  id: string;
  label: string;
  efforts: FieldOption[];
  defaultEffort?: string;
}

/** Parses ~/.codex/models_cache.json (a list, or { models: [...] }). */
export function parseCodexModels(json: unknown): CodexModel[] {
  const list: any[] = Array.isArray(json) ? json : Array.isArray((json as any)?.models) ? (json as any).models : [];
  return list
    .filter((m) => typeof m?.slug === "string")
    .map((m) => ({
      id: m.slug,
      label: String(m.display_name || m.slug),
      efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
        .filter((l: any) => typeof l?.effort === "string")
        .map((l: any) => ({ value: l.effort, label: l.effort, ...(l.description ? { hint: String(l.description) } : {}) })),
      ...(typeof m.default_reasoning_level === "string" ? { defaultEffort: m.default_reasoning_level } : {}),
    }));
}

/** Top-level `model` and `model_reasoning_effort` of ~/.codex/config.toml (before the first [table]). */
export function parseCodexConfig(toml: string): { model?: string; effort?: string } {
  const top = String(toml ?? "").split(/^\s*\[/m)[0];
  const get = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m").exec(top)?.[1];
  const model = get("model");
  const effort = get("model_reasoning_effort");
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

// ---------------------------------------------------------------- CLI first-run / folder trust

/** The folder and its ancestors, nearest first ("/a/b/c" -> ["/a/b/c", "/a/b", "/a", "/"]). */
export function folderAndAncestors(folder: string): string[] {
  const out: string[] = [];
  let cur = folder.replace(/[\\/]+$/, "") || "/";
  for (;;) {
    out.push(cur);
    const idx = Math.max(cur.lastIndexOf("/"), cur.lastIndexOf("\\"));
    if (idx <= 0) {
      if (cur !== "/" && cur.startsWith("/")) out.push("/");
      break;
    }
    cur = cur.slice(0, idx);
  }
  return out;
}

/**
 * Whether the Claude Code CLI starts straight at its input box in `folder`: first-run setup done
 * (`hasCompletedOnboarding` in ~/.claude.json) and the folder (or a parent) trusted.
 */
export function claudeCliReady(claudeJson: unknown, folder: string): { ready: boolean; reason?: string } {
  const d = (claudeJson ?? {}) as any;
  if (d.hasCompletedOnboarding !== true) return { ready: false, reason: "first-run setup (theme, sign-in)" };
  if (!folder) return { ready: true };
  const projects = d.projects ?? {};
  const trusted = folderAndAncestors(folder).some((f) => projects[f]?.hasTrustDialogAccepted === true);
  return trusted ? { ready: true } : { ready: false, reason: "the question whether to trust this folder" };
}

/** Whether Codex trusts `folder` (or a parent): `[projects."<path>"] trust_level = "trusted"` in config.toml. */
export function codexTrusts(toml: string, folder: string): boolean {
  if (!folder) return true;
  const trusted = new Set<string>();
  const re = /^\s*\[projects\."([^"]+)"\]\s*$([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/gm;
  for (let m = re.exec(String(toml ?? "")); m; m = re.exec(String(toml ?? ""))) {
    if (/^\s*trust_level\s*=\s*"trusted"/m.test(m[2])) trusted.add(m[1].replace(/[\\/]+$/, ""));
  }
  return folderAndAncestors(folder).some((f) => trusted.has(f));
}
