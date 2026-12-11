import type { BuildTarget, ContextSource } from "./types";

/** Default "what to do" text (setting anamnesis.build.defaultInstructions overrides it). */
export const DEFAULT_BUILD_INSTRUCTIONS =
  "Implement everything it describes, following its architecture, conventions and constraints. " +
  "Start with a short plan, then build and test it step by step. Ask before destructive or irreversible actions.";

export interface PromptInput {
  target: BuildTarget;
  contextSource: ContextSource;
  /** Workspace folder the agent should build in. */
  workspaceFolder: string;
  instructions: string;
  /** Path of the AI Context file (contextSource "file"). */
  contextFile?: string;
  /** Claude Code: add the `ultracode` keyword (multi-agent orchestration). */
  ultracode?: boolean;
}

const versionLabel = (t: BuildTarget) =>
  t.version && t.version === t.latestVersion ? `version ${t.version}, the latest` : t.version ? `version ${t.version}` : "the latest version";

/**
 * The prompt typed into the harness. With "mcp" the agent loads the exact version through the Anamnesis MCP
 * tools (registered by Install MCP & Skill); with "file" it reads a Markdown file written by the extension.
 */
export function buildPrompt(p: PromptInput): string {
  const where = p.workspaceFolder ? ` in the workspace folder ${p.workspaceFolder}` : " in this workspace";
  const lines: string[] = [];
  if (p.contextSource === "file") {
    lines.push(
      `Read the Anamnesis AI Context for "${p.target.projectName}" (${versionLabel(p.target)}) from the file ${p.contextFile ?? "<file>"}.`
    );
  } else {
    lines.push(
      `Use Anamnesis and fetch the project context against the key = ${p.target.projectName}` +
        (p.target.version ? ` (version ${p.target.version}: call get_project_context with key "${p.target.projectName}" and version ${p.target.version}).` : ".")
    );
  }
  lines.push(`Treat that AI Context as the specification and build it${where}.`);
  const extra = (p.instructions ?? "").trim();
  if (extra) lines.push(extra);
  if (p.ultracode) lines.push("ultracode");
  return lines.join("\n\n");
}

/** File name for a context file: "<project>-v<N>.md" with unsafe characters replaced. */
export function contextFileName(t: BuildTarget): string {
  const base = t.projectName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "ai-context";
  return `${base}-v${t.version || "latest"}.md`;
}

/**
 * Bracketed paste (ESC[200~ … ESC[201~): terminal apps insert the text into their input box as one paste,
 * so line breaks do not submit it. Any paste markers inside the text are removed.
 */
export function bracketedPaste(text: string): string {
  const clean = text.replace(/\x1b\[20[01]~/g, "").replace(/\r\n/g, "\n");
  return `\x1b[200~${clean}\x1b[201~`;
}
