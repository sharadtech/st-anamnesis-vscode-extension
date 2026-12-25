import { normalizeHeading, parseSections } from "./contextMerge";
import { countAiContextTokens } from "./contextTokens";

/**
 * Partial reads of an AI Context for `get_project_context`:
 * - `outline: true` returns the headings (path, level, token estimate) without the text;
 * - `sections: ["Release and publish", "Settings > Build"]` returns only those sections with their
 *   subsections, under their parent headings for orientation.
 *
 * Matching (like `removeSections`): heading text or a "Parent > Child" path, normalised the same way as the
 * merge (case, whitespace, `*_` and a trailing `:` / `.` ignored). When nothing matches exactly, a heading
 * that contains the text matches too ("Release and publish" finds "Release and publish (Jenkins)").
 *
 * Applied by the IDE gateway on top of the cloud answer (works with any server version) and by the local
 * tools. No `vscode` import: unit tested.
 */

type Doc = ReturnType<typeof parseSections>;
type Section = Doc["sections"][number];

interface Entry {
  section: Section;
  /** Heading titles from the top, this section last. */
  titles: string[];
  ancestors: Section[];
}

function flatten(doc: Doc): Entry[] {
  const out: Entry[] = [];
  const visit = (sections: Section[], titles: string[], ancestors: Section[]) => {
    for (const s of sections) {
      const t = [...titles, s.title];
      out.push({ section: s, titles: t, ancestors });
      visit(s.children, t, [...ancestors, s]);
    }
  };
  visit(doc.sections, [], []);
  return out;
}

function sectionLines(s: Section): string[] {
  return [s.headingLine, ...s.body, ...s.children.flatMap(sectionLines)];
}

const trimBlank = (lines: string[]) => {
  let a = 0, b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  return lines.slice(a, b);
};

export interface OutlineEntry {
  /** "Parent > Child" titles. */
  path: string;
  level: number;
  /** Token estimate of the section including its subsections. */
  tokens: number;
}

export function contextOutline(text: string): OutlineEntry[] {
  return flatten(parseSections(text)).map((e) => ({
    path: e.titles.join(" > "),
    level: e.section.level,
    tokens: countAiContextTokens(sectionLines(e.section).join("\n")),
  }));
}

export interface SectionSelection {
  /** The selected sections (with parent headings), in document order. */
  context: string;
  /** "Parent > Child" paths of the sections returned. */
  matched: string[];
  /** Requested names with no matching heading. */
  missing: string[];
}

export function selectSections(text: string, wanted: string[]): SectionSelection {
  const entries = flatten(parseSections(text));
  const norm = entries.map((e) => e.titles.map(normalizeHeading));
  const picked = new Set<Section>();
  const missing: string[] = [];
  for (const w of wanted) {
    const parts = String(w ?? "").split(">").map(normalizeHeading).filter(Boolean);
    if (!parts.length) continue;
    const last = parts[parts.length - 1];
    const parents = parts.slice(0, -1);
    // Parent parts must appear, in order, among the ancestors.
    const parentsOk = (titles: string[]) => {
      let i = 0;
      for (const t of titles.slice(0, -1)) if (i < parents.length && (t === parents[i] || t.includes(parents[i]))) i++;
      return i === parents.length;
    };
    let hits = entries.filter((_, k) => norm[k][norm[k].length - 1] === last && parentsOk(norm[k]));
    if (!hits.length) hits = entries.filter((_, k) => norm[k][norm[k].length - 1].includes(last) && parentsOk(norm[k]));
    if (!hits.length) missing.push(w);
    for (const h of hits) picked.add(h.section);
  }
  // A section inside another picked one is already included.
  const top = entries.filter((e) => picked.has(e.section) && !e.ancestors.some((a) => picked.has(a)));
  const printed = new Set<Section>();
  const blocks: string[] = [];
  for (const e of top) {
    const heads = e.ancestors.filter((a) => !printed.has(a));
    heads.forEach((a) => printed.add(a));
    blocks.push([...heads.map((a) => a.headingLine), ...trimBlank(sectionLines(e.section))].join("\n"));
  }
  return { context: blocks.join("\n\n"), matched: top.map((e) => e.titles.join(" > ")), missing };
}

export interface SectionOptions {
  sections?: string[];
  outline: boolean;
  active: boolean;
}

/** Reads `sections` (array, or one heading as a string) and `outline` from tool arguments. */
export function sectionOptions(args: Record<string, unknown>): SectionOptions {
  const raw = args.sections;
  const sections = Array.isArray(raw)
    ? raw.map((s) => String(s ?? "").trim()).filter(Boolean)
    : typeof raw === "string" && raw.trim()
      ? [raw.trim()]
      : undefined;
  const outline = args.outline === true || args.outline === "true";
  return { sections: sections && sections.length ? sections : undefined, outline, active: outline || !!(sections && sections.length) };
}

/** A full `get_project_context` answer reduced to the outline or to the requested sections. */
export function shapeContextAnswer(answer: Record<string, unknown>, opts: SectionOptions): Record<string, unknown> {
  const full = typeof answer.context === "string" ? answer.context : "";
  const fullTokens = countAiContextTokens(full);
  if (opts.outline) {
    const { context: _omit, ...rest } = answer;
    void _omit;
    return {
      ...rest,
      fullTokens,
      outline: contextOutline(full),
      note: 'Outline only (no text). Call get_project_context again with sections: ["<heading>", ...] to load just those parts.',
    };
  }
  const sel = selectSections(full, opts.sections ?? []);
  return {
    ...answer,
    context: sel.context,
    partial: true,
    tokens: countAiContextTokens(sel.context),
    fullTokens,
    sections: { requested: opts.sections ?? [], matched: sel.matched, missing: sel.missing },
    ...(sel.missing.length ? { availableSections: contextOutline(full).filter((o) => o.level <= 2).map((o) => o.path) } : {}),
  };
}

/** Same, for an MCP tool result whose text is the JSON answer; anything else (not found, errors) is unchanged. */
export function shapeContextToolResult<T extends { isError?: unknown; content?: unknown }>(result: T, opts: SectionOptions): T {
  if (!opts.active || result?.isError) return result;
  const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
  const first = content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  let answer: unknown;
  try {
    answer = JSON.parse(first.text);
  } catch {
    return result; // e.g. "No AI Context is stored for key ..."
  }
  if (!answer || typeof answer !== "object" || typeof (answer as Record<string, unknown>).context !== "string") return result;
  const shaped = shapeContextAnswer(answer as Record<string, unknown>, opts);
  return { ...result, content: [{ type: "text", text: JSON.stringify(shaped, null, 2) }, ...content.slice(1)] };
}

export const SECTIONS_TOOL_HINT =
  " For a large AI Context, pass outline: true first to see its headings and token sizes, then sections: [\"<heading>\", ...] to load only those parts" +
  " (heading text or \"Parent > Child\", case-insensitive; part of a heading also matches, e.g. \"Release and publish\" finds \"Release and publish (Jenkins)\").";

export const SECTIONS_SCHEMA_PROPS = {
  sections: {
    type: "array",
    items: { type: "string" },
    description:
      "Load only these sections and their subsections: heading text or a \"Parent > Child\" path, case-insensitive; part of a heading also matches. The answer lists matched and missing names.",
  },
  outline: {
    type: "boolean",
    description: "Return only the headings (path, level, token estimate) without the text, to choose sections.",
  },
};
