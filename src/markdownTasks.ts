import type { TodoItem, TodoStatus, TodoSummary } from "./contextTodos";

/**
 * TODO lists in the AI Context preview (and the rendered compare view): status icons, the "Next" item, a plan
 * card for plan front-matter, a progress bar with All / Open / Done filters, and per-section counts.
 *
 * The statuses are the ones `get_build_progress` / `update_build_progress` use (contextTodos.ts):
 *   - [ ] pending   - [~] in progress   - [x] completed   - [-] cancelled
 * No `vscode` import: unit tested.
 */

/** A checklist line in already HTML-escaped text: indent, status, text. */
export const TASK_LINE_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+\[( |x|X|~|\/|-)\]\s+(.*)$/;

const BOX_STATUS: Record<string, TodoStatus> = { " ": "pending", x: "completed", X: "completed", "~": "in_progress", "/": "in_progress", "-": "cancelled" };
export const statusOfBox = (box: string): TodoStatus => BOX_STATUS[box] ?? "pending";

const STATUS_LABEL: Record<TodoStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One task row. `textHtml` is already escaped / inline-rendered. */
export function taskItemHtml(status: TodoStatus, textHtml: string, opts: { next?: boolean; indent?: number } = {}): string {
  const label = STATUS_LABEL[status];
  const pad = opts.indent ? ` style="margin-left:${Math.min(opts.indent, 6) * 1.4}em"` : "";
  return (
    `<li class="task ${status}${opts.next ? " next" : ""}"${pad}>` +
    `<span class="ts ts-${status}" role="img" title="${label}" aria-label="${label}"></span>` +
    `<span class="tt">${textHtml}</span>` +
    (opts.next ? `<span class="next-badge" title="Build continues from here">Next</span>` : "") +
    `</li>`
  );
}

/** "3 of 8 completed · 1 in progress · 1 cancelled". */
export function progressText(s: Pick<TodoSummary, "total" | "completed" | "inProgress" | "cancelled">): string {
  return (
    `${s.completed} of ${s.total} completed` +
    (s.inProgress ? ` · ${s.inProgress} in progress` : "") +
    (s.cancelled ? ` · ${s.cancelled} cancelled` : "")
  );
}

function progressBar(s: Pick<TodoSummary, "total" | "completed" | "inProgress">, cls = "plan-bar"): string {
  const pct = (n: number) => (s.total ? Math.round((n / s.total) * 1000) / 10 : 0);
  return (
    `<span class="${cls}" role="progressbar" aria-valuemin="0" aria-valuemax="${s.total}" aria-valuenow="${s.completed}">` +
    `<i class="done" style="width:${pct(s.completed)}%"></i><i class="doing" style="width:${pct(s.inProgress)}%"></i></span>`
  );
}

const FILTERS =
  `<span class="tf-group" role="group" aria-label="Show tasks">` +
  `<button class="tf on" data-filter="all">All</button><button class="tf" data-filter="open">Open</button>` +
  `<button class="tf" data-filter="done">Done</button></span>`;

export interface FrontMatter {
  /** Text after the closing `---`. */
  body: string;
  /** Raw front-matter lines (without the `---` fences), if any. */
  raw?: string;
  name?: string;
  overview?: string;
}

const unquote = (v: string): string => {
  const t = v.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  return t;
};

/** Plan front-matter at the very top (`---` … `---`), same rule as contextTodos.ts. */
export function splitFrontMatter(text: string): FrontMatter {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return { body: text };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return { body: text };
  const fm = lines.slice(1, end);
  const top = (key: string) => {
    const l = fm.find((x) => new RegExp(`^${key}\\s*:`).test(x));
    return l ? unquote(l.replace(new RegExp(`^${key}\\s*:\\s*`), "")) : undefined;
  };
  return { body: lines.slice(end + 1).join("\n"), raw: fm.join("\n"), name: top("name") || undefined, overview: top("overview") || undefined };
}

/**
 * The card at the top of the preview: plan front-matter (name, overview, its TODOs) and/or overall progress
 * with filters. Empty when there is no front-matter and no TODO.
 */
export function planCardHtml(
  fm: FrontMatter,
  frontTodos: TodoItem[],
  summary: TodoSummary,
  nextId: string | undefined,
  inline: (escaped: string) => string
): string {
  const isPlan = !!(fm.raw !== undefined && (fm.name || fm.overview || frontTodos.length));
  if (!isPlan && !summary.total) {
    return fm.raw !== undefined
      ? `<details class="fm"><summary>Front matter</summary><pre><code>${esc(fm.raw)}</code></pre></details>`
      : "";
  }
  const head =
    `<div class="plan-head">` +
    (isPlan && fm.name ? `<span class="plan-name">${inline(esc(fm.name))}</span>` : `<span class="plan-name">Plan progress</span>`) +
    (summary.total ? `<span class="plan-count">${progressText(summary)}</span>` : "") +
    (summary.total ? FILTERS : "") +
    `</div>`;
  const overview = isPlan && fm.overview ? `<div class="plan-overview">${inline(esc(fm.overview))}</div>` : "";
  const bar = summary.total ? progressBar(summary) : "";
  const list = frontTodos.length
    ? `<ul class="tasks">${frontTodos
        .map((t) => taskItemHtml(t.status, inline(esc(t.text)), { next: nextId === `fm:${t.id}` }))
        .join("")}</ul>`
    : "";
  const raw =
    fm.raw !== undefined
      ? `<details class="fm"><summary>Front matter</summary><pre><code>${esc(fm.raw)}</code></pre></details>`
      : "";
  return `<section class="plan-card" aria-label="Plan">${head}${overview}${bar}${list}${raw}</section>`;
}

/**
 * Whether the preview should poll for plan progress: the panel is visible, auto-refresh is on, and the plan
 * is being built (an item in progress, or some done and some still pending), or Build / START was pressed
 * from this panel recently (`watchUntil`; the agent may not have started an item yet).
 */
export function shouldAutoRefresh(o: {
  visible: boolean;
  intervalSeconds: number;
  summary: Pick<TodoSummary, "total" | "completed" | "inProgress" | "pending">;
  watchUntil: number;
  now: number;
}): boolean {
  if (!o.visible || !(o.intervalSeconds > 0)) return false;
  const s = o.summary;
  const open = s.pending + s.inProgress;
  if (s.total > 0 && open === 0) return false; // every item completed or cancelled
  if (o.now < o.watchUntil) return true;
  return s.inProgress > 0 || (s.completed > 0 && s.pending > 0);
}

/** Poll interval in ms from the setting (0 = off, values below 5 s are raised to 5 s). */
export function refreshIntervalMs(seconds: number | undefined): number {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(5, Math.min(600, n)) * 1000;
}

/**
 * The text with every TODO status reset, so two texts that differ only in task statuses have the same key:
 * then the preview can patch the task rows instead of re-rendering the page (diagrams stay as they are).
 */
export function structureKey(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let inFront = lines[0]?.trim() === "---";
  return lines
    .map((l, i) => {
      if (inFront && i > 0 && l.trim() === "---") {
        inFront = false;
        return l;
      }
      if (inFront) return /^\s+status\s*:/.test(l) ? l.replace(/status\s*:.*/, "status: pending") : l;
      return l.replace(/^(\s*(?:[-*+]|\d+[.)])\s+\[)( |x|X|~|\/|-)(\])/, "$1 $3");
    })
    .join("\n");
}

/** Count chip + mini bar for a heading whose section has TODOs. */
export function sectionChipHtml(c: { total: number; completed: number; inProgress: number }): string {
  return (
    `<span class="sec-chip" title="${progressText({ ...c, cancelled: 0 })}">${c.completed}/${c.total}</span>` +
    progressBar(c, "sec-bar")
  );
}

export const SECTION_TOGGLE_HTML = `<button class="sec-toggle" aria-expanded="true" title="Collapse or expand this section">▾</button>`;

/** Styles for task lists, plan card, section chips and Mermaid errors (both webviews). */
export const MARKDOWN_TASKS_CSS = `
    .md ul.tasks { list-style: none; margin: 6px 0 10px; padding: 0; }
    .md .task { display: flex; gap: 10px; align-items: flex-start; padding: 5px 8px; border-radius: 6px; line-height: 1.45; }
    .md .task:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,0.08)); }
    .md .task .tt { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .md .task.completed .tt, .md .task.cancelled .tt { color: var(--vscode-descriptionForeground); }
    .md .task.cancelled .tt { text-decoration: line-through; }
    .md .task.next { background: color-mix(in srgb, var(--vscode-focusBorder, #0078d4) 12%, transparent); box-shadow: inset 3px 0 0 var(--vscode-focusBorder, #0078d4); }
    .md .ts { flex: none; width: 16px; height: 16px; margin-top: 2px; border-radius: 50%; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; line-height: 1; }
    .md .ts-pending { border: 1.5px solid var(--vscode-descriptionForeground, #8b8b8b); }
    .md .ts-in_progress { border: 1.5px solid var(--vscode-charts-blue, #3794ff); background: conic-gradient(var(--vscode-charts-blue, #3794ff) 0 50%, transparent 50% 100%); }
    .md .ts-completed { background: var(--vscode-charts-green, #2ea043); color: #fff; }
    .md .ts-completed::after { content: "✓"; }
    .md .ts-cancelled { background: var(--vscode-disabledForeground, #6e6e6e); color: var(--vscode-editor-background, #1f1f1f); }
    .md .ts-cancelled::after { content: "✕"; }
    .md .next-badge { flex: none; margin-top: 2px; font-size: 10px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--vscode-textLink-foreground, #4daafc); border: 1px solid currentColor; border-radius: 9px; padding: 0 6px; line-height: 15px; }
    .md[data-filter="open"] .task.completed, .md[data-filter="open"] .task.cancelled { display: none; }
    .md[data-filter="done"] .task.pending, .md[data-filter="done"] .task.in_progress { display: none; }
    .md .plan-card { border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border, #444)); background: var(--vscode-editorWidget-background, transparent); border-radius: 8px; padding: 10px 14px; margin: 4px 0 18px; }
    .md .plan-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .md .plan-name { font-weight: 600; font-size: 14px; }
    .md .plan-count { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .md .tf-group { margin-left: auto; display: inline-flex; gap: 4px; }
    .md .tf { font-size: 11px; padding: 1px 9px; border-radius: 10px; cursor: pointer; background: transparent; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-panel-border, #555); }
    .md .tf.on { color: var(--vscode-foreground); border-color: var(--vscode-focusBorder, #0078d4); background: color-mix(in srgb, var(--vscode-focusBorder, #0078d4) 20%, transparent); }
    .md .plan-overview { color: var(--vscode-descriptionForeground); margin: 6px 0 4px; line-height: 1.45; }
    .md .plan-bar { display: flex; height: 6px; border-radius: 3px; overflow: hidden; margin: 8px 0 4px; background: var(--vscode-editorWidget-border, rgba(127,127,127,0.3)); }
    .md .plan-bar i, .md .sec-bar i { display: block; height: 100%; }
    .md .plan-bar .done, .md .sec-bar .done { background: var(--vscode-charts-green, #2ea043); }
    .md .plan-bar .doing, .md .sec-bar .doing { background: var(--vscode-charts-blue, #3794ff); }
    .md .plan-card ul.tasks { margin: 8px 0 2px; }
    .md details.fm { margin-top: 8px; font-size: 12px; color: var(--vscode-descriptionForeground); }
    .md details.fm summary { cursor: pointer; }
    .md .sec { display: flex; align-items: center; gap: 8px; }
    .md .sec-toggle { border: none; background: transparent; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 0 2px; font-size: 12px; width: 18px; }
    .md .sec.collapsed .sec-toggle { transform: rotate(-90deg); }
    .md .sec-chip { font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 9px; background: var(--vscode-badge-background, #616161); color: var(--vscode-badge-foreground, #fff); }
    .md .sec-bar { display: flex; width: 70px; height: 4px; border-radius: 2px; overflow: hidden; background: var(--vscode-editorWidget-border, rgba(127,127,127,0.3)); }
    .md .sec-hidden { display: none !important; }
    .md .task.flash { animation: anm-flash 1.7s ease-out; }
    @keyframes anm-flash { from { background: color-mix(in srgb, var(--vscode-charts-green, #2ea043) 35%, transparent); } to { background: transparent; } }
    .mermaid-error { border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100); border-radius: 6px; padding: 8px 12px; margin: 12px 0; background: color-mix(in srgb, var(--vscode-inputValidation-errorBorder, #be1100) 10%, transparent); }
    .mermaid-error-title { font-weight: 600; color: var(--vscode-errorForeground, #f85149); }
    .mermaid-error pre { margin: 6px 0 0; white-space: pre-wrap; font-size: 12px; }
    .mermaid-error .mermaid-src { opacity: 0.85; }
`;

/** Click handling for filters and section collapse (event delegation, so it survives re-rendering). */
export const MARKDOWN_TASKS_JS = `
  /** Before searching: every task visible (filter All) and no collapsed section (the find bar skips hidden text). */
  function showAllTasks() {
    document.querySelectorAll(".md").forEach(function (md) {
      md.setAttribute("data-filter", "all");
      md.querySelectorAll(".tf").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-filter") === "all"); });
      md.querySelectorAll(".sec.collapsed").forEach(function (h) {
        h.classList.remove("collapsed");
        const t = h.querySelector(".sec-toggle");
        if (t) t.setAttribute("aria-expanded", "true");
      });
      md.querySelectorAll(".sec-hidden").forEach(function (n) { n.classList.remove("sec-hidden"); });
    });
  }
  document.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "f" || e.key === "F")) showAllTasks();
  });
  document.addEventListener("click", function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const f = target.closest(".tf");
    if (f) {
      const md = f.closest(".md");
      if (!md) return;
      const want = f.getAttribute("data-filter");
      md.setAttribute("data-filter", want);
      md.querySelectorAll(".tf").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-filter") === want); });
      return;
    }
    const t = target.closest(".sec-toggle");
    if (t) {
      const h = t.closest("[data-level]");
      if (!h) return;
      const level = Number(h.getAttribute("data-level"));
      const collapse = !h.classList.contains("collapsed");
      h.classList.toggle("collapsed", collapse);
      t.setAttribute("aria-expanded", String(!collapse));
      for (let n = h.nextElementSibling; n; n = n.nextElementSibling) {
        const l = Number(n.getAttribute("data-level"));
        if (l && l <= level) break;
        n.classList.toggle("sec-hidden", collapse);
      }
    }
  });
`;
