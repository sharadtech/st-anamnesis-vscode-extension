import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { CodexModel, codexTrusts, parseCodexConfig, parseCodexModels } from "./catalogs";
import { HarnessAdapter, HarnessContext, record, str } from "./harness";
import { findOnPath, isExecutable, openCliTerminal } from "./terminalPaste";
import { getCredentialsMcpInfo } from "../credentialsMcpServer";
import type { BuildRequest, HarnessOptions, HarnessSettings, ModelParam } from "./types";

/**
 * OpenAI Codex.
 * - Terminal (default): the CLI bundled in the Codex extension (openai.chatgpt, bin/<platform>/codex) or
 *   `codex` on PATH, with -m <model> and -c model_reasoning_effort=<level>; prompt pasted without Enter.
 * - The Anamnesis MCP server (this IDE's local gateway) is added for that session only with -c overrides and a
 *   bearer token in an environment variable, so the agent loads the AI Context through MCP like the other
 *   harnesses; ~/.codex/config.toml is not changed.
 * - The Codex sidebar is not offered: it can't take a prompt, model, effort or MCP server from outside.
 * Models and their reasoning levels come from ~/.codex/models_cache.json, defaults from ~/.codex/config.toml.
 */

const EXTENSION_ID = "openai.chatgpt";
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

export function codexCli(): string | undefined {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  if (ext) {
    const binDir = path.join(ext.extensionPath, "bin");
    try {
      for (const d of fs.readdirSync(binDir)) {
        const p = path.join(binDir, d, process.platform === "win32" ? "codex.exe" : "codex");
        if (isExecutable(p)) return p;
      }
    } catch {
      /* no bin folder */
    }
  }
  return findOnPath("codex");
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

function codexModels(): { models: CodexModel[]; model?: string; effort?: string } {
  const models = parseCodexModels(readJson(path.join(codexHome(), "models_cache.json")));
  let config: { model?: string; effort?: string } = {};
  try {
    config = parseCodexConfig(fs.readFileSync(path.join(codexHome(), "config.toml"), "utf-8"));
  } catch {
    /* no config */
  }
  return { models, ...config };
}

export const CODEX_MCP_TOKEN_ENV = "ANAMNESIS_MCP_TOKEN";

/** CLI arguments (exported for tests). `servers`: addresses of the Anamnesis gateway to add for this session, by name. */
export function codexArgs(s: HarnessSettings, servers: Record<string, string> = {}): string[] {
  const args: string[] = [];
  for (const [name, url] of Object.entries(servers)) {
    args.push(
      "-c",
      `mcp_servers.${name}.url=${JSON.stringify(url)}`,
      "-c",
      `mcp_servers.${name}.bearer_token_env_var=${JSON.stringify(CODEX_MCP_TOKEN_ENV)}`
    );
  }
  const model = str(s.model);
  const effort = record(s.params).effort;
  if (model) args.push("-m", model);
  if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
  return args;
}

export const codex: HarnessAdapter = {
  id: "codex",

  async options(_ctx: HarnessContext): Promise<HarnessOptions> {
    const cli = codexCli();
    const { models, model, effort } = codexModels();
    const byModel: Record<string, ModelParam[]> = Object.fromEntries(
      models.map((m) => [
        m.id,
        m.efforts.length
          ? [
              {
                id: "effort",
                label: "Reasoning effort",
                options: m.efforts,
                default: m.id === model && effort && m.efforts.some((e) => e.value === effort) ? effort : m.defaultEffort ?? m.efforts[0].value,
              },
            ]
          : [],
      ])
    );
    return {
      id: "codex",
      label: "Codex",
      summary: "New Codex session with your model and reasoning effort; the prompt is typed in.",
      available: !!cli,
      ...(cli ? {} : { reason: "Install the Codex extension (or the codex CLI)." }),
      fields: [
        {
          id: "model",
          type: "select",
          label: "Model",
          options: models.length
            ? models.map((m) => ({ value: m.id, label: m.label + (m.id === model ? " (your default)" : "") }))
            : [{ value: "", label: "Codex default", short: "Codex default" }],
          value: model && models.some((m) => m.id === model) ? model : models[0]?.id ?? "",
        },
        { id: "params", type: "params", label: "Model settings", modelField: "model", byModel, value: {} },
      ],
      notes: [
        "Opens the Codex CLI in a terminal with this model and effort. The Anamnesis MCP server is added for this session only (your Codex config is not changed).",
      ],
    };
  },

  async open(req: BuildRequest, _ctx: HarnessContext) {
    const name = `${req.target.projectName} v${req.target.version}`;
    const cli = codexCli();
    if (!cli) throw new Error("The Codex CLI was not found (install the Codex extension).");
    let toml = "";
    try {
      toml = fs.readFileSync(path.join(codexHome(), "config.toml"), "utf-8");
    } catch {
      /* no config: not trusted */
    }
    const trusted = codexTrusts(toml, req.workspaceFolder);
    const mcp = getCredentialsMcpInfo();
    await openCliTerminal({
      name: `Codex · ${name}`,
      cwd: req.workspaceFolder,
      cliPath: cli,
      args: codexArgs(req.settings, mcp && { anamnesis: mcp.graphUrl, "anamnesis-diagram": mcp.diagramUrl }),
      env: mcp ? { [CODEX_MCP_TOKEN_ENV]: mcp.token } : undefined,
      text: req.prompt,
      paste: trusted,
    });
    if (!trusted) {
      return {
        message: `Codex opened in a terminal for "${name}" with your settings, but first asks whether to trust this folder. Answer it, then paste the prompt from the clipboard (⌘V / Ctrl+V) and press Enter.`,
        clipboard: true,
      };
    }
    return { message: `Codex is open in a terminal for "${name}" with the prompt typed in. Review it and press Enter.` };
  },
};
