# Anamnesis Cloud

**Give your AI agents a memory of your projects, then let them build from it.**

Anamnesis keeps a **versioned AI Context** (a Markdown project brief) and a **knowledge graph** for each of your projects, and serves both to your agents through MCP. From any AI Context, one click opens a new chat in **Claude Code**, **Cursor**, **GitHub Copilot** or **Codex** with the right model, effort and prompt already typed in, ready to **build** the project or **chat** about it.

Works in **VS Code** and **Cursor**, online with [Anamnesis Cloud](https://anamnesis.cloud) or fully offline. Made by [SharadTech](https://sharadtech.com).

![AI Context preview with the Build and Chat toolbar](exImages/screenshots/ai-context-preview.png)

## Highlights

- **Build with AI.** Press **Build** on an AI Context, confirm the project folder, and **START**: a new Claude Code, Cursor, GitHub Copilot or Codex chat opens with your default model and effort and a build prompt typed in. You review it and send.
- **Chat with AI.** **Chat** opens the same agent with only that AI Context loaded, for questions, reviews or smaller changes.
- **Resumable builds.** When the AI Context has a TODO list, the agent records its progress there, so an interrupted build picks up where it stopped.
- **Versioned AI Context.** Every save creates a version. Compare any two side by side (text diff or rendered with Mermaid diagrams) and restore an older one. Agents merge their updates into the latest version instead of overwriting it.
- **Knowledge graphs.** Scan a workspace into one graph of code, config, build and documentation (TypeScript, Java, Maven, AEM, NGINX, Apache, Bash, Jenkins, Markdown). Browse it as a table or an interactive graph.
- **AI Diagrams.** Ask your agent to draw an architecture, sequence or UML diagram. It opens in a tab with a full diagram editor, you both work on the same drawing, and you export it as PNG, SVG, PDF, Markdown or animation.
- **MCP tools and skill for your agents.** Diagrams, graph queries, AI Context read/save/compare, build progress and encrypted credentials, for Copilot, Cursor's agent, Claude Code and Codex.
- **Credentials for AI.** Encrypted key/value sets that agents use in their commands **without the values ever entering the chat**: they get a short-lived private env file, never the secrets themselves.
- **Works offline.** Everything also works locally and uploads when Anamnesis Cloud is reachable again.

## Quick start

1. Install the extension and open **Anamnesis** in the activity bar.
2. Open **Anamnesis Settings** (gear icon), enter your Client Id and Secret Key from [Anamnesis Cloud](https://anamnesis.cloud) (optional: without them everything is stored on this machine), then click **Install MCP & Skill**.
3. Right-click a project folder in the Explorer → **Anamnesis: Create Knowledge Graph**.
4. Ask your agent: *"Create Anamnesis Context for the project : &lt;project path&gt; and store it against the project name = &lt;project name&gt;"*. Or add one yourself with **+** in the **AI Context** view.
5. Open the AI Context and press **Build** or **Chat**.

## Build and Chat with AI

![Build popup: agent and settings, Project Workspace, START](exImages/screenshots/build-popup.png)

Open an AI Context (or one of its versions). The toolbar shows the **Model** and **Effort** that will be used, next to two buttons:

- **Build** opens a small popup. It shows the agent and its settings (with a **Change defaults** link), and asks for the **Project Workspace**: type a path or **Browse…** to any folder; it is remembered per project. **START** opens a new chat with the build prompt typed in.
- **Chat** opens a new chat right away, with only this AI Context loaded through Anamnesis MCP.

You can also right-click a record or version in the **AI Context** view → **Build with AI…**. Nothing is ever sent for you: you review the prompt and press Enter or Send.

| Agent | Available in | Settings applied | How it opens |
|---|---|---|---|
| **Claude Code** | VS Code, Cursor | Model, effort (low … max), start mode (plan, accept edits, auto), **Ultracode** | **Terminal** (default): the Claude Code CLI starts with these settings and the prompt is typed into its input box. **Chat panel**: a new session with the prompt typed in; pick the model and effort in the panel. |
| **Cursor** | Cursor | Mode (Agent / Plan / Ask), model, and that model's own **Context**, **Effort** and **Fast** options | A new Cursor chat with the prompt typed in (Cursor first asks "Create chat with prompt"). |
| **GitHub Copilot** | VS Code | Mode, model, effort | A new Copilot chat with the prompt typed in. Effort is applied through a user-level custom agent **Anamnesis Build**. |
| **Codex** | VS Code, Cursor (when installed) | Model and its reasoning effort | The Codex CLI in a terminal, with the Anamnesis MCP server added for that session only (your Codex config is not changed). |

### What the prompts say

**Build** asks the agent to:
1. load that exact AI Context version through Anamnesis MCP;
2. treat it as the specification and build it in the Project Workspace;
3. if it has a TODO list, call `get_build_progress` first, continue from the next open item, and mark items `in_progress` / `completed` with `update_build_progress` as it goes;
4. follow the **Default Prompt for BUILDING Project** (see below).

**Chat** contains only the first step plus one line about testing in the IDE's browser.

Default texts:

| | Default Prompt for BUILDING Project | Chat line |
|---|---|---|
| **VS Code** | *Implement everything it describes, following its architecture, conventions and constraints. Start with a short plan, then build and test it step by step. Use Integrated Browser MCP Tool to test within VS Code Integrated browser. Ask before destructive or irreversible actions.* | *Use Integrated Browser MCP Tool to test within VS Code Integrated browser. Ask before destructive or irreversible actions.* |
| **Cursor** | Same, with *Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser.* as the browser line | *Use Cursor Browser CLI MCP Tool to test within Cursor Integrated browser. Ask before destructive or irreversible actions.* |

### Build defaults (Anamnesis Settings → Build)

![Anamnesis Settings: Build section](exImages/screenshots/settings-build.png)

- **Build with:** pick an agent or leave **Automatic**: the first available of Cursor, Claude Code, Codex in Cursor; Claude Code, GitHub Copilot, Codex in VS Code.
- One group per agent available in this IDE, with its live model list (Cursor's own model catalog, your Copilot models, your Codex models).
- **Default Prompt for BUILDING Project**, with **Reset to IDE default**.
- VS Code and Cursor keep separate defaults. Click the **Model** or **Effort** chip in the AI Context toolbar to come here.

### Resuming an interrupted build

A TODO list is either plan front-matter (`todos:` with `id`, `content`, `status`) or Markdown checklists (`- [ ]`, `- [~]` in progress, `- [x]` done, `- [-]` cancelled). Progress updates change only those markers in that version, in place, without creating new versions. The AI Context header shows it (`TODO 3/8 completed (1 in progress)`). Press **Build** again after an interruption and the agent continues from the next open item.

### Good to know

- The first time you use the Claude Code or Codex terminal in a folder, the CLI may first ask you to finish setup or trust the folder. The prompt then goes to the clipboard, with a note to paste it once you've answered.
- Cursor's model list and the Cursor, Claude Code and Codex hooks used here are internal to those tools and can change with their updates. When one is missing, the chat still opens and the prompt goes to the clipboard.

## AI Context: versioned project briefs

The **AI Context** view stores one Markdown brief per project name. It is what your agent loads when you ask it to fetch that project, and what **Build** and **Chat** use.

- Each row shows the latest version and the brief's **input-token estimate** (`≈12.4k tokens`, OpenAI o200k_base tokenizer); hover for its share of 32k / 128k / 200k / 1M context windows.
- Click a row to read it: Markdown with tables and **Mermaid diagrams**. Hover for **Copy**, **Edit** and **Delete**. **+** adds a new one; **Filter** narrows the list.
- **Plans and TODO lists** are shown as tasks, not raw `[ ]` text: a status icon per item (pending, in progress, completed, cancelled), the **Next** item a build continues from, a progress bar with **All / Open / Done** filters, and a count on each heading whose section has tasks (click the arrow to collapse it). Plan front-matter (`name`, `overview`, `todos:`) becomes a plan card at the top.
- **Live plan progress:** while a plan is being built (an item in progress, or some done and some still pending; also for an hour after **Build → START**), the preview re-reads it every 10 seconds while it is visible and shows **Live · checked … ago**. Only what changed is updated: task rows that changed status flash, and your scroll position, filter, collapsed sections and diagrams stay as they are. The **Refresh** button (circular arrow) re-reads it at any time. If someone saves a newer version meanwhile, a bar offers to show it. Setting: `anamnesis.aiContext.autoRefreshSeconds` (`0` turns auto-refresh off).
- **Find:** press **Cmd+F** / **Ctrl+F** in the preview (or the **Search** button in the toolbar) to search the AI Context like in a browser: matches are highlighted, Enter / Shift+Enter jump to the next / previous one. Hidden tasks and collapsed sections are shown first so everything can be found. The rendered compare view has the same find bar.
- A Mermaid diagram with a syntax error shows an error box in its place, with Mermaid's message and the diagram source, instead of breaking the page.

### Versions and compare

![Two versions rendered side by side](exImages/screenshots/compare-versions.png)

Every change creates a **new version**, whether it comes from an agent (MCP), the IDE editor, the web portal or an upload of local data. Anamnesis Cloud keeps at least the newest **10** versions per project; local mode keeps 10.

- The clock button of a record (**Show Version History**) lists its versions below it (`v12 · 2 h ago · MCP merge · ≈12.4k`). Click one to read it.
- **Compare versions…** opens VS Code's side-by-side **diff editor**. **Compare rendered** shows both versions rendered (tables, Mermaid) with synced scrolling; switch either side to another version, or **Swap**.
- **Restore** copies an older version's text into a new latest version. Nothing is deleted.
- **Editing** starts from the version you opened. If someone saved a newer one meanwhile, you can compare it with your text or save yours as a new version anyway.
- Agents **merge** by default: sections they send replace the sections with the same heading, new headings are added, and everything else stays. They replace the whole text only when you ask them to.

The same records, versions and compare views are on the Anamnesis web portal.

## AI Diagrams

![A diagram drawn by an agent, open in its tab](exImages/screenshots/ai-diagrams.png)

Ask your agent, for example *"Use Anamnesis to draw the architecture of this project"*. The diagram appears in the **AI Diagrams** view and opens in a tab, where you can go on by hand.

- **You and your agent work on one drawing.** The tab shows an agent's change at once and lights it up; **Undo** takes it back. The agent reads your newest edits before it changes anything. When both change the diagram at the same time, the changes are joined.
- **Point at what you mean.** **Pick element** in the bar (or a right-click → **Copy for AI** / **Copy XPath**) copies a reference to a shape or line. Paste it into the chat: *"make this one a queue"*.
- **Autosave** is on: every change is stored a moment after you made it. Switch it off in the bar above the diagram, and changes wait for **Save** (Cmd/Ctrl+S). What is not saved is kept on this machine, also when you close the tab or the IDE.
- **Style presets** (right side bar → **Diagram** → **Style Presets**) hold the look of shapes and lines. New ones follow the preset that you select, in every diagram, whether you or an agent adds them. Presets, your own shapes and the choice of autosave belong to your account, so they are there on your other machines too.
- **The bar above the diagram:** reload the diagram, reload the app, switch autosave, go back and forward through the versions and **Restore** one, copy a reference, and see whether everything is saved. **…** has the rest, such as **Compare with an earlier version** and **Open preview in browser**.
- **Export** in the diagram's File menu: PNG, SVG, PDF, Markdown (text that can be imported again), JSON, and an animation of the diagram as GIF or MP4 where the IDE can make one.
- **Floor plans to scale:** the **Floor Plans** group has doors, windows, sliding doors, stairs, sanitary ware, a hob, a north arrow, a scale bar and a dimension line. Enter their real sizes in millimetres in the **Style** tab. The dimension line snaps to corners and writes the exact distance.
- **The view** holds your projects, which are folders that you make yourself. They have nothing to do with the folders open in the IDE, and they belong to your account. **+** at the top opens a tab that asks for the name of a new project. **+** beside a project opens a new diagram at once, named *Untitled*, *Untitled-1* and so on.
- **Names** are changed in place: press **F2**, click the pencil beside a row, or click the name inside the open diagram.
- **A right-click** on a diagram duplicates, moves, exports, compares, restores and deletes it. On a project it adds or imports a diagram, and renames or deletes the project. **Import Diagram…** opens a `.json` or `.arc.md` file. **Filter** finds projects and diagrams by name and details.
- **VS Code and Cursor side by side:** each has its own MCP server, and a diagram opens in the IDE where you asked for it. That also holds for Claude Code when you start it inside an IDE. Started elsewhere, it uses the IDE that was open first.
- **Storage:** diagrams are stored in Anamnesis Cloud with their newest 30 versions, like AI Contexts. Without a connection they are kept on this machine and uploaded later.

Agents write diagrams as text and the diagram app places the shapes. After each change they are told about overlaps and labels that do not fit, and they can look at a picture of the page. Agents cannot delete diagrams.

## Knowledge graphs

- **Create:** right-click a folder → **Anamnesis: Create Knowledge Graph**. Graphs are stored on Anamnesis Cloud (or locally when offline) and listed in **Knowledge Graphs**.
- **Table view** (default): fast rendering and text filtering for large graphs.
- **Graph view:** Cytoscape.js with force-directed, circle, grid, concentric or preset layouts.
- **Node inspection:** label, kind, community, source file, line and neighbours; click through to the source at the right line.
- Agents query graphs through MCP (`search_symbols`, `get_neighbors`, `impact_of_change`, `shortest_path`, …) before falling back to grep.

See [Supported project types](#supported-project-types) for what each scan captures.

## Project Prompts

The **Project Prompts** view lists reusable prompts per knowledge-graph project.

- **Add / Edit:** **Title**, **Original Prompt**, optional **Prompt Parameters** (values for placeholders such as brand, locale or constraints), and **Skip verification via AI Model** (store the prompt as written instead of generating an AI-improved version).
- **View** renders the original prompt, the AI-generated prompt and the parameters as Markdown, each with **Copy**.

## Credentials for AI

The **Credentials for AI** view stores named key/value sets for agents (database URLs, API tokens, environment secrets). Ciphertext is saved on Anamnesis Cloud; values are decrypted only inside the extension.

- **+** adds a set. Click an unlocked set to edit it; a locked set opens read-only with **Copy** on every field. Rows have **Copy name**, **Lock / Unlock** and **Delete** (hidden while locked).
- Tag a set with one or more Anamnesis projects; agents prefer a set tagged with the current project.
- Agents call `list_credential_sets` (names and metadata only) and `get_credentials(name)`.

### How agents use a set without seeing it

Anything a tool returns to an agent becomes part of the conversation: it goes to the AI provider and stays in the chat history. So `get_credentials` **never returns the values**. It decrypts the set inside the extension and writes it to a private env file, then tells the agent only the file path and variable names:

```
~/.anamnesis/credentials/mailing-server.env      (folder 0700, file 0600)
MAILING_SERVER_HOST, MAILING_SERVER_USERNAME, MAILING_SERVER_PASSWORD
usage: set -a; . '~/.anamnesis/credentials/mailing-server.env'; set +a; <command using "$MAILING_SERVER_PASSWORD">
```

- Variables are named `<SET>_<KEY>`, so a key called `path` or `user` can't overwrite shell variables and several sets can be loaded together. Multi-line values (SSH keys, certificates) get their own file; the variable ending in `_FILE` holds its path.
- **Files expire** after `anamnesis.credentials.exportTtlMinutes` (default 15). They are also deleted when the IDE window that wrote them closes, and any IDE removes leftovers on start. **Anamnesis: Delete Exported Credentials Now** deletes them all.
- **The skill tells agents** to load the file only inside the command that needs it; never open, `cat` or print it; never run `env` / `printenv`; avoid output that echoes secrets (`curl -v`, `set -x`); and ask you to do any step that needs the visible value, such as typing a password into a login form.
- **Read guards** are added by **Install MCP & Skill** and removed by **Remove AI Tools**:

| Agent | Guard |
|---|---|
| Claude Code | `permissions.deny` in `~/.claude/settings.json`: the Read tool, `cat` / `head` / `tail` / `less` / `more` / `grep` / `cp` of the folder, bare `env` and `printenv` are refused. Loading the file with `.` keeps working. |
| VS Code (Copilot agent) | `chat.tools.terminal.autoApprove`: commands that read the folder, `env` and `printenv` always ask for your approval. |
| Cursor | `cursor.general.globalCursorIgnoreList` gets `**/.anamnesis/credentials/**` (best effort: Cursor documents it for workspace files). Otherwise Cursor's agent relies on the skill's instructions. |

**What this does and doesn't protect.** The values no longer reach the AI provider or the chat history just because an agent fetched them. They still can if an agent deliberately reads the file in a way the guards don't anticipate (for example `python -c`), or if a command prints them. Values fetched with earlier versions of Anamnesis remain in those old chats; rotate those secrets if that matters. While a file exists, any program running as your user can read it, as with any file in your home folder.

## Sidebar and Account panel

- **Account** (top of the sidebar): signed-in user, API key name, cloud or local status, this IDE's MCP gateway, and **MCP Tools & Skills**, a popup listing every tool the gateway serves and the installed skills.
- Views: **Knowledge Graphs**, **Project Prompts**, **Credentials for AI**, **AI Context**, **AI Diagrams**.
- **Filter** (funnel button) opens the IDE's find box inside the view, right under its title bar: matching rows are highlighted as you type, and the box's own filter toggle hides the others in every view (set `"workbench.list.defaultFindMode": "filter"` to start in that mode). It matches row names. Escape closes it.
- **Saved Filter…** (in the view's **…** menu) filters on names and details, including collapsed rows, shows `"text" · n of m` next to the view title and is remembered; **Clear Filter** removes it. **AI Diagrams** has one filter box for both: the funnel opens it, and it reads names and details.

## AI tools: MCP servers and skill

**Install MCP & Skill** (in Settings) or **Anamnesis: Enable AI Tools (MCP + Skill)** registers three local MCP servers and the Anamnesis skill for the IDE you are in, and for Claude Code when it is installed:

| IDE | MCP config | Skill |
|---|---|---|
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/skills/anamnesis/SKILL.md` |
| VS Code | User `mcp.json` (e.g. `~/Library/Application Support/Code/User/mcp.json` on macOS) | `~/.copilot/skills/anamnesis/SKILL.md` |
| Claude Code | `~/.claude.json` | `~/.claude/skills/anamnesis/SKILL.md` |

The configs hold only a local bearer token, never your Secret Key.

**`anamnesis`** (graphs and AI Context):

| Tool | What it does |
|---|---|
| `list_projects`, `graph_stats`, `search_symbols`, `get_node`, `get_neighbors`, `shortest_path`, `impact_of_change`, `god_nodes`, `query_graph` | Knowledge-graph queries |
| `context-save(project, context, mode?, removeSections?, baseVersion?, changeSummary?)` / `save_project_context(key, …)` | Save a new version. Default `merge` merges sections by heading; `removeSections` deletes obsolete ones; `replace` rewrites the whole text, only when you ask for it |
| `get_project_context(key, version?, sections?, outline?)` | Latest version, or an older one (`7`, or `-1` for the one before the latest). `sections: ["Release and publish"]` loads only those sections and their subsections (heading text or `"Parent > Child"`, case-insensitive, part of a heading matches); `outline: true` returns just the headings with token sizes. On a 24k-token AI Context, one section was under 2k tokens |
| `list_project_context_versions(key)` | Versions with date, source, mode, tokens and change summary |
| `get_project_context_versions(key, versions, format?)` | Read up to 5 versions at once (`full`, `diff` or `both`) |
| `list_project_contexts` | All project names with latest version and token estimate |
| `get_build_progress(key, version?)` | The TODO list with each item's status and the `next` item |
| `update_build_progress(key, version?, updates)` | Set items `in_progress` / `completed` / `cancelled` (in place, no new version) |

**`anamnesis-credentials`:** `list_credential_sets` (names and metadata), `get_credentials(name)` (writes a private, expiring env file and returns its path and variable names, never the values; see [Credentials for AI](#credentials-for-ai)).

**`anamnesis-diagram`** (see [AI Diagrams](#ai-diagrams)):

| Tool | What it does |
|---|---|
| `diagram_guide(topic?)` | How to write a diagram as text, by topic |
| `list_diagrams(project?, query?)` | The diagrams with pages, shapes, revision and last change |
| `get_diagram(diagram, page?, detail?, elements?, revision?)` | A diagram as text, or only its outline or some elements |
| `create_diagram(project, name, text, ops?, open?)` | A new diagram, shown in a tab |
| `edit_diagram(diagram, baseRevision, page?, ops?, text?, name?, summary?)` | Single edits that leave the rest as it is, or a new text for a page. Refused when the diagram was changed since `baseRevision` |
| `render_diagram(diagram, page?, theme?, elements?, maxSize?)` | A PNG picture and a list of what is hard to read |
| `open_diagram(diagram, elements?, in?)` | Shows it in a tab, or gives the address of a read-only page on this machine for browser tools |

The skill tells agents to read the latest version before saving, merge rather than overwrite, remove obsolete sections explicitly, and add **Mermaid diagrams** (architecture, sequences, data models, state machines) before saving. It recognises these requests:

- *Create Anamnesis Context for the project : &lt;project path&gt; and store it against the project name = &lt;project name&gt;*
- *Use Anamnesis to create AI Context for this conversation against the project name = &lt;project name&gt;*
- *Use Anamnesis and store the Context Information of the project against the key = &lt;KeyName&gt;*
- *Use Anamnesis and fetch the project context against the key = &lt;KeyName&gt;*

### One MCP gateway per IDE

Each IDE runs its own local MCP gateway on `127.0.0.1` (VS Code prefers port 17841, Cursor 17842), so agents in an IDE always use that IDE's Anamnesis settings. Windows of the same IDE share it, so reload all of them after an update of the extension.

Claude Code has one configuration for all IDEs. The port in it is a variable, `ANAMNESIS_MCP_PORT`, which each IDE sets for the Claude Code that runs in it (its extension and the terminals), so that one uses the gateway of its own IDE too. Claude Code outside the IDEs uses a shared port (17840) served by whichever IDE is open; when that IDE closes, another open IDE takes over within about a second.

Each IDE is installed separately: **Install MCP & Skill** and **Remove AI Tools** change only the IDE you run them in. Claude Code keeps the tools until you remove them from the last IDE.

### Status bar

| Item | Green | Yellow | Red |
|---|---|---|---|
| **Anamnesis Cloud** | Connected | Local mode: no credentials or cloud unreachable | Cloud rejected the Client Id / Secret Key |
| **MCP** | This IDE's MCP tools are running and answer from the cloud | Running, answering from the local store | Gateway not running |

Hover for every service and which IDE serves it; click **MCP** for **Restart MCP Gateway**, **Check Cloud Connection** and **Install MCP & Skill**.

## Companion extensions

On first start Anamnesis installs the extensions it works with, if they are missing:

| Extension | VS Code | Cursor | Why |
|---|---|---|---|
| [Mermaid Chart](https://marketplace.visualstudio.com/items?itemName=MermaidChart.vscode-mermaid-chart) | ✅ | ✅ | Renders Mermaid diagrams in AI Contexts |
| [Integrated Browser MCP](https://marketplace.visualstudio.com/items?itemName=thimo.integrated-browser-mcp) | ✅ | | Lets agents test web UIs in VS Code's browser |
| [Cursor Browser CLI](https://marketplace.visualstudio.com/items?itemName=bcharleson.cursor-browser-cli) | | ✅ | Lets agents test web UIs in Cursor's Browser Tab |

Each is installed once per IDE; one you uninstall stays uninstalled. A failed install (for example offline) is retried on the next start. **Anamnesis: Install Companion Extensions** installs any that are missing.

## Local mode (offline / no credentials)

Every feature also works without Anamnesis Cloud: when no Client Id / Secret Key is set, when the cloud is unreachable (for example behind a VPN), or when it rejects the credentials. The status bar shows **Anamnesis: Local** with the number of items waiting to upload.

| Feature | Stored in `~/.anamnesis/local/` |
|---|---|
| Knowledge graphs | `graphs/<project>.json` |
| Project Prompts | `prompts/<project>.json` (the AI-improved prompt is generated after upload) |
| Credentials for AI | `credentials.json`, encrypted (AES-256-GCM) with a machine key in `~/.anamnesis/local.key` (0600) |
| AI Context | `ai-context.json`, with versions in `ai-context-versions/<id>.json` (newest 10) |
| AI Diagrams | `diagrams/<id>.json`, with their newest 30 versions |

All MCP servers keep working; agents don't need to reconnect when the mode changes. Company-shared graphs are online only.

**Automatic upload:** when the cloud is reachable with valid credentials, local data uploads on its own (graphs → AI Context → diagrams → prompts → credentials; local versions upload oldest first). On a name clash you choose **Overwrite cloud** (for AI Context and diagrams: **Add as new cloud versions**), **Keep both** or **Skip**. Run **Anamnesis: Upload Local Data to Cloud** to start it yourself.

The local key protects the store if the files are copied on their own; it does not protect against someone with access to your OS account.

## Configuration

Most settings are edited in **Anamnesis Settings** (gear icon in the Knowledge Graphs view).

| Setting | Default | Description |
|---|---|---|
| `anamnesis.serverUrl` | `https://apigateway.anamnesis.cloud` | API base URL (no trailing slash) |
| `anamnesis.clientId` / `anamnesis.secretKey` | `""` | From Anamnesis Cloud → Settings → View Credentials. Empty = local mode |
| `anamnesis.defaultTag` | `"default"` | Graph tag loaded when none is selected |
| `anamnesis.excludeGlobs` | `[]` | Extra path prefixes to skip when scanning |
| `anamnesis.respectGitignore` | `true` | Skip files matched by the project's root `.gitignore` |
| `anamnesis.build.defaultHarness` | `auto` | Agent for Build and Chat: `auto`, `claude-code`, `cursor`, `copilot`, `codex` |
| `anamnesis.build.claudeCode`, `.cursor`, `.copilot`, `.codex` | `{}` | Each agent's model, effort and mode (edit them in Settings → Build) |
| `anamnesis.build.defaultPrompt` | `""` | Default Prompt for BUILDING Project; empty = the IDE default |
| `anamnesis.build.terminalPasteDelayMs` | `2500` | Wait before typing the prompt into a terminal CLI (Claude Code, Codex) |
| `anamnesis.credentials.exportTtlMinutes` | `15` | Minutes a credential set given to an agent stays on disk as an env file (1–1440) |
| `anamnesis.aiContext.autoRefreshSeconds` | `10` | Seconds between refreshes of the plan progress in the AI Context preview while a plan is being built (`0` = off, minimum 5) |

## Supported project types

Anamnesis scans a workspace folder into **one unified graph** per project. Extractors run in parallel, and edges link code, config, build and documentation layers.

### Application and backend code

| Project type | Typical repos | What the graph captures |
|---|---|---|
| **Node / TypeScript / JavaScript** | SPAs, APIs, VS Code extensions, React/Vue apps | Classes, interfaces, functions, methods, imports, calls |
| **Java** | Spring, OSGi, AEM Sling Models, microservices | Classes, interfaces, methods, imports, method invocations |
| **Maven (Java)** | Multi-module Java/Maven monorepos | Coordinates, parent POM, modules, dependencies, plugins, properties, profiles, linked to `.java` nodes |
| **HTML (plain)** | Static sites, non-AEM templates | Tags, attributes, script blocks |

A Spring Boot repo gets Java class/method graphs **and** Maven module and dependency graphs in the same project graph.

### Adobe Experience Manager (AEM)

| Layer | File patterns | What the graph captures |
|---|---|---|
| **HTL / Sightly** | `.html` under `apps/.../components/`, or any file with `data-sly-*` | Component path, Sling Model bindings (`data-sly-use`), includes, templates, resources |
| **AEM Content XML** | `.content.xml` under component paths | Component metadata, `_cq_dialog` / design dialog, tabs and fields, JCR property names, clientlibs, `sling:resourceSuperType` |
| **Java (Sling Models)** | `core/src/.../*.java` | Model classes linked from HTL via `uses_model` |
| **Maven** | `ui.apps/pom.xml`, root `pom.xml` | HTL validator plugins, Sling dependencies, module structure |

An AEM project produces a graph connecting `header.html` → `HeaderModel` → `_cq_dialog` fields → `./headerTitle` → Maven modules, so agents find components, dialogs and models without blind grep.

### Infrastructure and DevOps

| Project type | File patterns | What the graph captures |
|---|---|---|
| **Apache Web Server** | `.conf`, `.any` (vhosts, dispatcher farms) | VirtualHosts, domains, SSL certs, proxy targets, balancers, backends, modules |
| **NGINX** | `.conf`, `.upstream.conf` | Server blocks, domains, upstreams, backends, locations, SSL, snippets |
| **Bash** | `.sh`, `.bash`, shebang scripts | Functions, commands, env vars, deploy targets |
| **Jenkins** | `Jenkinsfile`, `Jenkinsfile.*`, `*.jenkinsfile` | Pipelines, stages, steps, environment, deploy servers, Git repos |

Apache and NGINX configs are detected by path (`sites-available`, `nginx`, `upstreams`, …) and directive syntax.

### Architecture documentation

| Project type | File patterns | What the graph captures |
|---|---|---|
| **Markdown architecture** | `.md` | Projects, modules, API routes, Mermaid flows, cross-project `uses` edges |

### Extractors reference

| Technology | File patterns | Graph entities |
|---|---|---|
| TypeScript / JavaScript | `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` | classes, interfaces, functions, methods, imports, calls |
| Java | `.java` | classes, interfaces, methods, imports, invocations |
| Maven | `pom.xml`, `*.pom` | `maven_project`, modules, dependencies, plugins, properties, profiles |
| HTL / Sightly (AEM) | `.html` with `data-sly-*` or under `apps/.../components/` | `htl_component`, `htl_use_model`, `htl_include`, `htl_template`, tags |
| AEM Content XML | `.content.xml` under AEM component paths | `aem_component`, `aem_dialog`, `aem_dialog_tab`, `aem_dialog_field`, `aem_property`, `aem_clientlib` |
| HTML | `.html`, `.htm` (non-HTL) | tags, attributes, script blocks |
| Apache Web Server | `.conf`, `.any` | vhosts, domains, SSL, proxies, backends, modules |
| NGINX Server | `.conf`, `.upstream.conf` | server blocks, upstreams, backends, locations |
| Markdown Architecture | `.md` | projects, modules, API routes, mermaid flows |
| Bash | `.sh`, `.bash`, shebang scripts | functions, commands, env vars, deploy targets |
| Jenkins Pipeline | `Jenkinsfile`, `*.jenkinsfile` | pipeline, stages, steps, environment |

- **Maven** is detected by the `pom.xml` filename or a Maven `<project>` / `modelVersion` in `.xml` files (not AEM `.content.xml`).
- **HTL** is detected under `apps/.../components/` or by `data-sly-*` directives, and takes precedence over plain HTML.
- **AEM `.content.xml`** is detected for JCR content under `jcr_root/apps/`.

For Java/Maven/AEM repos, add build output folders to `anamnesis.excludeGlobs` to avoid duplicate nodes:

```json
"anamnesis.excludeGlobs": ["target/", "dist/", "node_modules/"]
```

`dist/`, `build/`, `out/`, `.git/` and `node_modules/` are always skipped.

## Anamnesis Cloud

Create an account at [anamnesis.cloud](https://anamnesis.cloud) to keep graphs, AI Context versions, diagrams, prompts and credentials in the cloud and share graphs within your company. The web portal shows the same AI Context records, versions and compare views.

## About SharadTech

Anamnesis is a product of [SharadTech](https://sharadtech.com) (Sharad Tech Ltd.), which designs, builds, deploys and supports AI agents for businesses. Read [how Anamnesis was built](https://sharadtech.com/work/anamnesis.html), or [ask for a quotation](https://sharadtech.com/get-a-quote.html) for an agent of your own.

## License

MIT

Icons in the AI Context preview are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Screenshots show sample data.

The extension contains parts by others: [resvg](https://github.com/yisibl/resvg-js) (MPL-2.0, unchanged), which draws the pictures for `render_diagram`, and the [Liberation Sans](https://github.com/liberationfonts/liberation-fonts) fonts (SIL Open Font License 1.1, text in `media/fonts`).
