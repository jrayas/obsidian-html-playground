import { getFrontMatterInfo, MarkdownView, Notice, parseYaml, stringifyYaml, type TAbstractFile, type TFile, type WorkspaceLeaf } from "obsidian";
import { findManifests } from "./picker";
import { dirname, parseManifest } from "./manifest";
import { AppView } from "./view";
import { resolvePath } from "../paths/resolver";
import { APP_PROPERTY, resolveNoteTarget, type NoteTarget } from "./noteTarget";
import { NoteAppView, VIEW_TYPE_NOTE_APP } from "./noteView";
import type HtmlPlaygroundPlugin from "../main";

/** Public workspace hooks avoid patching MarkdownView or intercepting unrelated file opens. */
export class NoteApps {
  private markdown = new WeakMap<WorkspaceLeaf, TFile>();
  private pending = new WeakMap<WorkspaceLeaf, object>();
  private stopped = false;
  private linking = false;
  private actions = new Map<WorkspaceLeaf, { view: MarkdownView; file: TFile; el: HTMLElement }>();

  constructor(private plugin: HtmlPlaygroundPlugin) {}

  register(): void {
    const { workspace, metadataCache, vault } = this.plugin.app;
    this.plugin.registerView(VIEW_TYPE_NOTE_APP, (leaf) => new NoteAppView(leaf, this.plugin));
    this.plugin.registerEvent(workspace.on("file-open", () => this.checkActive()));
    this.plugin.registerEvent(workspace.on("active-leaf-change", () => this.checkActive()));
    this.plugin.registerEvent(metadataCache.on("changed", (file) => {
      for (const leaf of workspace.getLeavesOfType("markdown")) {
        if (leaf.view instanceof MarkdownView && leaf.view.file === file) void this.check(leaf);
      }
    }));
    this.plugin.registerEvent(workspace.on("layout-change", () => this.pruneActions()));
    const manifestChanged = (file: TAbstractFile) => {
      if (file.name === "manifest.json") this.refresh();
    };
    this.plugin.registerEvent(vault.on("create", manifestChanged));
    this.plugin.registerEvent(vault.on("modify", manifestChanged));
    this.plugin.registerEvent(vault.on("delete", manifestChanged));
    this.plugin.registerEvent(vault.on("rename", () => this.refresh()));
    workspace.onLayoutReady(() => {
      if (!this.stopped) this.refresh();
    });
    this.plugin.register(() => {
      this.stopped = true;
      for (const leaf of this.actions.keys()) this.removeAction(leaf);
    });
    this.plugin.addCommand({
      id: "open-as-app",
      name: "Open as app",
      checkCallback: (checking) => {
        const view = workspace.getActiveViewOfType(MarkdownView);
        const action = view && this.actions.get(view.leaf);
        if (!this.plugin.settings.openNotesAsApps || !action || action.view !== view || action.file !== view?.file) return false;
        if (!checking) void this.openAsApp(view.leaf);
        return true;
      },
    });
    this.plugin.addCommand({
      id: "make-app-linkable",
      name: "Make this app linkable",
      checkCallback: (checking) => {
        const view = workspace.getActiveViewOfType(AppView) ?? workspace.getActiveViewOfType(NoteAppView);
        if (!view || (view instanceof NoteAppView && !view.file) || this.linking) return false;
        if (!checking) void this.makeLinkable(view);
        return true;
      },
    });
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
    this.pruneActions();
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
    await this.check(leaf);
  }

  async openAsApp(leaf: WorkspaceLeaf): Promise<void> {
    await this.check(leaf, true);
  }

  async makeLinkable(view: AppView | NoteAppView): Promise<void> {
    if (this.linking || this.stopped) return;
    this.linking = true;
    const { vault, workspace } = this.plugin.app;
    try {
      let file = view instanceof NoteAppView ? view.file : null;
      if (view instanceof AppView) {
        const target = await this.resolveValue(view.getState().manifestPath);
        if (!target.ok) throw new Error(target.error);
        for (const note of vault.getMarkdownFiles()) {
          const value = await this.property(note);
          if (typeof value !== "string") continue;
          const existing = await this.resolveValue(value);
          if (existing.ok && existing.manifestPath === target.manifestPath) { file = note; break; }
        }
        if (!file) {
          const manifestFile = vault.getFileByPath(target.manifestPath);
          if (!manifestFile) throw new Error("App not found.");
          const parsed = parseManifest(await vault.cachedRead(manifestFile));
          if (!parsed.ok) throw new Error(parsed.error);
          const folder = dirname(target.manifestPath);
          const parent = dirname(folder);
          const name = appNoteName(parsed.manifest.name);
          const prefix = parent ? `${parent}/` : "";
          const notePath = (suffix: number) => {
            const resolved = resolvePath(`${prefix}${name}${suffix ? ` ${suffix}` : ""}.md`, { allowRelativeFallback: false, exclusions: this.plugin.exclusionList() });
            if (!resolved.ok) throw new Error("Could not create an app note at this path.");
            return resolved.path;
          };
          let path = notePath(0);
          for (let suffix = 1; vault.getAbstractFileByPath(path); suffix++) path = notePath(suffix);
          if (this.stopped) return;
          file = await vault.create(path, `---\n${stringifyYaml({ [APP_PROPERTY]: folder || target.manifestPath })}---\n`);
        }
      }
      if (!file || this.stopped) return;
      const leaf = workspace.getLeaf("tab");
      await leaf.openFile(file);
      workspace.setActiveLeaf(leaf, { focus: true });
      const link = this.plugin.app.metadataCache.fileToLinktext(file, "", true);
      new Notice(`HTML Playground: link to this app with [[${link}]].`);
    } catch (error) {
      new Notice(`HTML Playground: ${error instanceof Error ? error.message : "Could not make this app linkable."}`);
    } finally {
      this.linking = false;
    }
  }

  private removeAction(leaf: WorkspaceLeaf): void {
    this.actions.get(leaf)?.el.remove();
    this.actions.delete(leaf);
  }

  private pruneActions(): void {
    const leaves = this.plugin.app.workspace.getLeavesOfType("markdown");
    for (const [leaf, action] of this.actions) {
      if (!leaves.includes(leaf) || leaf.view !== action.view || action.view.file !== action.file) this.removeAction(leaf);
    }
  }

  private showAction(view: MarkdownView, file: TFile): void {
    const el = view.addAction("layout-dashboard", "Open as app", () => { void this.openAsApp(view.leaf); });
    this.actions.set(view.leaf, { view, file, el });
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

  private async check(leaf: WorkspaceLeaf, explicit = false): Promise<void> {
    if (this.stopped) return;
    this.removeAction(leaf);
    const view = leaf.view;
    if (!(view instanceof MarkdownView) && !(view instanceof NoteAppView)) return;
    const file = view.file;
    if (!file) return;
    if (this.markdown.get(leaf) !== file) this.markdown.delete(leaf);
    if (view instanceof NoteAppView) {
      if (!this.plugin.settings.openNotesAsApps) await this.openMarkdown(leaf, file, false);
      return;
    }
    if (!this.plugin.settings.openNotesAsApps) return;
    const token = {};
    this.pending.set(leaf, token);
    const current = () => !this.stopped && this.pending.get(leaf) === token && leaf.view === view && view.file === file && this.plugin.settings.openNotesAsApps;
    try {
      const value = await this.property(file);
      if (value === undefined || !current()) return;
      const target = await this.resolveValue(value);
      if (!current()) return; // Never replace a newer navigation with a slow manifest read.
      if (!target.ok) {
        if (explicit || this.markdown.get(leaf) !== file) new Notice(`HTML Playground: ${target.error}`);
        return;
      }
      if (!explicit && this.markdown.get(leaf) === file) { this.showAction(view, file); return; }
      this.markdown.delete(leaf);
      await leaf.setViewState({ type: VIEW_TYPE_NOTE_APP, state: { file: file.path, fromMarkdown: true } });
    } catch (error) {
      if (current()) new Notice(`HTML Playground: ${error instanceof Error ? error.message : "Could not open app."}`);
    } finally {
      if (this.pending.get(leaf) === token) this.pending.delete(leaf);
    }
  }
}

/** Keep generated notes portable and safe to use in a wikilink. */
function appNoteName(name: string): string {
  const clean = Array.from(name, (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char).join("")
    .replace(/[\\/:*?"<>|#[\]^%]/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "") || "HTML app";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) ? `_${clean}` : clean;
}
