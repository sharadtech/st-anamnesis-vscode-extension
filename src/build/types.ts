/**
 * BUILD (AI Context preview): shared types for the harness adapters, Anamnesis Settings → Build and the popup.
 * Kept free of `vscode` imports so the prompt builder and parsers can be unit tested.
 */

export type HarnessId = "claude-code" | "cursor" | "copilot" | "codex";

export interface FieldOption {
  value: string;
  label: string;
  /** Extra hint shown in the option (e.g. "costs more"). */
  hint?: string;
  /** Short name for the AI Context toolbar (e.g. "Claude Code default" for an empty model). */
  short?: string;
}

/** A setting in the popup. `select` / `checkbox` / `text`; `params` = per-model parameter selects. */
export type Field =
  | { id: string; type: "select"; label: string; options: FieldOption[]; value: string; help?: string }
  | { id: string; type: "checkbox"; label: string; value: boolean; help?: string }
  | { id: string; type: "text"; label: string; value: string; placeholder?: string; help?: string }
  | {
      id: string;
      type: "params";
      label: string;
      /** Field id of the model select these parameters belong to. */
      modelField: string;
      byModel: Record<string, ModelParam[]>;
      /** Selected values (param id -> value), for the initially selected model. */
      value: Record<string, string>;
      help?: string;
    };

export interface ModelParam {
  id: string;
  label: string;
  options: FieldOption[];
  default: string;
  help?: string;
}

export interface HarnessOptions {
  id: HarnessId;
  label: string;
  /** Short line under the title, e.g. "Opens a terminal with exact model and effort". */
  summary: string;
  available: boolean;
  /** Why it is not available (shown on a disabled card). */
  reason?: string;
  fields: Field[];
  /** Notes shown under the settings (what can't be applied automatically, ...). */
  notes: string[];
}

/** Values chosen in the popup for one harness (field id -> value). */
export type HarnessSettings = Record<string, string | boolean | Record<string, string>>;

export interface BuildTarget {
  recordId: string;
  projectName: string;
  version: number;
  latestVersion: number;
}

export interface BuildRequest {
  /** "chat": the Chat button (AI Context loaded, no build instructions). Default "build". */
  kind?: "build" | "chat";
  target: BuildTarget;
  harness: HarnessId;
  settings: HarnessSettings;
  workspaceFolder: string;
  instructions: string;
  /** The final prompt typed into the harness. */
  prompt: string;
}

export interface BuildResult {
  /** What happened, shown as a notification. */
  message: string;
  /** True when the prompt was put on the clipboard as a fallback. */
  clipboard?: boolean;
}
