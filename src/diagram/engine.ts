import * as fs from "fs";
import * as path from "path";
import type * as Engine from "./engineTypes";

/**
 * The diagram application in dist/diagram-app: its page for the IDE tab (app/) and its engine (engine/engine.cjs), which
 * reads, changes, checks and draws diagrams without a window. The engine is loaded when it is needed first.
 */

/** Checked by scripts/fetch-diagram-app.mjs too, so another number cannot come into a release. */
const ENGINE_API = 1;

let extensionFolder = "";
let loaded: typeof Engine | undefined;

/** Call once on activation. */
export function setExtensionFolder(folder: string): void {
  extensionFolder = folder;
  loaded = undefined;
}

export const inExtension = (...parts: string[]): string => path.join(extensionFolder, ...parts);
export const appFolder = (): string => inExtension("dist", "diagram-app", "app");

export function engine(): typeof Engine {
  if (!loaded) {
    const file = inExtension("dist", "diagram-app", "engine", "engine.cjs");
    if (!fs.existsSync(file)) throw new Error("The diagram application is missing in this installation of the extension.");
    const found = require(file) as typeof Engine;
    if (found.ENGINE_API !== ENGINE_API) throw new Error(`This version of the diagram application does not fit the extension (${found.ENGINE_API}, not ${ENGINE_API}).`);
    loaded = found;
  }
  return loaded;
}

/** Version of the bundled diagram application, without loading it. */
export function diagramAppVersion(): string | undefined {
  try {
    return String(JSON.parse(fs.readFileSync(inExtension("dist", "diagram-app", "manifest.json"), "utf-8")).version);
  } catch {
    return undefined;
  }
}

/** The text for the user or an agent, with the lines that an `EngineError` names. */
export function explain(err: unknown): string {
  const problems = (err as { problems?: Engine.EngineProblem[] } | undefined)?.problems;
  if (Array.isArray(problems) && problems.length) return problems.map((p) => engine().describeProblem(p)).join("\n");
  return err instanceof Error ? err.message : String(err);
}
