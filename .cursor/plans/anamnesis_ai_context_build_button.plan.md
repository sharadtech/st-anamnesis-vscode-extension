---
name: AI Context BUILD button (Claude Code, Cursor, Copilot, Codex)
overview: "Add a BUILD button next to EDIT in the AI Context panel. It opens a 'Build with…' popup: pick a harness (Claude Code, Cursor, GitHub Copilot, Codex) and its settings (model, effort, context, fast, ultracode, mode), review the prompt, and the extension opens a new chat in that harness with the settings applied and the prompt typed in but not sent. Feasibility checked against the installed Claude Code 2.1.345, Cursor 3.28.7, VS Code 1.149 (Copilot Chat) and Codex 26.1209 extensions."
todos:
  - id: popup
    content: "Build popup webview: harness cards (installed ones enabled), per-harness settings, prompt preview/edit, Open button; remember last choices."
    status: completed
  - id: prompt
    content: "Prompt builder: reference the AI Context version via Anamnesis MCP (default) or embed the text; build instructions; ultracode keyword; unit tests."
    status: completed
  - id: claude
    content: "Claude Code: terminal route (bundled CLI with --model/--effort/--permission-mode, prompt pasted without Enter) and chat-panel route (anthropic.claude-code /open?prompt= link)."
    status: completed
  - id: cursor
    content: "Cursor: model catalog with Context / Effort / Fast parameters from Cursor's local state; deeplink.prompt.prefill + cursorai.action.switchToModelSlug on the new chat."
    status: completed
  - id: copilot
    content: "GitHub Copilot (VS Code): models via vscode.lm, mode, new chat with workbench.action.chat.open (isPartialQuery + modelSelector); effort via a generated prompt file if verified."
    status: completed
  - id: codex
    content: "Codex: models + reasoning levels from ~/.codex/models_cache.json; bundled codex CLI in a terminal with -m / model_reasoning_effort, prompt pasted without Enter."
    status: completed
  - id: test
    content: "Tests (prompt builder, catalog parsers, terminal paste), manual run of every harness in Cursor and VS Code, README."
    status: in_progress
isProject: false
---

# AI Context: BUILD button

## Can it be implemented?

**Yes.** Every harness can open a **new chat with the prompt already typed in and not sent**, so you only press Submit. How many of the requested settings can be applied differs per harness:

| Harness | Where | New chat, prompt typed in, not sent | Model | Effort | Other settings | How (verified in the installed builds) |
|---|---|---|---|---|---|---|
| **Claude Code**, terminal | Cursor + VS Code | ✅ | ✅ | ✅ low / medium / high / xhigh / max | ✅ Ultracode, permission mode (e.g. plan) | Bundled CLI `claude --model … --effort …` in a new terminal; prompt pasted as bracketed paste, no Enter |
| **Claude Code**, chat panel | Cursor + VS Code | ✅ | ⚠️ not by link (see D1) | ⚠️ not by link | ✅ Ultracode (prompt keyword) | `<ide>://anthropic.claude-code/open?prompt=…` opens a **new** session with the prompt filled in ("Review it before you send it") |
| **Cursor** | Cursor only | ✅ after Cursor's own "Create chat with prompt" confirmation | ✅ | ✅ (`effort` / `reasoning_effort` / `reasoning` / `thinking`, per model) | ✅ Context (`context`, e.g. 300K / 1M), Fast (`fast`), Mode (Agent / Plan / Ask) | Internal commands `deeplink.prompt.prefill` (what `cursor://anysphere.cursor-deeplink/prompt` links use) + `cursorai.action.switchToModelSlug` with `{modelId, params}` |
| **GitHub Copilot** | VS Code only | ✅ | ✅ | ⚠️ only via a generated prompt file, to verify (D3) | ✅ Mode (Agent / Plan / Ask) | `workbench.action.chat.newChat` + `workbench.action.chat.open({query, isPartialQuery: true, mode, modelSelector})`; models from `vscode.lm.selectChatModels` |
| **Codex** | VS Code (Cursor too if installed) | ✅ in a terminal; ❌ in the Codex sidebar | ✅ | ✅ low … max (and `ultra` where the model supports it) | — | Bundled `codex -m … -c model_reasoning_effort=…` in a terminal, prompt pasted without Enter. The Codex sidebar has no way to fill in a prompt from outside (its URI handler only focuses the view). |

**Important caveat:** the Cursor commands, Cursor's model catalog, the Claude Code `/open` link and the Codex models cache are **not public APIs**. They work in the versions installed today but can change with any update. The plan treats every harness integration as best effort with a fallback: open the chat and put the prompt on the clipboard with a "paste and send" notice, so BUILD never just fails.

```mermaid
sequenceDiagram
  participant U as You
  participant P as AI Context panel
  participant B as Build popup
  participant X as Extension (harness adapter)
  participant H as Harness (Claude Code / Cursor / Copilot / Codex)
  U->>P: BUILD (on vN of a project)
  P->>B: open with project, version, IDE, installed harnesses
  B->>X: load options (models, effort, context, fast ...)
  X-->>B: per-harness choices (live catalogs where available)
  U->>B: pick harness + settings, review prompt, Open
  B->>X: build(harness, settings, prompt)
  X->>H: new chat + apply settings + type prompt (no submit)
  H-->>U: chat ready, you press Submit
  Note over X,H: if an internal API is missing: open the chat, copy the prompt, show "paste and send"
```

---

## 1. What you will see

1. **AI Context panel** (view mode): a **BUILD** button next to **Edit**. It builds from the version shown: the latest, or an older version you opened.
2. **Build popup** (editor tab, like MCP Tools & Skills):
   - **Harness cards:** Claude Code, Cursor, GitHub Copilot, Codex. A card is enabled only when that harness is available in the current IDE; otherwise it shows "Not available in Cursor" or "Install the Codex extension".
   - **Settings of the selected harness:**

     | Harness | Settings in the popup |
     |---|---|
     | Claude Code | Open in (Terminal / Chat panel), Model (Default, Fable, Opus, Sonnet, Haiku, or a full model id), Effort (low … max), **Ultracode** (adds the `ultracode` keyword), Start in plan mode |
     | Cursor | Mode (Agent / Plan / Ask), Model (Cursor's own model list), then the chosen model's own parameters: **Context**, **Effort** (or Reasoning / Thinking), **Fast** |
     | GitHub Copilot | Mode (Agent / Plan / Ask), Model (your Copilot models), Effort (only if D3 is confirmed) |
     | Codex | Model (Codex model list), Reasoning effort (that model's levels) |

   - **Prompt:**
     - What to do. The default is *"Implement it in this workspace"*, and you can edit it.
     - How the AI Context is passed: **Reference via Anamnesis MCP** (default) or **Embed the text**.
     - A live preview of the exact prompt, editable before opening.
   - **Open in <harness>.** Your choices are remembered per harness for next time.
3. **Result:** a new chat or terminal in that harness with the settings applied and the prompt typed in. You press Submit.

## 2. The prompt

Default ("reference" mode, short and the same for every harness):

```text
Use Anamnesis and fetch the project context against the key = <project name> (version <N>).
Treat that AI Context as the specification and build it in this workspace (<workspace folder>).
<your instructions, default: "Implement everything it describes; follow its architecture, conventions and constraints. Ask before destructive actions.">
<ultracode>        (Claude Code with Ultracode on)
```

- This relies on the **Anamnesis MCP + skill**, which Install MCP & Skill already registers for Cursor, VS Code (Copilot) and Claude Code. The agent reads exactly version N with `get_project_context(key, version)`.
- **Embed mode** puts the version's full Markdown into the prompt. It is the default for **Codex**, because Anamnesis does not register its MCP server in Codex today (see D5). Embedding is limited by size: Cursor's deeplink caps a prompt at about 10,000 URL characters (the internal command has no cap), and terminal paste is fine for large text.

## 3. How each harness is driven

### Claude Code (Cursor and VS Code)

- **Terminal route** (exact settings):
  1. Find the CLI. It is bundled in the Claude Code extension (`<extensionPath>/resources/native-binary/claude`); otherwise use `claude` on the PATH.
  2. Open a new VS Code terminal named "Claude Code · <project> v<N>" in the workspace folder, running `claude --model <m> --effort <e> [--permission-mode plan] -n "<project> v<N>"`.
  3. When the CLI is ready, send the prompt as a bracketed paste (`ESC[200~ … ESC[201~`) **without Enter**. Line breaks stay inside the input box; Claude Code shows long text as a pasted block.
  - Readiness: wait for the terminal's first output, then a short settle delay (setting `anamnesis.build.terminalPasteDelayMs`, default 1500 ms).
- **Chat panel route:** `vscode.env.openExternal(<uriScheme>://anthropic.claude-code/open?prompt=<encoded>)` opens a **new** Claude Code chat with the prompt filled in. Claude Code shows a notice that the prompt came from a link. Model and effort: see D1.
- **Ultracode:** appends the `ultracode` keyword to the prompt, which is how Claude Code opts in to multi-agent orchestration.

### Cursor

1. **Model list:** read Cursor's model catalog (`availableDefaultModels2`, with each model's `parameterDefinitions`: Context, Effort / Reasoning / Thinking, Fast) read-only from Cursor's local state database. If it can't be read, fall back to a built-in list plus "Cursor's current model".
2. **New chat:** call `deeplink.prompt.prefill({text, mode})`. Cursor shows its own **"Create chat with prompt"** confirmation (a security dialog that cannot be skipped), then opens a new chat tab with the text filled in.
3. **Settings:** once the new chat tab exists (detected through the tab list, so nothing changes if you press Cancel), call `cursorai.action.switchToModelSlug({modelIdWithParams: JSON.stringify({modelId, params: [{id: "context", value: "1m"}, {id: "reasoning_effort", value: "high"}, {id: "fast", value: "true"}]})})`. That sets the model and its parameters on the new chat. Cursor also keeps it as your default for new chats, the same as picking it in Cursor's model menu.

### GitHub Copilot (VS Code)

1. `workbench.action.chat.newChat`.
2. `workbench.action.chat.open({query: prompt, isPartialQuery: true, mode: "agent" | "plan" | "ask", modelSelector: {vendor, id}})`. The text is filled in, not sent, with the chosen mode and model.
3. Models come from `vscode.lm.selectChatModels()` (vendor `copilot` and others you have).
4. Effort: see D3.
5. In Cursor, the Copilot card is disabled ("GitHub Copilot Chat is a VS Code feature").

### Codex

1. Models and their `supported_reasoning_levels` come from `~/.codex/models_cache.json`; the default comes from `~/.codex/config.toml`.
2. The terminal runs the bundled `codex` (`<extensionPath>/bin/<platform>/codex`, or `codex` on the PATH): `codex -m <model> -c model_reasoning_effort=<level>`, then the prompt is pasted without Enter (same as Claude Code).
3. Optional "Open in Codex sidebar" instead: the sidebar opens, the prompt goes to the clipboard, and a notice says "Paste (⌘V) and send". The sidebar can't take model or effort from outside.

---

## 4. Decisions for your review

| # | Question | Recommendation | Alternative |
|---|---|---|---|
| D1 | **Claude Code: terminal or chat panel?** The `/open` link fills the prompt into a new panel chat but **cannot set model or effort**. The panel uses its own model picker. | Offer both, **Terminal as the default** because it applies model, effort and plan mode exactly. For the Chat panel route, model and effort show as "choose in the panel". At implementation I'll check whether new panel sessions honour the workspace's `.claude/settings.local.json` `model` / `effortLevel`. If they do, the panel route can apply them, but that stays the workspace default afterwards, so it's opt-in only. | Panel only (prompt typed in, model and effort chosen by hand). |
| D2 | **Cursor:** accept Cursor's "Create chat with prompt" confirmation (one extra click), and the chosen model becoming Cursor's default for new chats? | Yes. Both are how Cursor itself behaves for prompt links and model picks, and there's no supported way around the dialog. | Skip setting the model (the prompt only) so your Cursor default never changes. |
| D3 | **Copilot effort:** VS Code takes reasoning effort only from prompt or agent files (`reasoning-effort:` front-matter). | Generate a **user-level** prompt file (in your VS Code user prompts folder, not in the repo) `anamnesis-build.prompt.md` with `agent`, `model` and `reasoning-effort`, and fill the chat with `/anamnesis-build <prompt>`. Only if testing shows VS Code honours it; otherwise no effort setting for Copilot. | No effort for Copilot. |
| D4 | **Codex:** terminal (exact settings, prompt typed in) or Codex sidebar (prompt via clipboard, no settings)? | **Terminal** as the default, sidebar as an option. | Sidebar only. |
| D5 | **How the AI Context reaches the agent.** | **Reference via MCP** (short prompt, exact version) for Claude Code, Cursor and Copilot. **Embed** for Codex. Optionally, a later step can register the Anamnesis MCP server in `~/.codex/config.toml` too, so Codex can use reference mode. | Always embed (no MCP needed, but long prompts and stale copies). |
| D6 | **Harnesses not available in this IDE.** | Show all four, with unavailable ones disabled and the reason given ("not available in Cursor", "install Codex"). | Hide unavailable harnesses. |
| D7 | **Web portal** (`/#/anamnesis/ai-context`): a Build button there too? | Not in this step. It could later offer "Open in Cursor / VS Code" links (`cursor://anysphere.cursor-deeplink/prompt?text=…`, `<ide>://anthropic.claude-code/open?prompt=…`), but links can't apply model or effort. | Include it now, links only. |

---

## 5. Changes (st-anamnesis-vscode-extension only, on `main`)

| File | Change |
|---|---|
| `src/aiContextPanel.ts` | **BUILD** button next to Edit (view mode). Posts `{command: "build", version}`. |
| `src/build/buildPanel.ts` **new** | The "Build with…" popup webview: harness cards, settings forms built from the options each adapter returns, prompt preview/editor, Open. Remembers choices in `globalState` (per harness). |
| `src/build/prompt.ts` **new** | Prompt builder (reference / embed, instructions, ultracode) + tests. |
| `src/build/harness.ts` **new** | Adapter interface `{id, available(): {ok, reason}, options(): Promise<OptionSchema>, open(settings, prompt)}` and the clipboard fallback. |
| `src/build/claudeCode.ts` **new** | CLI lookup, terminal launch + bracketed paste, `/open?prompt=` link for the panel route. |
| `src/build/cursor.ts` **new** | Cursor model catalog reader (read-only state DB via `node:sqlite` if the IDE's Node has it, else `sqlite3 -readonly`, else built-in list), prefill + model switch, new-tab detection. |
| `src/build/copilot.ts` **new** | `vscode.lm` models, new chat + `chat.open` with `isPartialQuery`/`mode`/`modelSelector`, optional user prompt file (D3). |
| `src/build/codex.ts` **new** | Models cache + config reader, CLI lookup, terminal launch + paste, sidebar + clipboard option. |
| `src/build/terminalPaste.ts` **new** | Shared "start CLI in a new terminal, wait until ready, paste without Enter". |
| `src/extension.ts` | Register `anamnesis.buildAiContext` (also in the AI Context row's context menu). |
| `package.json` | Command `anamnesis.buildAiContext` ($(rocket) "Build with AI…"), context-menu entry, settings `anamnesis.build.terminalPasteDelayMs`, `anamnesis.build.defaultInstructions`. |
| `test/build.test.ts` **new** | Prompt builder, Cursor catalog parser (fixture copied from a real catalog entry), Codex cache/config parser, CLI arguments per harness. |
| `README.md` | "Build with AI" section, including what each harness supports. |

No server or web changes.

## 6. Testing

1. `npx tsc --noEmit`, `npm test` (existing 46 + new build tests), `npm run build`.
2. Package the SNAPSHOT and install it in **Cursor and VS Code**. Both need a reload, which restarts Claude Code sessions running inside them.
3. In each IDE, for every available harness and route, open BUILD on a test record and check:
   - the new chat or terminal opens;
   - the settings shown in that harness match the choices (model, effort, context, fast, mode);
   - the prompt is typed in and **not sent**;
   - Cancel in Cursor's dialog changes nothing.
4. I can check terminals and files myself. The chat UIs of Cursor, Copilot and the Claude Code panel can't be read by me, so I'll give you a short checklist for those, or use screenshots if macOS Screen Recording permission allows.

## 7. Risks

- **Internal APIs** (Cursor commands and state DB, Claude Code link, Codex cache) may change in updates. Each adapter checks that the command or file exists and falls back to "open chat + clipboard + notice". Each one is a small, separate file, so it's easy to fix when a harness updates.
- **Terminal paste timing:** if the CLI starts slowly, the paste could land in the shell. The adapter waits for CLI output plus a delay, and the delay is configurable.
- **Cursor model default changes** when a model is applied (D2).
- **Claude Code panel route** can't set model or effort (D1).
