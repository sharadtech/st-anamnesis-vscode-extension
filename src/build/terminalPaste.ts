import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { bracketedPaste } from "./prompt";

/** Full path of an executable on PATH (undefined when not found). */
export function findOnPath(name: string): string | undefined {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        /* next */
      }
    }
  }
  return undefined;
}

export const isExecutable = (p: string | undefined): p is string => {
  if (!p) return false;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface CliTerminalOptions {
  name: string;
  cwd?: string;
  cliPath: string;
  args: string[];
  /** Typed into the CLI's input box as one paste, without Enter. */
  text: string;
  /** False: the CLI shows a setup / trust screen first, so the text goes to the clipboard instead. */
  paste?: boolean;
  env?: Record<string, string>;
}

/**
 * Starts an agent CLI (Claude Code, Codex) directly as a terminal process, waits until it had time to draw its
 * input box, then pastes the prompt with bracketed paste and no Enter: the user reviews it and submits.
 */
export async function openCliTerminal(o: CliTerminalOptions): Promise<vscode.Terminal> {
  const terminal = vscode.window.createTerminal({
    name: o.name,
    cwd: o.cwd || undefined,
    shellPath: o.cliPath,
    shellArgs: o.args,
    env: o.env,
    iconPath: new vscode.ThemeIcon("rocket"),
  });
  terminal.show(false);
  await terminal.processId;
  if (o.paste === false) {
    await vscode.env.clipboard.writeText(o.text);
    return terminal;
  }
  const delay = vscode.workspace.getConfiguration("anamnesis.build").get<number>("terminalPasteDelayMs", 2500);
  await sleep(Math.max(500, Math.min(30_000, delay)));
  if (terminal.exitStatus) {
    throw new Error(`${o.name} exited before the prompt could be typed in (exit code ${terminal.exitStatus.code ?? "?"}).`);
  }
  terminal.sendText(bracketedPaste(o.text), false);
  return terminal;
}

/** Last resort: put the prompt on the clipboard and say where to paste it. */
export async function clipboardFallback(where: string, prompt: string): Promise<string> {
  await vscode.env.clipboard.writeText(prompt);
  return `The prompt is on the clipboard: paste it into ${where} (⌘V / Ctrl+V) and send it.`;
}
