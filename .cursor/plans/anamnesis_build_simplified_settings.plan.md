---
name: Simplified BUILD (defaults in Anamnesis Settings), icon buttons, companion extensions
overview: "Move all BUILD choices (default harness, per-harness model / effort / context / fast / mode, and the 'Default Prompt for BUILDING Project') into Anamnesis Settings with IDE-specific defaults; the BUILD button opens a small in-panel popup (Project Workspace + Browse + START) instead of a separate page; AI Context preview buttons become icon buttons; companion extensions are installed once per IDE."
todos:
  - id: settings
    content: "Anamnesis Settings: new 'Build' section (default harness, per-harness settings from live catalogs, Default Prompt for BUILDING Project with IDE-specific default); stored in anamnesis.build.* settings."
    status: completed
  - id: popup
    content: "BUILD button: small popup inside the AI Context preview (harness shown, Project Workspace + Browse, START); remove the separate Build page."
    status: completed
  - id: icons
    content: "AI Context preview: icon buttons (Edit, Build, Compare versions, Compare rendered, Restore) with tooltips; bundled codicons."
    status: completed
  - id: companions
    content: "Companion extensions: mermaidchart.vscode-mermaid-chart everywhere; thimo.integrated-browser-mcp in VS Code; bcharleson.cursor-browser-cli in Cursor; installed once per IDE on activation."
    status: completed
  - id: test
    content: "Tests (settings defaults per IDE, prompt), package, install in both IDEs, README."
    status: completed
isProject: false
---

# Simplified BUILD, icon buttons, companion extensions

**Feasible: yes, all of it.** Notes per item below.

## 1. BUILD defaults in Anamnesis Settings

A new **Build** section in the Anamnesis Settings panel:

| Setting | Stored as | Default |
|---|---|---|
| Default harness | `anamnesis.build.defaultHarness` | First available in this IDE: Cursor → **Cursor**; VS Code → **Claude Code**, else Copilot, else Codex |
| Claude Code: open in, model, other model id, effort, start mode, Ultracode | `anamnesis.build.claudeCode` (object) | Terminal, default model, default effort |
| Cursor: mode, model, model settings (Context / Effort / Fast, from Cursor's model list) | `anamnesis.build.cursor` | Agent, Cursor's current model |
| GitHub Copilot: mode, model, effort | `anamnesis.build.copilot` | Agent, current model |
| Codex: model, reasoning effort | `anamnesis.build.codex` | Your Codex default |
| **Default Prompt for BUILDING Project** | `anamnesis.build.defaultPrompt` (replaces `defaultInstructions`; old value migrated) | IDE-specific, see below |

- Only harnesses available in this IDE are shown (Cursor: Claude Code, Cursor, Codex if installed; VS Code: Claude Code, Copilot, Codex).
- The dropdowns use the same live lists as today (Cursor's model catalog, Copilot models, Codex models cache), so the choices are real.
- VS Code and Cursor keep separate settings, so each IDE has its own defaults and prompt.
- **Default Prompt for BUILDING Project**: empty means "IDE default", shown greyed in the field, with a **Reset to IDE default** link.
  - VS Code: *"Implement everything it describes, following its architecture, conventions and constraints. Start with a short plan, then build and test it step by step. Ask before destructive or irreversible actions."*
  - Cursor: *"Implement everything it describes, following its architecture, conventions and constraints. Start with a short plan, then build and test it step by step. Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser. Ask before destructive or irreversible actions."*
- The built prompt keeps the parts that don't depend on settings: load the exact version through Anamnesis MCP, build in the Project Workspace, track the TODO list. Then it adds the Default Prompt and, if on, `ultracode`.

## 2. BUILD button: small popup

- Click **Build** in the AI Context preview → a **small dialog inside the preview** (an overlay, not a new page):
  - title "Build <project> v<N>" with one line: harness and its main settings (e.g. "Claude Code · Terminal · Opus · effort high"), plus a **Change defaults** link that opens Anamnesis Settings at the Build section;
  - **Project Workspace** text box (remembered per project) + **Browse…** (any folder);
  - **START** and **Cancel**.
- START uses the defaults from Settings and opens the chat or terminal with the prompt typed in (same mechanics as today).
- The separate "Build with…" page is removed.
- Right-click → **Build with AI…** on a tree row opens the preview with the dialog already shown.

## 3. Icon buttons in the AI Context preview

Edit, Build, Compare versions, Compare rendered and Restore become icon buttons (VS Code codicons: edit, rocket, diff, preview, discard), with a tooltip and accessible label each. The codicon font is bundled with the extension (about 80 KB) and loaded by the webview.

## 4. Companion extensions

| Extension | VS Code | Cursor | Marketplace check (2026-12-11) |
|---|---|---|---|
| `mermaidchart.vscode-mermaid-chart` | ✅ | ✅ | VS Marketplace ✅, Open VSX ✅ |
| `thimo.integrated-browser-mcp` | ✅ | — | VS Marketplace ✅, **Open VSX ❌** |
| `bcharleson.cursor-browser-cli` | — | ✅ | VS Marketplace ✅, Open VSX ✅ |

- **Why not `extensionDependencies` / `extensionPack` in package.json:** those apply to every IDE, can't be conditional, and an entry missing from a marketplace (`integrated-browser-mcp` on Open VSX) makes the install of Anamnesis itself fail in Cursor and blocks the Open VSX publish.
- **How:** on activation, once per IDE (flag in global state), install the missing ones for that IDE with `workbench.extensions.installExtension`. Show one notification listing what was installed or failed, with a link to retry from the command palette (**Anamnesis: Install Companion Extensions**). It runs again only if you run that command.
- Already-installed extensions are skipped. A failure (offline, marketplace down) is retried on the next activation.

## 5. Testing

- Unit tests: IDE-specific default prompt, settings → popup summary, prompt assembly with the Default Prompt.
- Package, install in both IDEs, reload, then check Settings → Build, the preview's icon buttons and dialog, and that companions install once.
