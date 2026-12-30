import * as vscode from "vscode";

/**
 * Filtering for one sidebar tree view.
 *
 * - Filter button (`find`): the IDE's own find box for trees (`list.find`), which opens inside the view right
 *   under its title bar. It highlights (or, with its filter toggle, hides) rows by label as you type.
 *   VS Code has no API for a text box of our own inside a TreeView.
 * - Saved Filter (`prompt`, in the view's ... menu): an input box; the extension filters the rows (name and
 *   details, also collapsed children), shows `"jen" · 3 of 41` next to the view title and a Clear Filter
 *   button (context key `anamnesis.filter.<key>`). The text is kept per view until it is cleared.
 */
export class TreeFilter {
  private _text: string;
  private _view: vscode.TreeView<unknown> | undefined;
  private _viewId: string | undefined;
  private _debounce: NodeJS.Timeout | undefined;

  constructor(
    private readonly state: vscode.Memento,
    /** Short key, e.g. "projects" (context key anamnesis.filter.projects). */
    readonly key: string,
    /** Plural noun shown in the input box, e.g. "knowledge graphs". */
    readonly noun: string,
    private readonly onChange: () => void,
    /** Runs before the find box opens. It knows only rows that were loaded, so a tree opens its rows here. */
    private readonly beforeFind?: () => Promise<void>
  ) {
    this._text = state.get<string>(this.stateKey, "") ?? "";
    void this.updateContext();
  }

  private get stateKey(): string {
    return `anamnesis.filter.${this.key}`;
  }

  get text(): string {
    return this._text;
  }

  get active(): boolean {
    return this._text.trim().length > 0;
  }

  attach(view: vscode.TreeView<unknown>, viewId: string): void {
    this._view = view;
    this._viewId = viewId;
  }

  /** Opens the IDE's find box inside the view (under its title bar); falls back to the Saved Filter box. */
  async find(): Promise<void> {
    if (!this._viewId) {
      this.prompt();
      return;
    }
    try {
      await vscode.commands.executeCommand(`${this._viewId}.focus`);
      await this.beforeFind?.();
      await vscode.commands.executeCommand("list.find");
    } catch {
      this.prompt();
    }
  }

  /** True when every word of the filter appears in one of the fields (case-insensitive). */
  matches(...fields: Array<string | undefined>): boolean {
    if (!this.active) return true;
    const hay = fields.filter(Boolean).join(" ").toLowerCase();
    return this._text
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .every((word) => hay.includes(word));
  }

  /** Shows `"text" · shown of total` next to the view title (nothing when no filter). */
  report(shown: number, total: number): void {
    if (!this._view) return;
    this._view.description = this.active ? `"${this._text.trim()}" · ${shown} of ${total}` : undefined;
  }

  /** Message row for an empty filtered list. */
  noMatchText(): string {
    return `No ${this.noun} match "${this._text.trim()}"`;
  }

  /** Opens the filter box; the tree updates as you type. Enter or Esc closes it and keeps the filter. */
  prompt(): void {
    const box = vscode.window.createInputBox();
    box.title = `Filter ${this.noun}`;
    box.placeholder = `Type to filter ${this.noun} (words match anywhere in the name or details)`;
    box.prompt = "The list updates as you type. Enter or Esc keeps the filter; clear it with the Clear Filter button.";
    box.value = this._text;
    box.onDidChangeValue((value) => {
      if (this._debounce) clearTimeout(this._debounce);
      this._debounce = setTimeout(() => this.set(value), 150);
    });
    box.onDidAccept(() => {
      if (this._debounce) clearTimeout(this._debounce);
      this.set(box.value);
      box.hide();
    });
    box.onDidHide(() => box.dispose());
    box.show();
  }

  clear(): void {
    this.set("");
  }

  set(value: string): void {
    const next = value ?? "";
    if (next === this._text) return;
    this._text = next;
    void this.state.update(this.stateKey, next);
    void this.updateContext();
    if (!this.active && this._view) this._view.description = undefined;
    this.onChange();
  }

  private updateContext(): Thenable<unknown> {
    return vscode.commands.executeCommand("setContext", `anamnesis.filter.${this.key}`, this.active);
  }
}
