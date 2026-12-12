import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { HarnessAdapter, HarnessContext, str } from "./harness";
import { clipboardFallback } from "./terminalPaste";
import type { BuildRequest, HarnessOptions } from "./types";

/**
 * GitHub Copilot Chat (VS Code).
 * - New chat: `workbench.action.chat.newChat`, then `workbench.action.chat.open({query, isPartialQuery: true,
 *   mode, modelSelector})`: the prompt is typed in, not sent, with the chosen mode and model.
 * - Effort: VS Code takes reasoning effort only from custom agent files (`reasoning-effort:`). When an effort is
 *   chosen, a user-level agent "Anamnesis Build" (<User>/prompts/anamnesis-build.agent.md) is written with the
 *   model and effort, and the chat opens in that agent.
 */

const CHAT_OPEN = "workbench.action.chat.open";
const CHAT_NEW = "workbench.action.chat.newChat";
export const BUILD_AGENT_NAME = "Anamnesis Build";

/** <User>/prompts, derived from this extension's global storage folder. */
function userPromptsDir(ctx: vscode.ExtensionContext): string {
  return path.join(path.dirname(path.dirname(ctx.globalStorageUri.fsPath)), "prompts");
}

/** Text of the "Anamnesis Build" custom agent (exported for tests). */
export function buildAgentFile(modelQualifiedName: string | undefined, effort: string): string {
  const yaml = (v: string) => JSON.stringify(v);
  return [
    "---",
    `name: ${yaml(BUILD_AGENT_NAME)}`,
    `description: ${yaml("Builds a project from its Anamnesis AI Context (written by the Anamnesis extension's BUILD button).")}`,
    ...(modelQualifiedName ? [`model: ${yaml(modelQualifiedName)}`] : []),
    `reasoning-effort: ${yaml(effort)}`,
    "---",
    "",
    "You build software from an Anamnesis AI Context. Load the AI Context the user names (Anamnesis MCP tools),",
    "treat it as the specification, and implement it step by step in the workspace, testing as you go.",
    "",
  ].join("\n");
}

async function chatModels() {
  try {
    return await vscode.lm.selectChatModels();
  } catch {
    return [];
  }
}

export const copilot: HarnessAdapter = {
  id: "copilot",

  async options(ctx: HarnessContext): Promise<HarnessOptions> {
    const available = ctx.ide !== "cursor" && ctx.commands.has(CHAT_OPEN);
    const base = {
      id: "copilot" as const,
      label: "GitHub Copilot",
      summary: "New Copilot chat with your mode and model (and effort); the prompt is typed in.",
    };
    if (!available) {
      return {
        ...base,
        available: false,
        reason: ctx.ide === "cursor" ? "GitHub Copilot Chat is a VS Code feature." : "Chat is not available in this VS Code (sign in to GitHub Copilot).",
        fields: [],
        notes: [],
      };
    }
    const models = (await chatModels()).filter((m) => m.vendor !== "anamnesis");
    return {
      ...base,
      available: true,
      fields: [
        {
          id: "mode",
          type: "select",
          label: "Mode",
          options: [
            { value: "agent", label: "Agent" },
            { value: "plan", label: "Plan" },
            { value: "ask", label: "Ask" },
          ],
          value: "agent",
        },
        {
          id: "model",
          type: "select",
          label: "Model",
          options: [
            { value: "", label: "Keep the current chat model", short: "Current chat model" },
            ...models.map((m) => ({ value: `${m.vendor}::${m.id}`, label: `${m.name} (${m.vendor})` })),
          ],
          value: "",
        },
        {
          id: "effort",
          type: "select",
          label: "Effort",
          options: [
            { value: "", label: "Model default", short: "Model default" },
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
            { value: "xhigh", label: "Extra high" },
          ],
          value: "",
          help: `Uses a custom agent "${BUILD_AGENT_NAME}" (saved in your VS Code user prompts folder) that sets the effort. Mode is then Agent.`,
        },
      ],
      notes: ["The prompt is typed into a new chat; review it and send."],
    };
  },

  async open(req: BuildRequest, ctx: HarnessContext) {
    const s = req.settings;
    const name = `${req.target.projectName} v${req.target.version}`;
    if (!ctx.commands.has(CHAT_OPEN)) {
      return { message: await clipboardFallback("a Copilot chat", req.prompt), clipboard: true };
    }
    const [vendor, ...idParts] = str(s.model).split("::");
    const id = idParts.join("::");
    const effort = str(s.effort);
    let mode = str(s.mode, "agent");
    if (effort) {
      const model = id ? (await chatModels()).find((m) => m.vendor === vendor && m.id === id) : undefined;
      const dir = userPromptsDir(ctx.extension);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "anamnesis-build.agent.md"), buildAgentFile(model ? `${model.name} (${model.vendor})` : undefined, effort), "utf-8");
      mode = BUILD_AGENT_NAME;
      await new Promise((r) => setTimeout(r, 800)); // let VS Code pick up the agent file
    }
    if (ctx.commands.has(CHAT_NEW)) await vscode.commands.executeCommand(CHAT_NEW);
    const args: Record<string, unknown> = { query: req.prompt, isPartialQuery: true, mode };
    if (id) args.modelSelector = { vendor, id };
    try {
      await vscode.commands.executeCommand(CHAT_OPEN, args);
    } catch {
      // Model not available any more: open without choosing it.
      delete args.modelSelector;
      await vscode.commands.executeCommand(CHAT_OPEN, args);
    }
    return {
      message:
        `Copilot chat for "${name}" is ready with the prompt typed in` +
        (effort ? ` (agent "${BUILD_AGENT_NAME}", effort ${effort}).` : ` (${mode} mode).`) +
        " Review it and send.",
    };
  },
};
