import * as vscode from "vscode";
import type { BuildRequest, BuildResult, HarnessId, HarnessOptions } from "./types";

/** One agent harness the BUILD popup can open (Claude Code, Cursor, Copilot, Codex). */
export interface HarnessAdapter {
  id: HarnessId;
  /** Availability, settings fields and defaults for the popup. */
  options(ctx: HarnessContext): Promise<HarnessOptions>;
  /** Opens a new chat with the settings applied and the prompt typed in (not sent). */
  open(req: BuildRequest, ctx: HarnessContext): Promise<BuildResult>;
}

export interface HarnessContext {
  extension: vscode.ExtensionContext;
  /** "cursor" when running inside Cursor. */
  ide: "cursor" | "vscode";
  /** Command ids registered in this window (to check internal commands exist). */
  commands: Set<string>;
}

export const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
export const bool = (v: unknown): boolean => v === true || v === "true";
export const record = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
