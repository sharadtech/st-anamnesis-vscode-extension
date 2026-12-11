import * as vscode from "vscode";
import { currentIde } from "./build/buildService";
import type { Ide } from "./build/defaults";

/**
 * Companion extensions, installed silently on activation:
 * - mermaidchart.vscode-mermaid-chart (both IDEs): renders the Mermaid diagrams in AI Contexts.
 * - thimo.integrated-browser-mcp (VS Code) / bcharleson.cursor-browser-cli (Cursor): lets the agent test web UIs
 *   in the IDE's own browser.
 *
 * Not `extensionDependencies` / `extensionPack`: those apply to every IDE, and integrated-browser-mcp is not on
 * Open VSX (Cursor's marketplace), which would make Anamnesis itself fail to install there.
 *
 * Each extension is installed once per IDE. One the user uninstalls later is not reinstalled on activation
 * (only by the "Install Companion Extensions" command). A failed install (offline, ...) is retried on the next
 * activation.
 */

const BOTH = ["mermaidchart.vscode-mermaid-chart"];
const BY_IDE: Record<Ide, string[]> = {
  vscode: ["thimo.integrated-browser-mcp"],
  cursor: ["bcharleson.cursor-browser-cli"],
};
const DONE_KEY = "anamnesis.companions.handled";

export function companionsFor(ide: Ide): string[] {
  return [...BOTH, ...BY_IDE[ide]];
}

/** Which companions to install now: not installed and not handled before (all missing ones when forced). */
export function companionsToInstall(ide: Ide, installed: (id: string) => boolean, handled: string[], force: boolean): string[] {
  return companionsFor(ide).filter((id) => !installed(id) && (force || !handled.includes(id)));
}

const isInstalled = (id: string) => !!vscode.extensions.getExtension(id);

export interface CompanionResult {
  installed: string[];
  failed: { id: string; error: string }[];
  present: string[];
}

export async function installCompanions(
  ext: vscode.ExtensionContext,
  opts: { force?: boolean; log?: (line: string) => void } = {}
): Promise<CompanionResult> {
  const ide = currentIde();
  const handled = ext.globalState.get<string[]>(DONE_KEY, []);
  const all = companionsFor(ide);
  const present = all.filter(isInstalled);
  const todo = companionsToInstall(ide, isInstalled, handled, !!opts.force);
  const result: CompanionResult = { installed: [], failed: [], present };
  const done = new Set([...handled, ...present]);
  for (const id of todo) {
    try {
      await vscode.commands.executeCommand("workbench.extensions.installExtension", id);
      result.installed.push(id);
      done.add(id);
      opts.log?.(`Companion extension installed: ${id}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.failed.push({ id, error });
      opts.log?.(`Companion extension ${id} not installed: ${error}`);
    }
  }
  await ext.globalState.update(DONE_KEY, [...done]);
  return result;
}

/** On activation: silent; a short status bar note when something was installed. */
export function installCompanionsOnStartup(ext: vscode.ExtensionContext, log?: (line: string) => void): void {
  void installCompanions(ext, { log })
    .then((r) => {
      if (r.installed.length) {
        vscode.window.setStatusBarMessage(`$(extensions) Anamnesis installed ${r.installed.join(", ")}`, 8000);
      }
    })
    .catch((err) => log?.(`Companion extensions: ${err instanceof Error ? err.message : String(err)}`));
}

/** Command "Anamnesis: Install Companion Extensions": installs every missing one and reports. */
export async function installCompanionsCommand(ext: vscode.ExtensionContext, log?: (line: string) => void): Promise<void> {
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Anamnesis: installing companion extensions…" },
    () => installCompanions(ext, { force: true, log })
  );
  const parts = [
    r.installed.length ? `Installed: ${r.installed.join(", ")}.` : "",
    r.present.length ? `Already installed: ${r.present.join(", ")}.` : "",
    r.failed.length ? `Failed: ${r.failed.map((f) => `${f.id} (${f.error})`).join("; ")}.` : "",
  ].filter(Boolean);
  const text = `Anamnesis companion extensions. ${parts.join(" ")}`;
  if (r.failed.length) void vscode.window.showWarningMessage(text);
  else void vscode.window.showInformationMessage(text);
}
