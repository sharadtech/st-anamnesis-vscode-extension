import * as vscode from "vscode";
import { isLocalId } from "./api";
import { TreeFilter } from "./treeFilter";

/** What the trees of the sidebar have in common. */

export class MessageTreeItem extends vscode.TreeItem {
  constructor(
    public readonly tag: string,
    label: string,
    detail: string,
    icon: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "message";
    this.description = detail;
    this.iconPath = new vscode.ThemeIcon(icon);
  }
}

export const localSuffix = (id: string | undefined) => (isLocalId(id) ? " · local (not uploaded yet)" : "");

/** Applies a view's text filter and reports "x of y" next to the view title. */
export function filtered<T>(filter: TreeFilter, items: T[], fields: (item: T) => Array<string | undefined>): T[] {
  const shown = items.filter((i) => filter.matches(...fields(i)));
  filter.report(shown.length, items.length);
  return shown;
}

export const noMatch = (filter: TreeFilter) => new MessageTreeItem("no-match", filter.noMatchText(), "", "filter");
