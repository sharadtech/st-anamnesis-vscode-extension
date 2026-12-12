import { execFile } from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import { CursorCatalog, cursorModelSwitchArg, parseCursorCatalog } from "./catalogs";
import { HarnessAdapter, HarnessContext, record, str } from "./harness";
import { clipboardFallback, isExecutable } from "./terminalPaste";
import type { BuildRequest, Field, HarnessOptions } from "./types";

/**
 * Cursor's own chat (Cursor only).
 * - Model catalog (models with their Context / Effort / Fast ... parameters) is read read-only from Cursor's
 *   local state database (`globalStorage/state.vscdb`, key `...persistentStorage.applicationUser`).
 * - New chat: internal command `deeplink.prompt.prefill({text, mode})`, the same one `cursor://…/prompt` links
 *   use. Cursor asks "Create chat with prompt" first.
 * - Model + parameters: internal command `cursorai.action.switchToModelSlug({modelIdWithParams})`, applied to
 *   the chat that is selected after the prefill (the new one). Cursor keeps it as the default for new chats.
 * All of this is internal to Cursor and may change; each step checks the command exists.
 */

const PREFILL = "deeplink.prompt.prefill";
const SWITCH_MODEL = "cursorai.action.switchToModelSlug";
const APP_STATE_KEY = "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";

/** <userData>/User/globalStorage/state.vscdb, derived from this extension's global storage folder. */
function stateDbPath(ctx: vscode.ExtensionContext): string {
  return path.join(path.dirname(ctx.globalStorageUri.fsPath), "state.vscdb");
}

function readWithNodeSqlite(db: string): string | undefined {
  // node:sqlite ships with the Node of current Cursor / VS Code builds (Node 24). Loaded with
  // process.getBuiltinModule: bundlers rewrite require("node:sqlite") to require("sqlite"), which fails.
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const mod = getBuiltin?.call(process, "node:sqlite") as { DatabaseSync?: new (p: string, o: { readOnly: boolean }) => any } | undefined;
  if (!mod?.DatabaseSync) throw new Error("node:sqlite is not available");
  const { DatabaseSync } = mod;
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    const row = conn.prepare("SELECT value FROM ItemTable WHERE key = ?").get(APP_STATE_KEY) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : row?.value ? Buffer.from(row.value as Uint8Array).toString("utf8") : undefined;
  } finally {
    conn.close();
  }
}

function readWithSqliteCli(db: string): Promise<string | undefined> {
  const cli = ["/usr/bin/sqlite3", "/usr/local/bin/sqlite3", "/opt/homebrew/bin/sqlite3"].find(isExecutable);
  if (!cli) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      cli,
      ["-readonly", db, `SELECT value FROM ItemTable WHERE key = '${APP_STATE_KEY}';`],
      { maxBuffer: 64 * 1024 * 1024, timeout: 10_000 },
      (err, stdout) => resolve(err ? undefined : stdout)
    );
  });
}

let cached: { at: number; catalog: CursorCatalog } | undefined;

/** Cursor's model catalog (cached for a minute). Empty when it can't be read. */
export async function cursorCatalog(ctx: vscode.ExtensionContext): Promise<CursorCatalog> {
  if (cached && Date.now() - cached.at < 60_000) return cached.catalog;
  const db = stateDbPath(ctx);
  let raw: string | undefined;
  try {
    raw = readWithNodeSqlite(db);
  } catch {
    raw = await readWithSqliteCli(db);
  }
  let catalog: CursorCatalog = { models: [] };
  try {
    if (raw) catalog = parseCursorCatalog(JSON.parse(raw));
  } catch {
    /* unreadable: keep empty */
  }
  cached = { at: Date.now(), catalog };
  return catalog;
}

/** Changes in the editor tabs while `fn` runs (a new chat tab means the prefill created a chat). */
async function tabsOpenedDuring(fn: () => Thenable<unknown>): Promise<number> {
  let opened = 0;
  const sub = vscode.window.tabGroups.onDidChangeTabs((e) => (opened += e.opened.length));
  try {
    await fn();
    await new Promise((r) => setTimeout(r, 400));
  } finally {
    sub.dispose();
  }
  return opened;
}

export const cursor: HarnessAdapter = {
  id: "cursor",

  async options(ctx: HarnessContext): Promise<HarnessOptions> {
    const available = ctx.ide === "cursor" && ctx.commands.has(PREFILL);
    const base = {
      id: "cursor" as const,
      label: "Cursor",
      summary: "New Cursor chat with your mode, model, context, effort and fast settings; the prompt is typed in.",
    };
    if (!available) {
      return {
        ...base,
        available: false,
        reason: ctx.ide === "cursor" ? "This Cursor version has no prompt prefill command." : "Cursor's chat is only available in Cursor.",
        fields: [],
        notes: [],
      };
    }
    const catalog = await cursorCatalog(ctx.extension);
    const canSwitch = ctx.commands.has(SWITCH_MODEL) && catalog.models.length > 0;
    const current = catalog.current?.modelId ?? "";
    const fields: Field[] = [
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
    ];
    if (canSwitch) {
      const currentModel = catalog.models.find((m) => m.id === current);
      fields.push(
        {
          id: "model",
          type: "select",
          label: "Model",
          options: [
            {
              value: "",
              label: `Keep Cursor's current model${currentModel ? ` (${currentModel.label})` : ""}`,
              short: currentModel?.label ?? "Cursor's current model",
            },
            ...catalog.models.map((m) => ({ value: m.id, label: m.label })),
          ],
          value: "",
        },
        {
          id: "params",
          type: "params",
          label: "Model settings",
          modelField: "model",
          byModel: Object.fromEntries(catalog.models.map((m) => [m.id, m.params])),
          value: {},
          help: "Context, Effort and Fast as Cursor offers them for the chosen model.",
        }
      );
    }
    return {
      ...base,
      available: true,
      fields,
      notes: [
        'Cursor first asks "Create chat with prompt": click Create Chat.',
        canSwitch
          ? "The chosen model and its settings are applied to the new chat. Cursor also keeps them as the default for new chats, as when you pick a model in Cursor."
          : "Cursor's model list could not be read, so the chat uses Cursor's current model.",
      ],
    };
  },

  async open(req: BuildRequest, ctx: HarnessContext) {
    const s = req.settings;
    const mode = str(s.mode, "agent");
    const name = `${req.target.projectName} v${req.target.version}`;
    if (!ctx.commands.has(PREFILL)) {
      return { message: await clipboardFallback("a new Cursor chat", req.prompt), clipboard: true };
    }
    const opened = await tabsOpenedDuring(() => vscode.commands.executeCommand(PREFILL, { text: req.prompt, mode }));

    const modelId = str(s.model);
    if (!modelId || !ctx.commands.has(SWITCH_MODEL)) {
      return { message: `Cursor chat for "${name}" is ready with the prompt typed in (${mode} mode). Review it and send.` };
    }
    const catalog = await cursorCatalog(ctx.extension);
    const model = catalog.models.find((m) => m.id === modelId);
    const params = { ...Object.fromEntries((model?.params ?? []).map((p) => [p.id, p.default])), ...record(s.params) };
    const label = [model?.label ?? modelId, ...Object.entries(params).map(([k, v]) => `${k} ${v}`)].join(", ");
    if (!opened) {
      // No new tab seen: the chat may have opened elsewhere, or the user cancelled. Ask instead of guessing.
      const pick = await vscode.window.showInformationMessage(
        `Apply ${label} to the Cursor chat that is open now?`,
        { modal: false },
        "Apply"
      );
      if (pick !== "Apply") {
        return { message: `Cursor chat: the model was not changed. Pick ${model?.label ?? modelId} in the chat if you created it.` };
      }
    }
    await vscode.commands.executeCommand(SWITCH_MODEL, cursorModelSwitchArg(model, modelId, params));
    return { message: `Cursor chat for "${name}" is ready (${mode} mode, ${label}). Review the prompt and send.` };
  },
};
