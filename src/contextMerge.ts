/**
 * Markdown section merge for Anamnesis AI Context versions.
 *
 * KEEP IN SYNC: an identical copy lives in st-ck-server/src/helpers/anamnesis/aiContextMerge.ts
 * (cloud). Both are checked against the same fixtures (test/fixtures/merge here,
 * scripts/fixtures/merge in st-ck-server).
 *
 * Rules:
 * - The document is split into sections by ATX headings (# .. ######). Headings inside fenced
 *   code blocks are ignored. Text before the first heading is the preamble.
 * - A section is identified by its heading text (case, whitespace, `*_` and a trailing `:` or `.`
 *   are ignored) among its siblings.
 * - An incoming section with the same heading as a base section replaces that section's own text
 *   (when the incoming text is not blank); its subsections are merged the same way.
 * - An incoming section that is new is inserted after the last matched sibling.
 * - Base sections the incoming text does not mention are kept unchanged.
 * - `removeSections` (heading or "Parent > Child" path) deletes sections and their subsections.
 *   Removal runs before the merge, so remove + send replaces a whole subtree.
 * - A non-blank incoming preamble replaces the base preamble.
 * - Incoming text without any heading is appended as "## Update <date>".
 */

export interface MergeReport {
    /** Sections whose text was replaced. */
    replaced: string[];
    /** New sections. */
    added: string[];
    /** Sections deleted through removeSections. */
    removed: string[];
    /** Base sections left as they were (capped list). */
    keptUnchanged: string[];
    /** Number of base sections left as they were. */
    keptUnchangedCount: number;
    preambleReplaced: boolean;
    warnings: string[];
}

export interface MergeResult {
    text: string;
    report: MergeReport;
}

interface Section {
    level: number;
    title: string;
    headingLine: string;
    body: string[];
    children: Section[];
    touched: boolean;
    /** Removed through removeSections but also sent again: kept in place to be refilled. */
    cleared?: boolean;
}

interface Doc {
    preamble: string[];
    sections: Section[];
    trailingNewline: boolean;
}

const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*(?:#+[ \t]*)?$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const KEPT_LIST_CAP = 40;

export const normalizeHeading = (text: string): string =>
    String(text ?? '')
        .replace(/^#+\s*/, '')
        .replace(/[`*_]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[:.]+$/, '')
        .trim()
        .toLowerCase();

const isBlank = (lines: string[]) => lines.every((l) => !l.trim());

export function parseSections(text: string): Doc {
    const src = String(text ?? '').replace(/\r\n/g, '\n');
    const trailingNewline = src.endsWith('\n');
    const lines = (trailingNewline ? src.slice(0, -1) : src).split('\n');
    const root: Section = { level: 0, title: '', headingLine: '', body: [], children: [], touched: false };
    const stack: Section[] = [root];
    let fence: string | null = null;

    for (const line of lines) {
        const fm = FENCE_RE.exec(line);
        if (fm) {
            const marker = fm[1];
            if (fence === null) fence = marker;
            else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
            stack[stack.length - 1].body.push(line);
            continue;
        }
        const hm = fence === null ? HEADING_RE.exec(line) : null;
        if (hm) {
            const section: Section = {
                level: hm[1].length,
                title: hm[2].trim(),
                headingLine: line,
                body: [],
                children: [],
                touched: false,
            };
            while (stack.length > 1 && stack[stack.length - 1].level >= section.level) stack.pop();
            stack[stack.length - 1].children.push(section);
            stack.push(section);
            continue;
        }
        stack[stack.length - 1].body.push(line);
    }
    return { preamble: root.body, sections: root.children, trailingNewline };
}

export function serializeSections(doc: Doc): string {
    const out: string[] = [...doc.preamble];
    let prevTouched = false;
    const emit = (sections: Section[]) => {
        for (const s of sections) {
            // Keep a blank line between a changed section and its neighbours.
            if (out.length && out[out.length - 1].trim() && (s.touched || prevTouched)) out.push('');
            out.push(s.headingLine, ...s.body);
            prevTouched = s.touched;
            emit(s.children);
        }
    };
    emit(doc.sections);
    const text = out.join('\n');
    return doc.trailingNewline ? `${text}\n` : text;
}

const pathOf = (ancestors: string[], s: Section) => [...ancestors, s.title].join(' > ');

function walk(sections: Section[], ancestors: string[], fn: (s: Section, path: string[], siblings: Section[]) => void) {
    for (const s of [...sections]) {
        fn(s, ancestors, sections);
        walk(s.children, [...ancestors, s.title], fn);
    }
}

/** Sections whose heading path ends with the given path (each part normalised). */
function findByPath(doc: Doc, wanted: string): Array<{ section: Section; siblings: Section[]; path: string }> {
    const parts = wanted
        .split('>')
        .map(normalizeHeading)
        .filter(Boolean);
    if (!parts.length) return [];
    const hits: Array<{ section: Section; siblings: Section[]; path: string }> = [];
    walk(doc.sections, [], (s, ancestors, siblings) => {
        const full = [...ancestors, s.title].map(normalizeHeading);
        if (full.length < parts.length) return;
        const tail = full.slice(full.length - parts.length);
        if (tail.every((p, i) => p === parts[i])) hits.push({ section: s, siblings, path: pathOf(ancestors, s) });
    });
    return hits;
}

function sameLines(a: string[], b: string[]) {
    const trim = (l: string[]) => {
        const c = [...l];
        while (c.length && !c[c.length - 1].trim()) c.pop();
        while (c.length && !c[0].trim()) c.shift();
        return c.join('\n');
    };
    return trim(a) === trim(b);
}

export function mergeMarkdown(
    baseText: string,
    incomingText: string,
    removeSections: string[] = [],
    now: Date = new Date(),
): MergeResult {
    const report: MergeReport = {
        replaced: [],
        added: [],
        removed: [],
        keptUnchanged: [],
        keptUnchangedCount: 0,
        preambleReplaced: false,
        warnings: [],
    };
    const base = parseSections(baseText);
    const incoming = parseSections(incomingText);

    // 1. Removals (before the merge).
    const sentAgain = new Set<string>();
    walk(incoming.sections, [], (s) => sentAgain.add(normalizeHeading(s.title)));
    for (const raw of removeSections || []) {
        const wanted = String(raw ?? '').trim();
        if (!wanted) continue;
        const hits = findByPath(base, wanted);
        if (!hits.length) {
            report.warnings.push(`removeSections: no section matches "${wanted}".`);
            continue;
        }
        if (hits.length > 1) {
            report.warnings.push(
                `removeSections: "${wanted}" matches ${hits.length} sections (${hits
                    .map((h) => h.path)
                    .join('; ')}); nothing removed. Use a "Parent > Child" path.`,
            );
            continue;
        }
        const { section, siblings, path } = hits[0];
        if (sentAgain.has(normalizeHeading(section.title))) {
            // Removed and sent again: keep its position, refill it from the incoming text.
            section.body = [];
            section.children = [];
            section.cleared = true;
        } else {
            siblings.splice(siblings.indexOf(section), 1);
        }
        report.removed.push(path);
    }

    // 2. Incoming text without headings: append as a dated update section.
    if (!incoming.sections.length) {
        if (!isBlank(incoming.preamble)) {
            const day = now.toISOString().slice(0, 10);
            const level = base.sections.length === 1 && base.sections[0].level === 1 ? 2 : Math.max(1, base.sections[0]?.level ?? 2);
            const section: Section = {
                level,
                title: `Update ${day}`,
                headingLine: `${'#'.repeat(level)} Update ${day}`,
                body: ['', ...trimBlank(incoming.preamble)],
                children: [],
                touched: true,
            };
            const target = level > (base.sections[0]?.level ?? 99) && base.sections.length === 1 ? base.sections[0].children : base.sections;
            target.push(section);
            report.added.push(section.title);
            report.warnings.push(
                'The supplied text has no Markdown headings, so it was appended as a new section. Use "## Heading" sections so later saves can replace them.',
            );
        }
        dropCleared(base.sections);
        finishReport(base, report);
        return { text: tidy(serializeSections(base), baseText, base.trailingNewline), report };
    }

    // 3. Preamble.
    if (!isBlank(incoming.preamble)) {
        if (!sameLines(incoming.preamble, base.preamble)) report.preambleReplaced = true;
        base.preamble = incoming.preamble;
    }

    // 4. A renamed document title: one top-level section on both sides at the same level.
    if (
        base.sections.length === 1 &&
        incoming.sections.length === 1 &&
        base.sections[0].level === incoming.sections[0].level &&
        normalizeHeading(base.sections[0].title) !== normalizeHeading(incoming.sections[0].title)
    ) {
        report.warnings.push(
            `Document title changed from "${base.sections[0].title}" to "${incoming.sections[0].title}"; merged as the same document.`,
        );
        base.sections[0].headingLine = incoming.sections[0].headingLine;
        base.sections[0].title = incoming.sections[0].title;
        base.sections[0].touched = true;
        incoming.sections[0].title = base.sections[0].title;
    }

    // 5. Incoming wraps everything in one title section the base does not have: merge its subsections
    //    into the base top level instead of adding the whole document a second time.
    let incomingTop = incoming.sections;
    if (incomingTop.length === 1 && base.sections.length > 1) {
        const wrapper = incomingTop[0];
        const titleKey = normalizeHeading(wrapper.title);
        const baseKeys = new Set(base.sections.map((s) => normalizeHeading(s.title)));
        if (!baseKeys.has(titleKey) && wrapper.children.some((c) => baseKeys.has(normalizeHeading(c.title)))) {
            report.warnings.push(
                `The supplied text wraps its sections in "${wrapper.title}", which the stored context does not have; its subsections were merged into the top level.`,
            );
            if (!isBlank(wrapper.body) && isBlank(incoming.preamble)) {
                base.preamble = wrapper.body;
                report.preambleReplaced = true;
            }
            incomingTop = wrapper.children;
        }
    }

    mergeChildren(base, base.sections, incomingTop, [], report, true);
    dropCleared(base.sections);
    finishReport(base, report);
    return { text: tidy(serializeSections(base), baseText, base.trailingNewline), report };
}

/** Removes sections cleared for a refill that the incoming text did not refill. */
function dropCleared(sections: Section[]) {
    for (let i = sections.length - 1; i >= 0; i--) {
        if (sections[i].cleared && !sections[i].touched) sections.splice(i, 1);
        else dropCleared(sections[i].children);
    }
}

/** A changed document ends without stray blank lines; an unchanged one is returned exactly. */
function tidy(text: string, baseText: string, trailingNewline: boolean) {
    if (text === String(baseText ?? '').replace(/\r\n/g, '\n')) return text;
    const trimmed = text.replace(/\s+$/, '');
    return trailingNewline && trimmed ? `${trimmed}\n` : trimmed;
}

function trimBlank(lines: string[]) {
    const c = [...lines];
    while (c.length && !c[c.length - 1].trim()) c.pop();
    while (c.length && !c[0].trim()) c.shift();
    return c;
}

/** Unique section anywhere in the base with this heading, for fragments that name a nested section. */
function deepUnique(doc: Doc, title: string) {
    const key = normalizeHeading(title);
    const hits: Array<{ section: Section; path: string[] }> = [];
    walk(doc.sections, [], (s, ancestors) => {
        if (normalizeHeading(s.title) === key) hits.push({ section: s, path: ancestors });
    });
    return hits.length === 1 ? hits[0] : null;
}

function mergeChildren(
    doc: Doc,
    baseList: Section[],
    incomingList: Section[],
    ancestors: string[],
    report: MergeReport,
    topLevel: boolean,
) {
    let cursor: number | null = null;
    incomingList.forEach((inc, idx) => {
        const key = normalizeHeading(inc.title);
        let targetIdx = baseList.findIndex((b) => normalizeHeading(b.title) === key);
        let target: Section | null = targetIdx >= 0 ? baseList[targetIdx] : null;
        let targetAncestors = ancestors;

        if (!target && topLevel) {
            const deep = deepUnique(doc, inc.title);
            if (deep) {
                target = deep.section;
                targetAncestors = deep.path;
            }
        }

        if (target) {
            applySection(doc, target, inc, targetAncestors, report);
            if (targetIdx >= 0) cursor = targetIdx;
            return;
        }

        // New section.
        const fresh = cloneTouched(inc);
        let list = baseList;
        if (topLevel && baseList.length === 1 && baseList[0].level < inc.level) {
            // Base is one titled document: new sections go inside it.
            list = baseList[0].children;
            const pos = list.length;
            list.splice(pos, 0, fresh);
            report.added.push(pathOf([baseList[0].title], fresh));
            return;
        }
        let pos: number;
        if (cursor !== null) {
            pos = cursor + 1;
        } else {
            const later = incomingList
                .slice(idx + 1)
                .map((s) => list.findIndex((b) => normalizeHeading(b.title) === normalizeHeading(s.title)))
                .find((i) => i >= 0);
            pos = later !== undefined ? later : list.length;
        }
        list.splice(pos, 0, fresh);
        cursor = pos;
        report.added.push(pathOf(ancestors, fresh));
    });
}

function cloneTouched(s: Section): Section {
    return { ...s, body: [...s.body], children: s.children.map(cloneTouched), touched: true };
}

function applySection(doc: Doc, target: Section, inc: Section, ancestors: string[], report: MergeReport) {
    const path = pathOf(ancestors, target);
    let changed = false;
    if (target.cleared) {
        target.body = [...inc.body];
        target.headingLine = inc.headingLine;
        target.title = inc.title;
        target.touched = true;
        report.replaced.push(path);
        mergeChildren(doc, target.children, inc.children, [...ancestors, target.title], report, false);
        return;
    }
    if (!isBlank(inc.body) && !sameLines(inc.body, target.body)) {
        target.body = [...inc.body];
        changed = true;
    }
    if (inc.headingLine.trim() !== target.headingLine.trim() && !isBlank(inc.body)) {
        target.headingLine = inc.headingLine;
        target.title = inc.title;
    }
    if (changed) {
        target.touched = true;
        report.replaced.push(path);
    }
    mergeChildren(doc, target.children, inc.children, [...ancestors, target.title], report, false);
}

function finishReport(doc: Doc, report: MergeReport) {
    const kept: string[] = [];
    walk(doc.sections, [], (s, ancestors) => {
        if (!s.touched) kept.push(pathOf(ancestors, s));
    });
    report.keptUnchangedCount = kept.length;
    report.keptUnchanged = kept.slice(0, KEPT_LIST_CAP);
    if (kept.length > KEPT_LIST_CAP) report.keptUnchanged.push(`… and ${kept.length - KEPT_LIST_CAP} more`);
}
