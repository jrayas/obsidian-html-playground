import { getFrontMatterInfo, MarkdownView, Notice, parseYaml, type TFile, type WorkspaceLeaf } from "obsidian";
import { findManifests } from "./picker";
import { APP_PROPERTY, resolveNoteTarget, type NoteTarget } from "./noteTarget";
import { NoteAppView, VIEW_TYPE_NOTE_APP } from "./noteView";
import type HtmlPlaygroundPlugin from "../main";

/** Public workspace hooks avoid patching MarkdownView or intercepting unrelated file opens. */
export class NoteApps {
  private markdown = new WeakMap<WorkspaceLeaf, TFile>();
  private pending = new WeakMap<WorkspaceLeaf, object>();
  private stopped = false;

  constructor(private plugin: HtmlPlaygroundPlugin) {}

  register(): void {
    const { workspace, metadataCache } = this.plugin.app;
    this.plugin.registerView(VIEW_TYPE_NOTE_APP, (leaf) => new NoteAppView(leaf, this.plugin));
    this.plugin.registerEvent(workspace.on("file-open", () => this.checkActive()));
    this.plugin.registerEvent(workspace.on("active-leaf-change", () => this.checkActive()));
    this.plugin.registerEvent(metadataCache.on("changed", (file) => {
      for (const leaf of workspace.getLeavesOfType("markdown")) {
        if (leaf.view instanceof MarkdownView && leaf.view.file === file) void this.check(leaf);
      }
    }));
    workspace.onLayoutReady(() => {
      if (!this.stopped) this.refresh();
    });
    this.plugin.register(() => { this.stopped = true; });
    this.plugin.addCommand({
      id: "open-as-markdown",
      name: "Open as markdown",
      checkCallback: (checking) => {
        const view = workspace.getActiveViewOfType(NoteAppView);
        if (!view?.file) return false;
        if (!checking) void this.openMarkdown(view.leaf, view.file);
        return true;
      },
    });
  }

  refresh(): void {
    const { workspace } = this.plugin.app;
    for (const leaf of [...workspace.getLeavesOfType("markdown"), ...workspace.getLeavesOfType(VIEW_TYPE_NOTE_APP)]) {
      void this.check(leaf);
    }
  }

  async openMarkdown(leaf: WorkspaceLeaf, file: TFile, remember = true): Promise<void> {
    // Keep the source editable in this leaf until it navigates to another file.
    if (remember) this.markdown.set(leaf, file);
    else this.markdown.delete(leaf);
    this.pending.delete(leaf);
    await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "source" } });
  }

  async resolve(file: TFile): Promise<NoteTarget> {
    const value = await this.property(file);
    return this.resolveValue(value);
  }

  private async property(file: TFile): Promise<unknown> {
    const { metadataCache, vault } = this.plugin.app;
    const cache = metadataCache.getFileCache(file);
    if (cache) return cache.frontmatter?.[APP_PROPERTY];
    // Restored tabs can load before the metadata cache has indexed the note.
    const info = getFrontMatterInfo(await vault.cachedRead(file));
    const frontmatter: unknown = info.exists ? parseYaml(info.frontmatter) : null;
    return frontmatter && typeof frontmatter === "object" ? (frontmatter as Record<string, unknown>)[APP_PROPERTY] : undefined;
  }

  private resolveValue(value: unknown): Promise<NoteTarget> {
    const { app, settings } = this.plugin;
    return resolveNoteTarget(value, findManifests(app, settings.appsFolder, this.plugin.exclusionList()), this.plugin.exclusionList(), async (path) => {
      const file = app.vault.getFileByPath(path);
      return file ? app.vault.cachedRead(file) : null;
    });
  }

  private checkActive(): void {
    const leaf = this.plugin.app.workspace.getMostRecentLeaf();
    if (leaf) void this.check(leaf);
  }

  private async check(leaf: WorkspaceLeaf): Promise<void> {
    if (this.stopped) return;
    const view = leaf.view;
    if (!(view instanceof MarkdownView) && !(view instanceof NoteAppView)) return;
    const file = view.file;
    if (!file) return;
    if (this.markdown.get(leaf) !== file) this.markdown.delete(leaf);
    if (view instanceof NoteAppView) {
      if (!this.plugin.settings.openNotesAsApps) await this.openMarkdown(leaf, file, false);
      return;
    }
    if (!this.plugin.settings.openNotesAsApps || this.markdown.get(leaf) === file) return;
    const token = {};
    this.pending.set(leaf, token);
    const current = () => !this.stopped && this.pending.get(leaf) === token && leaf.view === view && view.file === file && this.plugin.settings.openNotesAsApps;
    try {
      const value = await this.property(file);
      if (value === undefined || !current()) return;
      const target = await this.resolveValue(value);
      if (!current()) return; // Never replace a newer navigation with a slow manifest read.
      if (!target.ok) { new Notice(`HTML Playground: ${target.error}`); return; }
      await leaf.setViewState({ type: VIEW_TYPE_NOTE_APP, state: { file: file.path, fromMarkdown: true } });
    } catch (error) {
      if (current()) new Notice(`HTML Playground: ${error instanceof Error ? error.message : "Could not open app."}`);
    } finally {
      if (this.pending.get(leaf) === token) this.pending.delete(leaf);
    }
  }
}
