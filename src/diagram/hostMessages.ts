/** Messages between the extension and the diagram application in a tab. The other side is src/host/types.ts of st-tech-arc-poc. */

export const HOST_API = 1;
export const HOST_CHANNEL = "arc-host";

export interface DiagramInfo {
  id: string;
  project: string;
  revision: number;
}

/** The logo beside the name of the diagram, as addresses of pictures for both themes of the application. */
export interface HostLogo {
  label: string;
  light: string;
  dark: string;
}

export interface PickedFile {
  name: string;
  data: Uint8Array;
}

interface OpenDiagram {
  document: string;
  info: DiagramInfo;
  isReadOnly: boolean;
}

export type ToApp =
  | ({ type: "init"; settings: Record<string, string>; ideTheme: "light" | "dark"; logo?: HostLogo } & OpenDiagram)
  | ({ type: "open" } & OpenDiagram)
  | { type: "saved"; sequence: number; revision: number }
  | { type: "remote"; document: string; info: DiagramInfo; round: number; author: "ai" | "user" }
  | { type: "setting"; key: string; value: string }
  | { type: "ide-theme"; theme: "light" | "dark" }
  | { type: "command"; command: { name: "pick" } | { name: "show"; elementIds: string[] } | { name: "reset-pick" } }
  | { type: "answer"; id: number; isDone: boolean; file?: PickedFile }
  | { type: "flush"; id: number };

export type FromApp =
  | { type: "ready"; api: number; version: string }
  | { type: "change"; document: string; name: string; sequence: number; round: number }
  | { type: "save-file"; id: number; name: string; mime: string; data: Uint8Array }
  | { type: "pick-file"; id: number; accept: string }
  | { type: "copy-text"; id: number; text: string }
  | { type: "setting"; key: string; value: string }
  | { type: "picking"; isOn: boolean }
  /** Save in the menu or by its key. A change that was not sent yet came before. */
  | { type: "save" }
  | { type: "open-link"; url: string }
  | { type: "flushed"; id: number }
  | { type: "problem"; message: string };
