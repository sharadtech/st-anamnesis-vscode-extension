import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claudeCliReady } from "./catalogs";
import * as vscode from "vscode";
import { HarnessAdapter, HarnessContext, str } from "./harness";
import { clipboardFallback, findOnPath, isExecutable, openCliTerminal } from "./terminalPaste";
import type { BuildRequest, HarnessOptions, HarnessSettings } from "./types";

/**
 * Claude Code.
 * - Terminal (default): the CLI bundled in the Claude Code extension (or `claude` on PATH) with
 *   --model / --effort / --permission-mode, prompt pasted without Enter. Applies every setting exactly.
 * - Chat panel: `<ide>://anthropic.claude-code/open?prompt=…` opens a new session with the prompt typed in.
 *   The link cannot choose model or effort; Claude Code's panel uses its own picker.
 */

const EXTENSION_ID = "anthropic.claude-code";

export const CLAUDE_MODELS = [
  { value: "", label: "Default (your Claude Code setting)", short: "Claude Code default" },
  { value: "opus", label: "Opus (latest)" },
  { value: "sonnet", label: "Sonnet (latest)" },
  { value: "fable", label: "Fable (latest)" },
  { value: "haiku", label: "Haiku (latest)" },
];

export const CLAUDE_EFFORTS = [
  { value: "", label: "Default", short: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

export function claudeCli(): string | undefined {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  if (ext) {
    const bundled = path.join(ext.extensionPath, "resources", "native-binary", process.platform === "win32" ? "claude.exe" : "claude");
    if (isExecutable(bundled)) return bundled;
  }
  return findOnPath("claude");
}

/** ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json). */
function readClaudeJson(): unknown {
  const dir = process.env.CLAUDE_CONFIG_DIR || os.homedir();
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf-8"));
  } catch {
    return undefined;
  }
}

/** CLI arguments for the terminal route (exported for tests). */
export function claudeArgs(s: HarnessSettings, sessionName: string): string[] {
  const model = str(s.customModel).trim() || str(s.model);
  const args: string[] = [];
  if (model) args.push("--model", model);
  if (str(s.effort)) args.push("--effort", str(s.effort));
  if (str(s.permissionMode)) args.push("--permission-mode", str(s.permissionMode));
  if (sessionName) args.push("--name", sessionName);
  return args;
}

export const claudeCode: HarnessAdapter = {
  id: "claude-code",

  async options(_ctx: HarnessContext): Promise<HarnessOptions> {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    const cli = claudeCli();
    const routes = [
      ...(cli ? [{ value: "terminal", label: "Terminal (applies model, effort and mode)" }] : []),
      ...(ext ? [{ value: "panel", label: "Chat panel (choose model and effort in the panel)" }] : []),
    ];
    return {
      id: "claude-code",
      label: "Claude Code",
      summary: "New Claude Code session with your model, effort and Ultracode choice; the prompt is typed in, you press Enter.",
      available: routes.length > 0,
      ...(routes.length ? {} : { reason: "Install the Claude Code extension (or the claude CLI)." }),
      fields: [
        { id: "route", type: "select", label: "Open in", options: routes, value: routes[0]?.value ?? "terminal" },
        { id: "model", type: "select", label: "Model", options: CLAUDE_MODELS, value: "" },
        {
          id: "customModel",
          type: "text",
          label: "Other model id",
          value: "",
          placeholder: "e.g. claude-opus-5-5 (overrides Model)",
        },
        { id: "effort", type: "select", label: "Effort", options: CLAUDE_EFFORTS, value: "" },
        {
          id: "permissionMode",
          type: "select",
          label: "Start in",
          options: [
            { value: "", label: "Default permission mode" },
            { value: "plan", label: "Plan mode (plan first, then build)" },
            { value: "acceptEdits", label: "Accept edits" },
            { value: "auto", label: "Auto" },
          ],
          value: "",
        },
        {
          id: "ultracode",
          type: "checkbox",
          label: "Ultracode (multi-agent orchestration for large builds)",
          value: false,
          help: "Adds the ultracode keyword to the prompt. Uses many more tokens.",
        },
      ],
      notes: [
        "Terminal: a new terminal runs Claude Code with these settings and the prompt is typed into its input box.",
        ...((readClaudeJson() as any)?.hasCompletedOnboarding === true
          ? []
          : ["The Claude Code terminal has not been used on this machine yet: it first asks for a theme and may ask you to sign in. The prompt then goes to the clipboard to paste."]),
        "Chat panel: model, effort and start mode can't be set by a link; choose them in the panel before you send.",
      ],
    };
  },

  async open(req: BuildRequest, _ctx: HarnessContext) {
    const s = req.settings;
    const name = `${req.target.projectName} v${req.target.version}`;
    if (str(s.route) === "panel") {
      const uri = vscode.Uri.from({
        scheme: vscode.env.uriScheme,
        authority: EXTENSION_ID,
        path: "/open",
        query: `prompt=${encodeURIComponent(req.prompt)}`,
      });
      const ok = await vscode.env.openExternal(uri);
      if (!ok) {
        await vscode.commands.executeCommand("claude-vscode.editor.open");
        return { message: await clipboardFallback("the new Claude Code session", req.prompt), clipboard: true };
      }
      const picked = [str(s.customModel) || str(s.model), str(s.effort)].filter(Boolean);
      return {
        message:
          `Opened a new Claude Code session for "${name}" with the prompt typed in.` +
          (picked.length ? ` Choose ${picked.join(" / ")} in the panel's model menu before you send.` : ""),
      };
    }
    const cli = claudeCli();
    if (!cli) throw new Error("The Claude Code CLI was not found (install the Claude Code extension).");
    const readiness = claudeCliReady(readClaudeJson(), req.workspaceFolder);
    await openCliTerminal({
      name: `Claude Code · ${name}`,
      cwd: req.workspaceFolder,
      cliPath: cli,
      args: claudeArgs(s, `${req.kind === "chat" ? "Chat" : "Build"} ${name}`),
      text: req.prompt,
      paste: readiness.ready,
    });
    if (!readiness.ready) {
      return {
        message: `Claude Code opened in a terminal for "${name}" with your settings, but first shows ${readiness.reason}. Answer it, then paste the prompt from the clipboard (⌘V / Ctrl+V) and press Enter.`,
        clipboard: true,
      };
    }
    return { message: `Claude Code is open in a terminal for "${name}" with the prompt typed in. Review it and press Enter.` };
  },
};
