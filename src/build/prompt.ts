import type { BuildTarget } from "./types";

export interface PromptInput {
  target: BuildTarget;
  /** Project workspace folder the agent should build in ("" = the current workspace). */
  workspaceFolder: string;
  /** The "Default Prompt for BUILDING Project" (see defaults.ts), added after the fixed part. */
  instructions: string;
  /** TODO items in that AI Context version (see contextTodos.ts); progress tracking is asked for when > 0. */
  todos?: { total: number; completed: number };
  /** Claude Code: add the `ultracode` keyword (multi-agent orchestration). */
  ultracode?: boolean;
}

/**
 * The prompt typed into the harness. The agent loads the exact AI Context version through the Anamnesis MCP
 * tools (registered by Install MCP & Skill; passed on the command line for Codex). When the AI Context has a
 * TODO list, the agent records progress in it (get_build_progress / update_build_progress), so an interrupted
 * build resumes where it stopped.
 */
export function buildPrompt(p: PromptInput): string {
  const t = p.target;
  const where = p.workspaceFolder ? ` in the project workspace ${p.workspaceFolder}` : " in this workspace";
  const lines: string[] = [fetchContextLine(t), `Treat that AI Context as the specification and build it${where}.`];
  const todos = p.todos;
  if (todos && todos.total > 0) {
    const versionArg = t.version ? `, version ${t.version}` : "";
    lines.push(
      `It has a TODO list (${todos.total} item${todos.total === 1 ? "" : "s"}, ${todos.completed} completed). Track the build in it: ` +
        `call get_build_progress (key "${t.projectName}"${versionArg}) before you start and continue from the item it reports as next; ` +
        "completed items are already done, so do not redo them. " +
        `Call update_build_progress (key "${t.projectName}"${versionArg}) to set each item to "in_progress" when you start it and to "completed" as soon as it is implemented and tested. ` +
        "If the build stops, the next run resumes from these statuses."
    );
  }
  const extra = (p.instructions ?? "").trim();
  if (extra) lines.push(extra);
  if (p.ultracode) lines.push("ultracode");
  return lines.join("\n\n");
}

/** First line of the Build and Chat prompts: load that exact AI Context version through Anamnesis MCP. */
export function fetchContextLine(t: Pick<BuildTarget, "projectName" | "version">): string {
  return (
    `Use Anamnesis and fetch the project context against the key = ${t.projectName}` +
    (t.version ? ` (version ${t.version}: call get_project_context with key "${t.projectName}" and version ${t.version}).` : ".")
  );
}

/** Chat button: load the AI Context, then the IDE's chat text (see defaults.ts chatPromptSuffix). */
export function chatPrompt(target: Pick<BuildTarget, "projectName" | "version">, suffix: string): string {
  return [fetchContextLine(target), suffix.trim()].filter(Boolean).join("\n");
}

/**
 * Bracketed paste (ESC[200~ … ESC[201~): terminal apps insert the text into their input box as one paste,
 * so line breaks do not submit it. Any paste markers inside the text are removed.
 */
export function bracketedPaste(text: string): string {
  const clean = text.replace(/\x1b\[20[01]~/g, "").replace(/\r\n/g, "\n");
  return `\x1b[200~${clean}\x1b[201~`;
}
