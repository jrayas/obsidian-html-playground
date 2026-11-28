import { FileView, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { AppRunner } from "./runner";
import type HtmlPlaygroundPlugin from "../main";

export const VIEW_TYPE_NOTE_APP = "html-playground-note-app";

/** FileView keeps the anchor note available to backlinks, rename and workspace history. */
export class NoteAppView extends FileView {
  private runner: AppRunner | null = null;
  private loadVersion = 0;

  constructor(leaf: WorkspaceLeaf, private plugin: HtmlPlaygroundPlugin) {
    super(leaf);
    this.addAction("file-text", "Open as markdown", () => {
      if (this.file) void plugin.noteApps.openMarkdown(this.leaf, this.file);
    });
  }

  getViewType(): string { return VIEW_TYPE_NOTE_APP; }
  getIcon(): string { return "layout-dashboard"; }
  // A different note must first open as markdown so its own property can be checked.
  canAcceptExtension(): boolean { return false; }

  async setState(state: Record<string, unknown>, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    // The markdown open already recorded navigation; switching its renderer is not another visit.
    if (state.fromMarkdown === true) result.history = false;
  }

  async onLoadFile(file: TFile): Promise<void> {
    this.disposeRunner();
    this.contentEl.empty();
    this.contentEl.addClass("hp-view");
    const version = this.loadVersion;
    const target = await this.plugin.noteApps.resolve(file);
    if (this.file !== file || version !== this.loadVersion) return;
    if (!this.plugin.settings.openNotesAsApps || !target.ok) {
      this.contentEl.createDiv({ cls: "hp-error", text: target.ok ? "Opening notes as apps is turned off." : target.error });
      return;
    }
    const runner = this.runner = new AppRunner(this.plugin, this.contentEl);
    await runner.load(target.manifestPath);
    if (this.runner !== runner) runner.dispose();
  }

  async onUnloadFile(): Promise<void> { this.disposeRunner(); }
  async onClose(): Promise<void> { this.disposeRunner(); }
  reload(): Promise<void> { return this.file ? this.onLoadFile(this.file) : Promise.resolve(); }

  private disposeRunner(): void {
    this.loadVersion++;
    this.runner?.dispose();
    this.runner = null;
  }
}
