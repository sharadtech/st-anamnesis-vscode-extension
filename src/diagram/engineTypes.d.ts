// The interface of dist/diagram-app/engine/engine.cjs. A copy of engine.d.ts in @sharadtech/st-tech-arc.

export const ENGINE_API: number;
export const MAX_TEXT_LENGTH: number;
export const GUIDE_TOPICS: readonly string[];

export interface EngineProblem {
  message: string;
  /** Line of the text, from 1. */
  line?: number;
  /** Place of the edit in its list, from 1. */
  op?: number;
}

/** Raised for a request that cannot be carried out. Nothing was changed then. */
export class EngineError extends Error {
  readonly problems: EngineProblem[];
  constructor(problems: EngineProblem[]);
}

export interface Finding {
  kind: string;
  page: string;
  elements: string[];
  message: string;
  suggestion: string;
}

export interface Summary {
  name: string;
  pages: { id: string; name: string; shapes: number; lines: number }[];
  shapes: number;
  lines: number;
}

export interface Result {
  document: string;
  summary: Summary;
  notes: string[];
  findings: Finding[];
}

export interface PageChange {
  page: string;
  state?: 'added' | 'removed';
  added: string[];
  changed: string[];
  removed: string[];
}

export interface EditResult extends Result {
  changes: PageChange[];
}

export type Page = string | number;

/** One edit. The guide to `editing` lists them all. */
export type Op =
  | { op: 'add'; text: string; near?: string | { of: string; side?: 'left' | 'right' | 'top' | 'bottom' }; after?: string; before?: string }
  | { op: 'set'; element: string; label?: string; attributes?: string; unset?: string[] }
  | { op: 'replace'; element: string; text: string }
  | { op: 'remove'; elements: string[] }
  | { op: 'enclose'; name: string; elements: string[]; label?: string; attributes?: string }
  | { op: 'arrange'; layout?: 'right' | 'down' }
  | { op: 'add-page'; name: string; text?: string }
  | { op: 'rename-page'; name: string }
  | { op: 'remove-page' };

export function versions(): { version: string; engineApi: number; hostApi: number; textVersion: string };
export function guide(topic?: string): string;
export function describeProblem(problem: EngineProblem): string;
export function createEmpty(name: string): Result;
export function createFromText(text: string, name?: string, ops?: readonly Op[], presets?: string): Result;
/** The style preset that the user selected. `presets` is the setting `st-tech-arc-poc:style-presets` as it is stored. */
export function presetInfo(presets: string | undefined): { name: string; types: string[] } | null;
export function edit(document: string, ops: readonly Op[], page?: Page, presets?: string): EditResult;
export function replaceText(document: string, text: string, page?: Page, presets?: string): EditResult;
export function rename(document: string, name: string): string;
export function summarize(document: string): Summary;
export function compare(before: string, after: string): PageChange[];
export function check(document: string, page?: Page): Finding[];
export function toText(document: string, request?: { page?: Page; detail?: 'outline' | 'text' | 'full'; elements?: readonly string[]; isMarkdown?: boolean }): string;
export function renderSvg(
  document: string,
  request?: { page?: Page; isDark?: boolean; elements?: readonly string[]; maxSize?: number },
): { svg: string; width: number; height: number; page: string };
export function locate(document: string, elements: readonly string[], page?: Page): { page: string; ids: string[] } | null;
/** The document of any file that the application writes: a saved diagram, or a text. */
export function openFile(contents: string, name: string): Result;
/** Two states that both began as `base`, in one document. Where both changed the same value, `mine` stays. */
export function merge(base: string, mine: string, theirs: string): { document: string; conflicts: number };
