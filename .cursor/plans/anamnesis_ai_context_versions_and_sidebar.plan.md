---
name: Anamnesis AI Context versions + sidebar filters/account panel
overview: "Developed directly on stage (st-ck-server, st-ck-client) and main (st-anamnesis-vscode-extension). REQ-1: versioned AI Context (merge-by-default MCP saves, versioned manual edits, server keeps >= 10 versions, side-by-side compare in IDE + web, MCP read/compare past versions, skill asks for Mermaid). REQ-2: text filter per sidebar view, new account/status panel with MCP Tools & Skills popup, Projects -> Knowledge Graphs, token count instead of preview (IDE + web). Spans st-ck-server, st-anamnesis-vscode-extension, st-ck-client; tested locally against https://my-local.campaignking.ai with the dev keys."
todos:
  - id: server-versioning
    content: "st-ck-server: versions collection + head fields, version service (merge/replace/edit/restore, stale check, retention >= 10, lazy v1 backfill), token counting, REST endpoints (ext + portal), MCP tools (merge default, read/list/compare versions), merge + diff helpers, test script."
    status: completed
  - id: ext-core
    content: "Extension core: contextMerge.ts, contextTokens.ts, localStore versions (keep 10), cloudApi/api.ts version calls + feature detection, graphQuery local MCP tools (same names/schemas as server), sync uploads local versions."
    status: completed
  - id: ext-ai-context-ui
    content: "Extension AI Context UI: token count in tree, versions as children, compare (native diff + rendered side by side), restore, edit panel sends baseVersion with stale-conflict handling."
    status: completed
  - id: ext-sidebar
    content: "Extension sidebar: live text filter for all 4 views, new Account webview view above Knowledge Graphs, MCP Tools & Skills popup, rename Projects -> Knowledge Graphs."
    status: completed
  - id: ext-skill
    content: "Extension skill (aiTools.ts SKILL.md) + server tool descriptions: merge default, explicit replace only, removeSections, versions, Mermaid diagrams before saving."
    status: completed
  - id: client-web
    content: "st-ck-client AIContext.tsx: tokens instead of characters, version chip, history list, side-by-side compare dialog (diff + rendered), restore, edit with baseVersion + 409 handling."
    status: completed
  - id: test-local
    content: "Tests: extension tsc + npm test (+ new tests), server tsc + merge script + curl suite against local API, client build/lint; package 1.4.14-SNAPSHOT, install in Cursor with dev keys, deploy MCP + skill, verify MCP via Cursor gateway, verify web via browser; hand back for key revert."
    status: in_progress
isProject: false
---

# Anamnesis: versioned AI Context + sidebar improvements

Plan for REQ-1 and REQ-2. Nothing has been implemented yet. Work happens **directly on each repo's development branch** (no feature branches):

| Repo | Branch | Notes |
|---|---|---|
| `st-ck-server` | `stage` (exists; currently checked out, in sync with `origin/stage`) | Commit straight to `stage`. |
| `st-ck-client` | `stage` (exists; currently checked out, in sync with `origin/stage`) | Commit straight to `stage`. |
| `st-anamnesis-vscode-extension` | `main` (currently checked out, in sync with `origin/main`; 1.4.14-SNAPSHOT, commit `3834ce4`) | Commit straight to `main`. Jenkins Release builds from `main`. |

Before starting, I run `git pull --ff-only` on each of these branches so that I begin from the latest remote state. I will commit locally. I will not push any of these branches, run a Jenkins release or publish until you say so. Pushing `stage` in st-ck-server / st-ck-client may trigger stage builds or deploys, so that waits for your go-ahead as well.

---

## 0. Decisions for your review

Each decision has a recommendation, and the rest of this plan assumes it. Change any of them before you give the green signal.

| # | Question | Recommendation | Alternative |
|---|---|---|---|
| D1 | **Filter text box (REQ-2.1).** The sidebar views are native VS Code TreeViews, and VS Code has no API to put a text box inside a TreeView. | Add a **$(filter) Filter** button to each view's title bar. It opens a text box (VS Code `InputBox`) that filters the tree **live as you type**. The active filter shows next to the view title (`"jen" · 3 of 41`), and a **$(clear-all) Clear filter** button appears while a filter is on. Each view keeps its own filter until you clear it. All native tree features keep working: context menus, inline buttons, keyboard navigation, accessibility. | Rewrite all 4 views as webviews so the text box sits inside the view. That is about 3x the work and loses the native context menus, inline actions and keyboard/screen-reader behaviour, which would have to be rebuilt in HTML. |
| D2 | **How "merge" works (REQ-1.1, 1.7).** | **Deterministic Markdown section merge on the server.** The agent (an LLM already) reads the latest version and sends only the sections it changed or added, using the same headings. It lists obsolete sections in `removeSections`. Sections it doesn't mention stay as they are. The response reports exactly what was replaced, added, removed and kept. `mode: "replace"` writes a whole new version and is used only when the user explicitly asks for a rewrite. | Server-side LLM merge (OpenAI via the existing prompt queue). Rejected for now: it is slow and asynchronous, it costs money on every save, its results are not reproducible, and it can silently drop facts. It could be added later as `mode: "ai-merge"`. |
| D3 | **Retention (REQ-1.3).** | Keep the **newest 10 versions** per project. The env var `ANAMNESIS_AI_CONTEXT_KEEP_VERSIONS` (default 10, values below 10 are raised to 10) allows more. Version numbers keep increasing (v1…v57); older versions are pruned. | Time-based retention (for example, everything from the last 30 days plus at least 10). |
| D4 | **Token count (REQ-2.4).** | Use the `o200k_base` tokenizer (the `gpt-tokenizer` npm package, pure JS). The server computes the count at save time and stores it. The extension uses the same library only for local-mode records. Labels say `≈12.4k tokens`. The tooltip notes that this is an estimate and that other models' tokenizers differ, and shows the share of 32k / 128k / 200k / 1M context windows. | A `chars / 4` heuristic (no dependency, less accurate). Or Anthropic's `count_tokens` API, which needs an Anthropic API key on the server and a network call per save. |
| D5 | **Compare UI in the IDE (REQ-1.4).** | Both: (a) VS Code's **native side-by-side diff editor** on the Markdown text, and (b) a **"Rendered side by side"** webview with two rendered columns (Markdown, tables and Mermaid) and synced scrolling. | Only one of the two. |
| D6 | **"MCP tools and Skills" popup (REQ-2.2).** | Opens as an editor tab (a webview "popup"). It lists the tools that this IDE's gateway **actually serves right now** (live `tools/list` on `anamnesis` and `anamnesis-credentials`, so the list includes the cloud tools when connected). It also lists the **Anamnesis skill files** installed for this IDE and for Claude Code, with path, description, Open and Reinstall. | Also list every other skill in `~/.cursor/skills` and `~/.claude/skills`, not only Anamnesis's. |
| D7 | **Versions in the AI Context tree.** | Each project row can be expanded to show its versions (`v12 · 2 h ago · MCP merge · ≈12.4k`). Right-click a version for View / Compare with latest / Compare with… / Restore as new version. | Versions only inside the AI Context panel (History button). |
| D8 | **Manual edit when someone else saved meanwhile (REQ-1.2).** | The editor sends `baseVersion`. If the server is already ahead, it returns `409`, and the UI offers **Compare** / **Save as new version anyway** / **Cancel**. | Always save on top without asking ("last writer wins", but still versioned, so nothing is lost). |

---

## 1. Current state

- **Server.** `AnamnesisAiContextModel.ts` stores one row per project in `AN-<companyId>-<userId>-ai-context` (`projectName` unique, `context`, `createdBy`, `updatedBy`, timestamps). `upsertAiContext()` overwrites the text, so there is no history. Three entry points write to it:
  - Extension REST: `AnamnesisAiContextController.ts` (`/anamnesis-vscode-ext/ai-context`, Client Id / Secret Key).
  - Portal REST: `AnamnesisPortalAiContextController.ts` (`/anamnesis/ai-context/:ownerId/:id`, session auth; owner or admin edits, admin deletes).
  - MCP: `AnamnesisMcpHandler.ts` (`context-save`, `save_project_context`, `get_project_context`, `list_project_contexts`).
- **Extension.**
  - In cloud mode, MCP tools are relayed from the server. In local mode, they are answered by `graphQuery.ts` (`LOCAL_GRAPH_TOOLS`) over `localStore.ts` (`~/.anamnesis/local/ai-context.json`).
  - The trees in `extension.ts` (`ProjectsProvider`, `ProjectPromptsProvider`, `CredentialsProvider`, `AiContextProvider`) are native TreeViews.
  - The user/key header is a `UserHeaderTreeItem` at the top of Projects. The local-mode banner is repeated at the top of every view.
  - AI Context rows show the first 80 characters as a preview.
  - The skill text comes from `skillContent()` in `aiTools.ts`.
- **Web.** `modules/Anamnesis/AIContext.tsx` shows `"8.4k characters"`. The list comes from the server's `$strLenCP` aggregate, and editing is a plain PUT.
- **Local dev.** The extension's API endpoint is `https://apigateway-local.campaignking.ai` (local st-ck-server on :8080, under nodemon). The local server uses `ENV_TYPE=Stage`, so **it writes to the shared stage `stdb`**. Because nodemon watches `src/`, throwaway scripts go in `st-ck-server/scripts/`.

---

## 2. Design

### 2.1 Data model (server; local store mirrors it)

```mermaid
erDiagram
  AI_CONTEXT_HEAD ||--o{ AI_CONTEXT_VERSION : "has (newest 10 kept)"
  AI_CONTEXT_HEAD {
    ObjectId _id
    string projectName "unique (existing)"
    string context "= latest version text (kept for old clients)"
    int version "latest version number (new; 0 = legacy)"
    int tokens "o200k estimate (new)"
    int size "characters (new)"
    string updatedBy
    date updatedAt
  }
  AI_CONTEXT_VERSION {
    ObjectId contextId "-> head _id"
    int version "unique with contextId"
    string projectName
    string context "full snapshot"
    int size
    int tokens
    string source "mcp | ide | portal | sync | restore | legacy"
    string mode "merge | replace | edit | restore"
    int baseVersion
    string changeSummary
    object mergeReport
    string createdBy
    date createdAt
  }
```

- The existing head collection stays and still holds the latest text in `context`, so **old clients keep working unchanged** (1.4.13 extensions and the current portal).
- Versions go in a new collection per owner, `AN-<companyId>-<userId>-ai-context-versions`, with a unique index `{contextId:1, version:-1}`. Each version stores the full text, not a diff. Worst case is 10 × 500 KB per project.
- **Legacy records** get `v1` lazily: the first versioned read or write copies the head text into `v1` (`source: "legacy"`, `createdAt = head.updatedAt`). There is no bulk migration, so only records that are actually used get touched.
- Deleting an AI Context deletes its versions.

### 2.2 Save flow (every write path goes through one service)

The new `src/db/modules/anamnesis/AnamnesisAiContextVersionService.ts` exports `saveAiContextVersion({ companyId, ownerId, actorId, id | projectName, context, mode, removeSections, baseVersion, changeSummary, source, force })`.

```mermaid
sequenceDiagram
  participant C as Caller (MCP / IDE / portal / sync)
  participant S as Version service
  participant H as Head collection
  participant V as Versions collection
  C->>S: save(mode, context, baseVersion?, removeSections?)
  S->>H: load head (exact name, else single case-insensitive match)
  S->>V: ensure v1 exists for legacy head
  alt mode = merge (MCP default)
    S->>S: mergeMarkdown(latest, incoming, removeSections)
  else replace / edit / restore
    S->>S: new text = incoming
    S-->>C: 409 if baseVersion < latest and not force (edit/replace only)
  end
  S->>S: unchanged? return current version, no new row
  S->>V: insert version N+1 (unique index stops races)
  S->>H: update head where version = N (set text, tokens, size, version N+1)
  Note over S,H: if head changed meanwhile: delete N+1 row, retry (max 3)
  S->>V: prune versions older than newest KEEP (>= 10)
  S-->>C: {version, latestVersion, tokens, mergeReport, unchanged?}
```

- `merge` merges into whatever is **latest at write time**. If `baseVersion` is older, the response says `concurrentChange: true, mergedOnto: N`.
- The 500,000-character limit also applies to the merged result.
- A rename in the portal (name only) updates the head without a new version. A version is created whenever the text changes.

### 2.3 Merge algorithm (`aiContextMerge.ts`, identical copy in server and extension)

1. Parse both texts into a section tree using ATX headings (`#`…`######`), ignoring headings inside fenced code blocks. Text before the first heading is the *preamble*.
2. A section's key is its normalised heading path (for example `Local mode > Sync`): case, whitespace and trailing `:` are ignored.
3. For each incoming section:
   - **Same key in base:** replace that section's own body. Child sections are merged the same way, recursively.
   - **New key:** insert it after the last matched sibling (keeping the incoming order), otherwise at the end of its parent.
4. A non-empty incoming preamble replaces the base preamble. This is where the `Source path:` / `Last updated:` header lines live.
5. Each entry in `removeSections` (a heading or a heading path) deletes that section and its children. An entry that matches nothing produces a warning.
6. If the incoming text has no headings at all, it is appended as `## Update <ISO date>`, and a warning tells the agent to use headings next time.
7. The result includes `mergeReport { replaced[], added[], removed[], keptUnchanged[], warnings[] }`. The agent can see what survived and call again with `removeSections` if something should go.

The algorithm has shared fixture-based tests (`fixtures/merge/*.json`, the same files in both repos) so the server and local mode behave the same.

### 2.4 API additions (server)

**Extension routes** (`/anamnesis-vscode-ext`, Client Id / Secret Key):

| Method | Path | Notes |
|---|---|---|
| POST | `/ai-context` | Body adds optional `mode` (default `replace` for compatibility with old clients), `baseVersion`, `removeSections`, `changeSummary`, `source`. Returns `version`, `tokens`, `mergeReport`. |
| PUT | `/ai-context/:id` | Edit = new version. Optional `baseVersion` and `force`. Returns `409 {latestVersion}` if stale. |
| GET | `/ai-context` | Rows add `version` and `tokens`. With `?summary=1` the text is omitted (the new extension uses this). |
| GET | `/ai-context/:id` | Adds `version`, `tokens`, `versionsKept`. |
| GET | `/ai-context/:id/versions` | Metadata only: version, createdAt, createdBy, source, mode, size, tokens, changeSummary. |
| GET | `/ai-context/:id/versions/:version` | One version with its text. |
| POST | `/ai-context/:id/versions/:version/restore` | Copies that version's text as a new latest version. |

**Portal routes** (`/anamnesis/ai-context/:ownerId/:id/...`): the same `versions`, `versions/:version` and `restore` endpoints. PUT accepts `baseVersion`. Restore follows the edit rule: owner or Anamnesis admin. List summaries add `version` and `tokens`. Rows without stored `tokens` are computed once and saved.

New server dependencies: `gpt-tokenizer` (token counts) and `diff` (jsdiff, for MCP diff output).

### 2.5 MCP tools (server `AnamnesisMcpHandler.ts` and local `graphQuery.ts`, same names and schemas)

| Tool | Change |
|---|---|
| `context-save(project, context, mode?, removeSections?, baseVersion?, changeSummary?)` | **Default `mode: "merge"`.** Always creates a new version. The description says to read the latest version first, to send changed or new sections with their exact headings, to use `removeSections` for obsolete information, and to use `replace` **only** when the user explicitly asks for a fresh rewrite. It also recommends Mermaid diagrams. |
| `save_project_context(key, …same)` | Same as `context-save`. |
| `get_project_context(key, version?)` | Returns the **latest** version by default. `version` is absolute (`7`) or relative (`-1` = the one before latest). Response: `version`, `latestVersion`, `versionsAvailable[]`, `tokens`, `updatedAt`, `context`. |
| `list_project_context_versions(key)` **new** | Version metadata (no text), so the agent can pick which versions to read. |
| `get_project_context_versions(key, versions[2..5], format?)` **new** | Reads several versions at once (REQ-1.6). `format`: `full` (texts), `diff` (unified diff between consecutive requested versions, cheaper in tokens) or `both`. Output is capped at about 400k characters, with a truncation note. |
| `list_project_contexts` | Adds `version` and `tokens` to each row. |

Because cloud-mode tools are relayed from the server, IDEs still on 1.4.13 get the new tools and behaviour once the server is deployed. Local mode needs the new extension.

### 2.6 Skill update (REQ-1.8): `skillContent()` in `aiTools.ts`

Changes to the "AI Context" section:

- **Before any save:** call `get_project_context` to read the latest version. Save with the default **merge**, sending only changed or new sections and listing obsolete ones in `removeSections`. Set a short `changeSummary`. Use `mode: "replace"` only when the user explicitly says to write it fresh or not to merge.
- **Diagrams:** before saving, add **Mermaid diagrams wherever they apply**. Examples:
  - `flowchart` for architecture and component wiring
  - `sequenceDiagram` for request, auth and sync flows
  - `erDiagram` / `classDiagram` for data models
  - `stateDiagram-v2` for lifecycles
  
  Keep them small, quote labels that contain special characters, use `<br/>` for line breaks, and use fenced `mermaid` blocks. Use tables for settings and ports.
- **Versions:** when the prompt asks for older versions ("previous version", "v7", "what changed since…"), use `list_project_context_versions`. To compare, use `get_project_context_versions(..., format: "diff")`.
- Update the tool list accordingly. The skill is rewritten on every activation and by **Install MCP & Skill** (Cursor `~/.cursor/skills/anamnesis/SKILL.md` and Claude Code `~/.claude/skills/anamnesis/SKILL.md`).

### 2.7 Token count (REQ-2.4)

- The server stores `tokens` (o200k estimate) on the head and on every version.
- In the IDE, an AI Context row reads `≈12.4k tokens` (plus ` · local` when unsynced). The tooltip shows the exact number, the characters, the version, and the share of 32k / 128k / 200k / 1M context windows.
- In the web page, the tile and table "size" becomes `≈12.4k tokens`, and characters move to the tooltip.
- Local-mode records are counted in the extension with the same library. I will measure the VSIX size impact; if the encoder adds more than about 3 MB, it gets loaded lazily from a separate chunk.

---

## 3. Changes per repo

### 3.1 st-ck-server

| File | Change |
|---|---|
| `src/db/modules/anamnesis/schema/AnamnesisAiContextSchema.ts` | Add `version`, `tokens`, `size`. |
| `src/db/modules/anamnesis/schema/AnamnesisAiContextVersionSchema.ts` **new** | Version schema and indexes. |
| `src/db/modules/anamnesis/models/AnamnesisAiContextVersionModel.ts` **new** | Dynamic model per owner (same pattern as the head model). |
| `src/db/modules/anamnesis/AnamnesisAiContextVersionService.ts` **new** | Save, ensureV1, list, get, restore, prune, delete-with-versions. |
| `src/helpers/anamnesis/aiContextMerge.ts` **new** | Merge (section 2.3). |
| `src/helpers/anamnesis/aiContextTokens.ts` **new** | Token count. |
| `models/AnamnesisAiContextModel.ts` | `upsertAiContext` / `updateAiContextById` / `createAiContext` delegate to the service. Summaries return `version` and `tokens`. |
| `AnamnesisAiContextController.ts`, `AnamnesisPortalAiContextController.ts` | New fields, the 409 stale check, and the versions / restore handlers. |
| `AnamnesisVscodeExtRoutes.ts`, `AnamnesisRoutes.ts` | New routes, with the same auth middleware as existing AI Context routes. |
| `AnamnesisMcpHandler.ts` | Tool changes from section 2.5. |
| `scripts/test-ai-context-merge.ts` **new** (+ `scripts/fixtures/merge/`) | Fixture tests, run with ts-node. They live outside `src/` so nodemon doesn't restart. |

### 3.2 st-anamnesis-vscode-extension

| File | Change |
|---|---|
| `package.json` | **Views:** new `anamnesis.account` (`type: "webview"`) placed first; `anamnesis.projects` renamed to **"Knowledge Graphs"** (the view id stays, so your layout is kept). **Commands:** `filter*` / `clearFilter*` for the 4 views; `showAiContextHistory`, `compareAiContextVersions`, `compareAiContextWithPrevious`, `compareAiContextRendered`, `restoreAiContextVersion`, `openToolsAndSkills`. **Menus:** `view/title` and `view/item/context`. **Dependencies:** `diff`, `gpt-tokenizer`. Version stays 1.4.14-SNAPSHOT. |
| `src/treeFilter.ts` **new** | Per-view filter state (globalState): live InputBox with a 150 ms debounce, case-insensitive match on label, description and tags. Sets `TreeView.description`, `TreeView.message` and the context key `anamnesis.filter.<view>`. |
| `src/extension.ts` | Providers apply the filter, and "no match" rows say `No items match "x"`. The user header and local-mode banner rows move to the account panel. "Projects" texts become "Knowledge Graphs" ("No knowledge graphs yet"). AI Context rows show tokens and have version children. New commands are registered. |
| `src/accountView.ts` **new** | WebviewViewProvider for the account panel. Shows: user name (+ email and role in the tooltip), **key name**, **Cloud status** (green Connected to `<host>` / yellow Local `<reason>` + pending count / red Auth failed), MCP gateway status (port, mode, owner or follower), and icon buttons for **MCP Tools & Skills**, Check Connection, Settings and Sync. It refreshes on mode changes and with the existing 15 s health refresh. |
| `src/toolsPanel.ts` **new** | The "popup" (section 0, D6). It runs `tools/list` against this IDE's own gateway (`/graph/mcp` and `/mcp`, using the bearer token from `credentials-mcp.json`) and groups tools by server with descriptions and parameters. It also shows the skill files with Open and Reinstall. |
| `src/contextMerge.ts`, `src/contextTokens.ts` **new** | Copies of the server helpers. |
| `src/localStore.ts` | `ai-context-versions/<id>.json` keeps the newest 10. `saveAiContext` / `updateAiContext` take `mode`, `baseVersion`, `removeSections`, `changeSummary` and return `version`, `tokens`, `mergeReport`. Restore is added. |
| `src/cloudApi.ts`, `src/api.ts` | Version endpoints. **Feature detection:** if the server returns 404 on `/versions` (an old prod server), version UI is hidden and tokens are computed locally. |
| `src/graphQuery.ts` | Local MCP tools matching section 2.5 (merge default, version read and compare, diff). |
| `src/sync.ts` | Uploads local versions oldest-first as new cloud versions (`source: "sync"`), so history survives. The "Overwrite cloud" conflict choice becomes "Add as new cloud version(s)". |
| `src/aiContextPanel.ts` | View mode shows a version badge, tokens, and **History** / **Compare** buttons. Edit mode sends `baseVersion` and handles 409 (D8). |
| `src/aiContextVersions.ts` **new** | `TextDocumentContentProvider` for the `anamnesis-ai-context:` scheme plus `vscode.diff` (title `proj v3 ↔ v5`). Also the rendered side-by-side webview, reusing the panel's Markdown/Mermaid renderer. |
| `src/aiTools.ts` | Skill text (section 2.6). |
| `test/merge.test.ts` **new**, `test/local.test.ts`, `test/cloud.test.ts`, `test/fakeCloud.ts` | Merge fixtures, local retention, local MCP tools, cloud version calls, old-server fallback. |
| `README.md`, `CHANGELOG.md` | Document the features. |

### 3.3 st-ck-client

| File | Change |
|---|---|
| `src/modules/Anamnesis/AIContext.tsx` | Tokens instead of characters (tile, table and sort-by-size). Version chip `v12`. The view dialog gets a **History** tab (versions list, pick two → Compare). Edit sends `baseVersion` and handles 409 with Compare / Save anyway / Cancel. |
| `src/modules/Anamnesis/AIContextCompare.tsx` **new** | Full-screen dialog with two columns, each with a version picker in its header. A toggle switches between **Diff** (jsdiff `diffLines`, aligned rows, added/removed highlighted) and **Rendered** (two `MarkdownPreview` columns with Mermaid and synced scroll). A **Restore this version** button appears for the owner or an admin. |
| `package.json` | Add `diff` and `@types/diff`. |
| `src/state/dictionary/dictionarySlice.ts` | New labels, if the page uses the dictionary for them. |

---

## 4. Requirement traceability

| Req | Covered by |
|---|---|
| 1.1 MCP update = new version, merge unless explicitly told to replace | 2.2, 2.3, 2.5 (`mode` default `merge`) |
| 1.2 Manual edits in IDE / web = new version on top | PUT = `edit` version; 3.2 `aiContextPanel.ts`; 3.3 `AIContext.tsx`; D8 |
| 1.3 Server versioning, keep >= 10 | 2.1, 2.2 prune, D3 |
| 1.4 Side-by-side compare in IDE + web | D5, `aiContextVersions.ts`, `AIContextCompare.tsx` |
| 1.5 MCP reads latest by default, past versions on request | `get_project_context(key, version?)`, `list_project_context_versions` |
| 1.6 MCP reads several versions to compare | `get_project_context_versions(key, versions[], format)` |
| 1.7 Merge with existing and delete irrelevant information | 2.3 (`removeSections`, `mergeReport`), skill guidance |
| 1.8 Skill recommends Mermaid before saving | 2.6, plus the save tool descriptions |
| 2.1 Text filter per view | D1, `treeFilter.ts` |
| 2.2 Panel above Projects: user, key, cloud/local, tools & skills popup | `accountView.ts`, `toolsPanel.ts`, D6 |
| 2.3 Projects → Knowledge Graphs | `package.json` view name and tree texts |
| 2.4 Tokens instead of preview (IDE + web) | 2.7, D4 |

---

## 5. Compatibility and rollout order

- **Old extension (1.4.13) against the new server:** REST saves become `replace` versions with `source: "ide"`, cloud MCP gets the new tools, and the `context` field is still returned. Nothing breaks.
- **New extension against the old prod server:** feature detection hides version UI, and tokens are computed locally. Filters, the account panel and the rename work regardless.
- **Production rollout (not part of this task, needs your go-ahead):**
  1. Merge server `stage → main` and deploy it.
  2. Do the same for the client.
  3. Release the extension: push `main`, run Jenkins Release 1.4.14 with `NEXT_DEV_VERSION=1.4.15-SNAPSHOT`, then Publish.
  4. Run `git pull --ff-only origin main` locally to pick up the version bump that Jenkins pushes.
- **AI Context records:** after implementation, I will update the `st-anamnesis-vscode-extension`, `st-ck-server` and `st-ck-client` records with the new merge tool. I will do that **after** your keys point back to production, so the records don't land in stage.

---

## 6. Testing plan (local)

1. **Static and unit checks.**
   - Extension: `npx tsc --noEmit`, `npm test` (the existing 24 tests plus the new ones), `npm run build`.
   - Server: `npx tsc --noEmit`, `npx ts-node scripts/test-ai-context-merge.ts`.
   - Client: `npm run build`, `npm run lint`.
2. **Server API against the running local server** (`https://apigateway-local.campaignking.ai`, dev Company ID / Secret Key; nodemon picks up the changes). A curl suite with a test project `zz-anamnesis-version-test` covers:
   - create → v1
   - merge (replace a section, add one, remove one) → v2 with the expected `mergeReport`
   - `replace` → v3
   - stale edit → 409
   - 12 saves → exactly 10 kept
   - restore
   - versions list and get
   - tokens present
   - an unchanged save creates no version
   - portal endpoints with a session
   
   Test records are deleted at the end. **Note:** the local server writes to the shared stage `stdb`, under company `6894bbbf2fa637e7711c3d99` only.
3. **Extension SNAPSHOT in Cursor.**
   - `npm run package` → `anamnesis-1.4.14-SNAPSHOT.vsix`, then `cursor --install-extension … --force`.
   - In Cursor's user settings, set `anamnesis.serverUrl = https://apigateway-local.campaignking.ai`, plus `anamnesis.clientId` / `anamnesis.secretKey` = the dev keys. I assume the Company ID you gave is the Client Id; **Check Connection** will confirm it.
   - VS Code settings stay untouched.
   - **You will need to reload the Cursor windows** (Developer: Reload Window). That also restarts this Claude Code session in Cursor, so I will stop at that point, and you tell me to continue afterwards.
4. **MCP and skill deployment.**
   - Run **Anamnesis: Install MCP & Skill** (or let activation do it). Check that `~/.cursor/mcp.json`, `~/.cursor/skills/anamnesis/SKILL.md` and `~/.claude/skills/anamnesis/SKILL.md` contain the new text.
   - Call every AI Context tool through **Cursor's own gateway** (`127.0.0.1:17842`) with a small MCP client script, in both cloud mode and local mode (local mode by blanking the URL temporarily).
   - Claude Code's shared port 17840 may still be owned by VS Code (production settings), so I won't rely on this session's `anamnesis` tools for stage tests.
5. **Sidebar UI.** I'll check the filters, account panel, popup, rename, token labels, version children, both compare views, restore, and edit conflicts. Where I can't see the Cursor sidebar myself, I'll use macOS screenshots (if Screen Recording permission allows), otherwise I'll give you a short checklist.
6. **Web.** Open `https://my-local.campaignking.ai/#/anamnesis/ai-context` in the integrated browser and check tokens, history, both compare modes, restore, and 409 on edit. If the browser isn't logged in, you'll be asked to log in.
7. **Hand back.** I'll list what passed and failed. You then revert the Cursor keys and server URL to production yourself (the previous URL was `https://apigateway.anamnesis.cloud`).

---

## 7. Risks and notes

- **Agents expecting "omit = delete".** Merge keeps sections that the agent leaves out. Mitigations: `keptUnchanged` in the report, the skill text, and the tool description all say to use `removeSections`.
- **Token numbers are estimates** (o200k). Claude and other models tokenize differently. The UI says so.
- **Shared stage DB** during tests (see 6.2). Only the test company's records are touched, and only lazily.
- **Cursor reload** interrupts this session (6.3).
- **Merge code exists twice** (server and extension). There is no shared package today; the shared fixtures keep the two copies in step.
- **Not in scope:** LLM-based merge, Mermaid syntax validation on save, version diffs for Prompts and Credentials, and production deployment.

---

## 8. Progress (2026-12-11)

**Implemented and committed locally (not pushed):**

| Repo | Branch | Commit |
|---|---|---|
| st-ck-server | `stage` | `481cb52` Version Anamnesis AI Context: merge saves, history, compare and restore |
| st-ck-client | `stage` | `d325709` AI Context page: token counts, version history, side-by-side compare |
| st-anamnesis-vscode-extension | `main` | `32a9df4` Versioned AI Context, sidebar filters, Account panel and MCP tools popup |

**Verified:**
- Server: `tsc` clean; merge fixtures 15/15; end-to-end against the local API (REST + MCP) 26/26; 6 concurrent merges keep every section; legacy record gets v1 lazily without changing its text or updatedAt.
- Extension: `tsc` clean; `npm test` 46/46 (was 24); `anamnesis-1.4.14-SNAPSHOT.vsix` (3.8 MB, was 1.5 MB: o200k token table) installed in Cursor.
- Web (Cursor Browser Tab, https://my-local.campaignking.ai/#/anamnesis/ai-context): tokens + version chip, History, Compare (Diff and Rendered with Mermaid), edit conflict (Compare with unsaved edit, Save anyway -> v5), Restore v1 -> v6.

**Test setup in place:** Cursor user settings point at `http://localhost:8080` with the dev keys (previous values: serverUrl `https://apigateway.anamnesis.cloud`, clientId `68e7e71c4dca411ccca4142c`; secret not copied). Use `http://localhost:8080`, not `https://apigateway-local.campaignking.ai`: the local nginx answers the MCP SDK's follow-up POSTs with a bare 400 (curl works), so the gateway's cloud relay would fail there.

**Remaining (after reloading Cursor):**
1. Check `cursor --list-extensions --show-versions` shows 1.4.14-SNAPSHOT running (gateway headers on 127.0.0.1:17842).
2. MCP through Cursor's gateway (port 17842, token in `~/.anamnesis/credentials-mcp.json`): tools/list includes the 6 AI Context tools; merge save, read -1, versions diff; local mode by blanking serverUrl temporarily.
3. Skill files rewritten: `~/.cursor/skills/anamnesis/SKILL.md`, `~/.claude/skills/anamnesis/SKILL.md` (contain "removeSections", "```mermaid").
4. Sidebar UI: Account panel, MCP Tools & Skills popup, filters on 4 views, Knowledge Graphs rename, AI Context tokens + version children, compare (diff editor + rendered), restore, edit conflict.
5. Delete the test records `zz-web-version-test` (and any `zz-*`), then hand back for the key revert.
