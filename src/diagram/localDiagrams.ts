import * as path from "path";
import {
  ApiError,
  DiagramCounts,
  DiagramCreateBody,
  DiagramDetail,
  DiagramRow,
  DiagramSaveBody,
  DiagramSaveResult,
  DiagramVersionList,
  DiagramVersionMeta,
} from "../cloudApi";
import { listJson, localDiagramsDir, newId, readJson, removeFile, withLock, writeJsonAtomic } from "../localStore";

/**
 * Diagrams made without Anamnesis Cloud, one file each in ~/.anamnesis/local/diagrams. They follow the rules of the
 * cloud (st-ck-server AnamnesisDiagramService): revisions, a refused save on an older revision, and saves by hand
 * within five minutes as one version. Problems are the same `ApiError`s, so callers need not know where a diagram is.
 */

export const LOCAL_KEEP_DIAGRAM_VERSIONS = 30;
export const MAX_DIAGRAM_BYTES = 10 * 1024 * 1024;
const MERGE_MS = 5 * 60_000;

interface LocalVersion extends DiagramVersionMeta {
  document: string;
  startedAt: string;
}

interface StoredDiagram extends DiagramDetail {
  versions: LocalVersion[];
}

const fileOf = (id: string) => path.join(localDiagramsDir(), `${encodeURIComponent(id)}.json`);
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function read(id: string): StoredDiagram {
  const stored = readJson<StoredDiagram | undefined>(fileOf(id), undefined);
  if (!stored) throw new ApiError("Diagram not found", 404);
  return stored;
}

const all = (): StoredDiagram[] =>
  listJson(localDiagramsDir()).flatMap((file) => readJson<StoredDiagram | undefined>(file, undefined) ?? []);

const rowOf = ({ versions: _versions, document: _document, ...row }: StoredDiagram): DiagramRow => row;

/** Checks a document and counts what is in it, as the cloud does. */
export function readDocument(text: string): DiagramCounts & { document: string } {
  let file: any;
  try {
    file = JSON.parse(text);
  } catch {
    throw new ApiError("The document of the diagram is not valid JSON", 400);
  }
  const pages = file?.document?.pages;
  if (!Array.isArray(pages) || !pages.length || !pages.every((page) => page?.nodes && page?.connectors)) {
    throw new ApiError("The document is not a diagram: it has no pages", 400);
  }
  const document = JSON.stringify(file);
  const size = Buffer.byteLength(document);
  if (size > MAX_DIAGRAM_BYTES) throw new ApiError("The diagram is larger than 10 MB", 400);
  const sum = (key: "nodes" | "connectors") => pages.reduce((n: number, page) => n + Object.keys(page[key]).length, 0);
  return { document, pages: pages.length, shapes: sum("nodes"), lines: sum("connectors"), size };
}

function requireFreeName(projectName: string, name: string, except?: string): void {
  const taken = all().find((d) => d._id !== except && sameName(d.projectName, projectName) && sameName(d.name, name));
  if (taken) {
    throw new ApiError(`The project '${taken.projectName}' already has a diagram '${taken.name}'.`, 409, {
      reason: "name",
      id: taken._id,
      projectName: taken.projectName,
      name: taken.name,
    });
  }
}

export const listDiagrams = (): DiagramRow[] => all().map(rowOf);

export function getDiagram(id: string): DiagramDetail {
  const { versions: _versions, ...detail } = read(id);
  return detail;
}

export function createDiagram(body: DiagramCreateBody): DiagramSaveResult {
  const content = readDocument(body.document);
  return withLock(() => {
    requireFreeName(body.projectName, body.name);
    const now = new Date().toISOString();
    const { document, ...counts } = content;
    const source = body.source ?? "ide";
    const stored: StoredDiagram = {
      _id: newId(),
      projectName: body.projectName.trim(),
      name: body.name.trim(),
      ...content,
      revision: 1,
      appVersion: body.appVersion,
      updatedSource: source,
      createdAt: now,
      updatedAt: now,
      versions: [{ revision: 1, name: body.name.trim(), document, ...counts, source, changeSummary: body.changeSummary, createdAt: now, startedAt: now }],
    };
    writeJsonAtomic(fileOf(stored._id), stored);
    return { ...rowOf(stored), saveStatus: "created" };
  });
}

export function updateDiagram(id: string, body: DiagramSaveBody): DiagramSaveResult {
  const content = body.document === undefined ? undefined : readDocument(body.document);
  return withLock(() => {
    const stored = read(id);
    if (content && body.baseRevision !== stored.revision) {
      throw new ApiError(`The diagram '${stored.name}' was changed meanwhile.`, 409, {
        reason: "revision",
        id,
        latestRevision: stored.revision,
        updatedSource: stored.updatedSource,
      });
    }
    const projectName = body.projectName?.trim() || stored.projectName;
    const name = body.name?.trim() || stored.name;
    const isRenamed = projectName !== stored.projectName || name !== stored.name;
    if (isRenamed) requireFreeName(projectName, name, id);
    const isChanged = content !== undefined && content.document !== stored.document;
    if (!isChanged && !isRenamed) return { ...rowOf(stored), saveStatus: "unchanged" };

    const now = new Date();
    const at = now.toISOString();
    const source = body.source ?? "ide";
    let { versions } = stored;
    if (isChanged) {
      const { document, ...counts } = content;
      const [newest] = versions;
      const isContinued = source === "ide" && newest?.source === "ide" && now.getTime() - Date.parse(newest.startedAt) < MERGE_MS;
      versions = [
        { revision: stored.revision + 1, name, document, ...counts, source, changeSummary: body.changeSummary, createdAt: at, startedAt: isContinued ? newest.startedAt : at },
        ...(isContinued ? versions.slice(1) : versions),
      ].slice(0, LOCAL_KEEP_DIAGRAM_VERSIONS);
    }
    const next: StoredDiagram = {
      ...stored,
      ...(isChanged ? { ...content, revision: stored.revision + 1, appVersion: body.appVersion ?? stored.appVersion } : {}),
      projectName,
      name,
      updatedSource: source,
      updatedAt: at,
      versions,
    };
    writeJsonAtomic(fileOf(id), next);
    return { ...rowOf(next), saveStatus: "saved" };
  });
}

export const deleteDiagram = (id: string): boolean => withLock(() => removeFile(fileOf(id)));

export function listVersions(id: string): DiagramVersionList {
  const { versions, revision } = read(id);
  return {
    latestRevision: revision,
    versionsKept: LOCAL_KEEP_DIAGRAM_VERSIONS,
    versions: versions.map(({ document: _document, startedAt: _startedAt, ...meta }) => meta),
  };
}

export function getVersion(id: string, revision: number): DiagramVersionMeta & { document: string } {
  const found = read(id).versions.find((v) => v.revision === revision);
  if (!found) throw new ApiError(`Revision ${revision} is not available`, 404);
  const { startedAt: _startedAt, ...version } = found;
  return version;
}

export function restoreVersion(id: string, revision: number): DiagramSaveResult {
  const { document } = getVersion(id, revision);
  return updateDiagram(id, { document, baseRevision: read(id).revision, source: "restore", changeSummary: `Restored from revision ${revision}` });
}
