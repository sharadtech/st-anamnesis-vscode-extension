/**
 * TODO lists inside an Anamnesis AI Context, for build progress tracking.
 *
 * KEEP IN SYNC: an identical copy lives in st-ck-server/src/helpers/anamnesis/aiContextTodos.ts (cloud).
 * Both are checked against the same fixtures (test/fixtures/todos here, scripts/fixtures/todos in st-ck-server).
 *
 * Two forms are recognised:
 * 1. Plan front matter (Cursor plan style) at the very top of the text:
 *      ---
 *      todos:
 *        - id: server
 *          content: "Build the API"
 *          status: pending        # pending | in_progress | completed | cancelled
 *      ---
 * 2. Markdown checklists anywhere outside code fences:
 *      - [ ] pending   - [~] in progress   - [x] completed   - [-] cancelled
 *    Their ids are todo-1, todo-2, ... in document order.
 *
 * Updating changes only the status markers (the `status:` value or the box character), never the wording, so
 * a build can record progress in the plan without rewriting it.
 */

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export const TODO_STATUSES: TodoStatus[] = ['pending', 'in_progress', 'completed', 'cancelled'];

export interface TodoItem {
    id: string;
    text: string;
    status: TodoStatus;
    kind: 'frontmatter' | 'checkbox';
    /** 0-based line of the item (front matter: its `- id:` line). */
    line: number;
}

export interface TodoUpdate {
    /** Item id (front matter id or todo-N); or `text` to match by wording. */
    id?: string;
    text?: string;
    status: TodoStatus;
}

export interface TodoSummary {
    total: number;
    completed: number;
    inProgress: number;
    pending: number;
    cancelled: number;
    /** First item that is in progress, else the first pending one. */
    next?: TodoItem;
}

const BOX_TO_STATUS: Record<string, TodoStatus> = { ' ': 'pending', x: 'completed', X: 'completed', '~': 'in_progress', '/': 'in_progress', '-': 'cancelled' };
const STATUS_TO_BOX: Record<TodoStatus, string> = { pending: ' ', in_progress: '~', completed: 'x', cancelled: '-' };
const CHECKBOX_RE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)( |x|X|~|\/|-)(\]\s+)(.*)$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

const normalizeStatus = (raw: string): TodoStatus | undefined => {
    const v = raw.trim().replace(/^["']|["']$/g, '').toLowerCase().replace(/[\s-]+/g, '_');
    if (v === 'done' || v === 'complete') return 'completed';
    if (v === 'inprogress' || v === 'in_progress' || v === 'doing' || v === 'started') return 'in_progress';
    if (v === 'todo' || v === 'open') return 'pending';
    if (v === 'canceled') return 'cancelled';
    return (TODO_STATUSES as string[]).includes(v) ? (v as TodoStatus) : undefined;
};

export const parseTodoStatus = normalizeStatus;

const unquote = (s: string) => {
    const t = s.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
        try {
            return t.startsWith('"') ? JSON.parse(t) : t.slice(1, -1).replace(/''/g, "'");
        } catch {
            return t.slice(1, -1);
        }
    }
    return t;
};

interface FrontmatterItem {
    item: TodoItem;
    idIndent: number;
    statusLine?: number;
}

function splitLines(text: string) {
    const src = String(text ?? '').replace(/\r\n/g, '\n');
    return { lines: src.split('\n') };
}

/** Front matter range [1, end) when the text starts with `---`. */
function frontmatterEnd(lines: string[]): number {
    if (lines[0]?.trim() !== '---') return -1;
    for (let i = 1; i < lines.length; i++) if (lines[i].trim() === '---') return i;
    return -1;
}

function parseFrontmatterTodos(lines: string[]): FrontmatterItem[] {
    const end = frontmatterEnd(lines);
    if (end < 0) return [];
    const start = lines.slice(1, end).findIndex((l) => /^todos\s*:\s*$/.test(l));
    if (start < 0) return [];
    const out: FrontmatterItem[] = [];
    let cur: FrontmatterItem | undefined;
    for (let i = start + 2; i < end; i++) {
        const line = lines[i];
        if (/^\S/.test(line)) break; // next top-level key
        const idm = /^(\s*)-\s+id\s*:\s*(.+)$/.exec(line);
        if (idm) {
            cur = { idIndent: idm[1].length, item: { id: unquote(idm[2]), text: '', status: 'pending', kind: 'frontmatter', line: i } };
            out.push(cur);
            continue;
        }
        if (!cur) continue;
        const cm = /^\s+content\s*:\s*(.+)$/.exec(line);
        if (cm) cur.item.text = unquote(cm[1]);
        const sm = /^\s+status\s*:\s*(.+)$/.exec(line);
        if (sm) {
            cur.item.status = normalizeStatus(sm[1]) ?? 'pending';
            cur.statusLine = i;
        }
    }
    return out;
}

function parseCheckboxTodos(lines: string[]): TodoItem[] {
    const out: TodoItem[] = [];
    let fence: string | null = null;
    const fmEnd = frontmatterEnd(lines);
    for (let i = fmEnd >= 0 ? fmEnd + 1 : 0; i < lines.length; i++) {
        const line = lines[i];
        const f = FENCE_RE.exec(line);
        if (f) {
            if (fence === null) fence = f[1];
            else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const m = CHECKBOX_RE.exec(line);
        if (m) out.push({ id: `todo-${out.length + 1}`, text: m[4].trim(), status: BOX_TO_STATUS[m[2]], kind: 'checkbox', line: i });
    }
    return out;
}

/** All TODO items: front matter todos first, then checklist items. */
export function parseTodos(text: string): TodoItem[] {
    const { lines } = splitLines(text);
    return [...parseFrontmatterTodos(lines).map((f) => f.item), ...parseCheckboxTodos(lines)];
}

export function summarizeTodos(items: TodoItem[]): TodoSummary {
    const count = (s: TodoStatus) => items.filter((i) => i.status === s).length;
    const next = items.find((i) => i.status === 'in_progress') ?? items.find((i) => i.status === 'pending');
    return {
        total: items.length,
        completed: count('completed'),
        inProgress: count('in_progress'),
        pending: count('pending'),
        cancelled: count('cancelled'),
        ...(next ? { next } : {}),
    };
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();

function findItem(items: TodoItem[], u: TodoUpdate): TodoItem | undefined | 'ambiguous' {
    if (u.id) {
        const byId = items.find((i) => i.id === u.id) ?? items.find((i) => i.id.toLowerCase() === String(u.id).toLowerCase());
        if (byId) return byId;
    }
    const wanted = norm(u.text ?? u.id ?? '');
    if (!wanted) return undefined;
    const exact = items.filter((i) => norm(i.text) === wanted);
    if (exact.length === 1) return exact[0];
    const partial = items.filter((i) => norm(i.text).includes(wanted));
    if (partial.length === 1) return partial[0];
    return exact.length > 1 || partial.length > 1 ? 'ambiguous' : undefined;
}

export interface ApplyResult {
    text: string;
    changed: Array<{ id: string; text: string; from: TodoStatus; to: TodoStatus }>;
    unchanged: string[];
    notFound: string[];
}

/** Sets item statuses, changing only the status markers. */
export function applyTodoStatuses(text: string, updates: TodoUpdate[]): ApplyResult {
    const src = String(text ?? '').replace(/\r\n/g, '\n');
    const lines = src.split('\n');
    const fm = parseFrontmatterTodos(lines);
    const boxes = parseCheckboxTodos(lines);
    const items = [...fm.map((f) => f.item), ...boxes];
    const result: ApplyResult = { text: src, changed: [], unchanged: [], notFound: [] };
    const inserts: Array<{ at: number; line: string }> = [];

    for (const u of updates) {
        const label = u.id ?? u.text ?? '?';
        const status = normalizeStatus(String(u.status ?? ''));
        const item = findItem(items, u);
        if (!status || !item || item === 'ambiguous') {
            result.notFound.push(item === 'ambiguous' ? `${label} (matches several items; use its id)` : status ? label : `${label} (unknown status "${u.status}")`);
            continue;
        }
        if (item.status === status) {
            result.unchanged.push(item.id);
            continue;
        }
        if (item.kind === 'checkbox') {
            lines[item.line] = lines[item.line].replace(CHECKBOX_RE, (_m, a, _b, c, d) => `${a}${STATUS_TO_BOX[status]}${c}${d}`);
        } else {
            const f = fm.find((x) => x.item === item)!;
            if (f.statusLine !== undefined) {
                lines[f.statusLine] = lines[f.statusLine].replace(/(status\s*:\s*).*$/, `$1${status}`);
            } else {
                inserts.push({ at: item.line + 1, line: `${' '.repeat(f.idIndent + 2)}status: ${status}` });
            }
        }
        result.changed.push({ id: item.id, text: item.text, from: item.status, to: status });
        item.status = status;
    }
    for (const ins of inserts.sort((a, b) => b.at - a.at)) lines.splice(ins.at, 0, ins.line);
    result.text = lines.join('\n');
    return result;
}
