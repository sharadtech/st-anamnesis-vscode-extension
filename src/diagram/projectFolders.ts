import { changeDiagramSetting, diagramSettings } from "./diagramStore";

/**
 * The projects of the accordion "AI Diagrams". A project is a folder that the user makes, names and deletes, and it has
 * nothing to do with the folders that are open in the IDE. A diagram only names its project, so this list is what keeps a
 * project without diagrams. It is a setting of the account, and settingsSync.ts joins the lists of two machines by `id`.
 */

export const PROJECTS_KEY = "anamnesis:diagram-projects";

interface ProjectFolder {
  id: string;
  name: string;
}

/** "Shop" and "shop" are the same project, as on the server. */
export const projectKey = (name: string): string => name.trim().toLowerCase();

function read(text: string | undefined): ProjectFolder[] {
  try {
    const list: unknown = JSON.parse(text ?? "[]");
    return Array.isArray(list) ? list.filter((one) => typeof one?.id === "string" && typeof one.name === "string") : [];
  } catch {
    return [];
  }
}

export const projectFolders = (): string[] => read(diagramSettings()[PROJECTS_KEY]).map(({ name }) => name);

const change = (next: (folders: ProjectFolder[]) => ProjectFolder[]): void =>
  changeDiagramSetting(PROJECTS_KEY, (text) => JSON.stringify(next(read(text))));

/** Keeps a project in the list, also when it has no diagrams. */
export function keepProject(name: string): void {
  const id = projectKey(name);
  change((folders) => (folders.some((one) => one.id === id) ? folders : [...folders, { id, name: name.trim() }]));
}

export function forgetProject(name: string): void {
  change((folders) => folders.filter(({ id }) => id !== projectKey(name)));
}

/** The new name stands where the old one was. */
export function renameFolder(from: string, to: string): void {
  const renamed = { id: projectKey(to), name: to.trim() };
  change((folders) => [...folders.filter(({ id }) => id !== projectKey(from) && id !== renamed.id), renamed]);
}
