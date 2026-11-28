import { beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownView, Notice, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { NoteApps } from "../src/apps/noteApps";
import { NoteAppView, VIEW_TYPE_NOTE_APP } from "../src/apps/noteView";
import type HtmlPlaygroundPlugin from "../src/main";

vi.mock("obsidian", () => {
  class FileView {
    file: TFile | null = null;
    constructor(public leaf: WorkspaceLeaf) {}
    addAction() {}
    async setState(_state: unknown, result: ViewStateResult) { result.history = true; }
  }
  return { FileView, MarkdownView: class extends FileView {}, Notice: vi.fn(), getFrontMatterInfo: vi.fn(), parseYaml: vi.fn() };
});
vi.mock("../src/apps/picker", () => ({ findManifests: () => ["Apps/Tracker/manifest.json"] }));
vi.mock("../src/apps/runner", () => ({ AppRunner: vi.fn() }));

const note = { path: "Tracker.md" } as TFile;
const plain = { path: "Plain.md" } as TFile;
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };

function setup() {
  const callbacks = new Map<string, (...args: unknown[]) => void>();
  const cleanup: Array<() => void> = [];
  const properties = new Map<TFile, unknown>([[note, "Apps/Tracker"]]);
  const read = vi.fn(async () => '{"name":"Tracker"}');
  const setViewState = vi.fn(async () => {});
  const leaf = { setViewState } as unknown as WorkspaceLeaf;
  const view = new MarkdownView(leaf);
  view.file = note;
  leaf.view = view;
  const plugin = {
    settings: { openNotesAsApps: true, appsFolder: "Apps" },
    app: {
      workspace: {
        on: (event: string, callback: (...args: unknown[]) => void) => { callbacks.set(event, callback); },
        onLayoutReady: (callback: () => void) => { callbacks.set("ready", callback); },
        getMostRecentLeaf: () => leaf,
        getLeavesOfType: () => [leaf],
        getActiveViewOfType: () => null,
      },
      metadataCache: {
        on: (event: string, callback: (...args: unknown[]) => void) => { callbacks.set(event, callback); },
        getFileCache: (file: TFile) => ({ frontmatter: { "html-playground-app": properties.get(file) } }),
      },
      vault: { getFileByPath: () => ({}), cachedRead: read },
    },
    exclusionList: () => [],
    registerView: vi.fn(), registerEvent: vi.fn(), addCommand: vi.fn(),
    register: (callback: () => void) => cleanup.push(callback),
  } as unknown as HtmlPlaygroundPlugin;
  const controller = plugin.noteApps = new NoteApps(plugin);
  controller.register();
  const open = async (file: TFile) => {
    view.file = file;
    callbacks.get("file-open")?.(file);
    await settle();
  };
  return { controller, plugin, leaf, view, open, read, callbacks, cleanup, properties, setViewState };
}

beforeEach(() => vi.clearAllMocks());

describe("note app navigation", () => {
  it("replaces the same leaf and preserves the source file", async () => {
    const s = setup();
    await s.open(note);
    expect(s.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_NOTE_APP, state: { file: "Tracker.md", fromMarkdown: true } });
  });
  it("leaves plain notes and disabled behavior untouched", async () => {
    const s = setup();
    await s.open(plain);
    s.plugin.settings.openNotesAsApps = false;
    await s.open(note);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.setViewState).not.toHaveBeenCalled();
  });
  it("leaves invalid manifests in markdown with a notice", async () => {
    const s = setup();
    s.read.mockResolvedValue("{}");
    await s.open(note);
    expect(s.setViewState).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalled();
  });
  it("does not replace a newer navigation when a manifest read finishes late", async () => {
    const s = setup();
    let finish!: (value: string) => void;
    s.read.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await s.open(note);
    await s.open(plain);
    finish('{"name":"Tracker"}');
    await settle();
    expect(s.setViewState).not.toHaveBeenCalled();
  });
  it("does not redirect after unload or after the setting is disabled mid-read", async () => {
    for (const stop of ["unload", "setting"]) {
      const s = setup();
      let finish!: (value: string) => void;
      s.read.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      await s.open(note);
      if (stop === "unload") s.cleanup.forEach((f) => f());
      else s.plugin.settings.openNotesAsApps = false;
      finish('{"name":"Tracker"}');
      await settle();
      expect(s.setViewState).not.toHaveBeenCalled();
    }
  });
  it("keeps explicit source editing until another note opens in that leaf", async () => {
    const s = setup();
    await s.controller.openMarkdown(s.leaf, note);
    vi.mocked(s.setViewState).mockClear();
    await s.open(note);
    expect(s.setViewState).not.toHaveBeenCalled();
    await s.open(plain);
    await s.open(note);
    expect(s.setViewState).toHaveBeenCalledOnce();
  });
  it("turns an existing app note into markdown when disabled", async () => {
    const s = setup();
    const appView = new NoteAppView(s.leaf, s.plugin);
    appView.file = note;
    s.leaf.view = appView;
    s.plugin.settings.openNotesAsApps = false;
    s.callbacks.get("active-leaf-change")?.(s.leaf);
    await settle();
    expect(s.setViewState).toHaveBeenCalledWith({ type: "markdown", state: { file: "Tracker.md", mode: "source" } });
    s.leaf.view = s.view;
    vi.mocked(s.setViewState).mockClear();
    s.plugin.settings.openNotesAsApps = true;
    await s.open(note);
    expect(s.setViewState).toHaveBeenCalledOnce();
  });
  it("does not add a second history entry when replacing markdown", async () => {
    const s = setup();
    const view = new NoteAppView(s.leaf, s.plugin);
    const result = { history: false };
    await view.setState({ file: note.path, fromMarkdown: true }, result);
    expect(result.history).toBe(false);
    await view.setState({ file: note.path }, result);
    expect(result.history).toBe(true);
  });
  it("does not reuse the app view for the next ordinary markdown file", () => {
    const s = setup();
    expect(new NoteAppView(s.leaf, s.plugin).canAcceptExtension()).toBe(false);
  });
});
