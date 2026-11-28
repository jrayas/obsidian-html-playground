import { beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownView, Notice, type Command, type TFile, type ViewState, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { NoteApps } from "../src/apps/noteApps";
import { NoteAppView, VIEW_TYPE_NOTE_APP } from "../src/apps/noteView";
import type HtmlPlaygroundPlugin from "../src/main";

vi.mock("obsidian", () => {
  class FileView {
    file: TFile | null = null;
    constructor(public leaf: WorkspaceLeaf) {}
    addAction() { return { remove: vi.fn() }; }
    async setState(_state: unknown, result: ViewStateResult) { result.history = true; }
  }
  return { FileView, ItemView: class extends FileView {}, MarkdownView: class extends FileView {}, Notice: vi.fn(), getFrontMatterInfo: vi.fn(), parseYaml: vi.fn() };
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
  const setViewState = vi.fn(async (state: ViewState) => {
    if (state.type === "markdown") {
      leaf.view = view;
      view.file = state.state?.file === note.path ? note : plain;
    }
  });
  const leaf = { setViewState } as unknown as WorkspaceLeaf;
  const view = new MarkdownView(leaf);
  view.file = note;
  leaf.view = view;
  const addAction = vi.spyOn(view, "addAction");
  const addCommand = vi.fn<(command: Command) => void>();
  const plugin = {
    settings: { openNotesAsApps: true, appsFolder: "Apps" },
    app: {
      workspace: {
        on: (event: string, callback: (...args: unknown[]) => void) => { callbacks.set(event, callback); },
        onLayoutReady: (callback: () => void) => { callbacks.set("ready", callback); },
        getMostRecentLeaf: () => leaf,
        getLeavesOfType: () => [leaf],
        getActiveViewOfType: (type: typeof MarkdownView | typeof NoteAppView) => leaf.view instanceof type ? leaf.view : null,
      },
      metadataCache: {
        on: (event: string, callback: (...args: unknown[]) => void) => { callbacks.set(event, callback); },
        getFileCache: (file: TFile) => ({ frontmatter: { "html-playground-app": properties.get(file) } }),
      },
      vault: {
        getFileByPath: () => ({}), cachedRead: read,
        on: (event: string, callback: (...args: unknown[]) => void) => { callbacks.set(`vault:${event}`, callback); },
      },
    },
    exclusionList: () => [],
    registerView: vi.fn(), registerEvent: vi.fn(), addCommand,
    register: (callback: () => void) => cleanup.push(callback),
  } as unknown as HtmlPlaygroundPlugin;
  const controller = plugin.noteApps = new NoteApps(plugin);
  controller.register();
  const open = async (file: TFile) => {
    view.file = file;
    callbacks.get("file-open")?.(file);
    await settle();
  };
  return { controller, plugin, leaf, view, open, read, callbacks, cleanup, properties, setViewState, addAction, addCommand };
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
  it("returns from source through the header action in the same leaf and clears the override", async () => {
    const s = setup();
    await s.controller.openMarkdown(s.leaf, note);
    expect(s.addAction).toHaveBeenLastCalledWith("layout-dashboard", "Open as app", expect.any(Function));
    const callback = s.addAction.mock.lastCall?.[2];
    const el = s.addAction.mock.results.at(-1)?.value as { remove: ReturnType<typeof vi.fn> };
    s.setViewState.mockClear();
    callback?.(new Event("click") as MouseEvent);
    await settle();
    expect(s.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_NOTE_APP, state: { file: note.path, fromMarkdown: true } });
    expect(el.remove).toHaveBeenCalled();
    s.setViewState.mockClear();
    await s.open(note);
    expect(s.setViewState).toHaveBeenCalledOnce();
  });
  it("offers the reverse command only for a validated markdown app note", async () => {
    const s = setup();
    const command = s.addCommand.mock.calls.find(([command]) => command.id === "open-as-app")?.[0];
    expect(command?.checkCallback?.(true)).toBe(false);
    await s.controller.openMarkdown(s.leaf, note);
    expect(command?.checkCallback?.(true)).toBe(true);
    s.setViewState.mockClear();
    expect(command?.checkCallback?.(false)).toBe(true);
    await settle();
    expect(s.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE_NOTE_APP, state: { file: note.path, fromMarkdown: true } });
    await s.open(plain);
    expect(command?.checkCallback?.(true)).toBe(false);
  });
  it("removes the source action when the property or manifest becomes invalid", async () => {
    for (const invalidation of ["property", "manifest"]) {
      const s = setup();
      await s.controller.openMarkdown(s.leaf, note);
      const el = s.addAction.mock.results.at(-1)?.value as { remove: ReturnType<typeof vi.fn> };
      s.addAction.mockClear();
      if (invalidation === "property") {
        s.properties.set(note, undefined);
        s.callbacks.get("changed")?.(note);
      } else {
        s.read.mockResolvedValue("{}");
        s.callbacks.get("vault:modify")?.({ name: "manifest.json" });
      }
      await settle();
      expect(el.remove).toHaveBeenCalled();
      expect(s.addAction).not.toHaveBeenCalled();
    }
  });
  it("revalidates an explicit open and keeps source mode when validation fails", async () => {
    const s = setup();
    await s.controller.openMarkdown(s.leaf, note);
    s.setViewState.mockClear();
    s.read.mockResolvedValue("{}");
    await s.controller.openAsApp(s.leaf);
    expect(s.setViewState).not.toHaveBeenCalled();
    s.read.mockResolvedValue('{"name":"Tracker"}');
    await s.open(note);
    expect(s.setViewState).not.toHaveBeenCalled();
    expect(s.addAction).toHaveBeenCalledTimes(2);
  });
  it("ignores a late explicit open after the leaf navigates elsewhere", async () => {
    const s = setup();
    await s.controller.openMarkdown(s.leaf, note);
    s.setViewState.mockClear();
    let finish!: (value: string) => void;
    s.read.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const opening = s.controller.openAsApp(s.leaf);
    await settle();
    await s.open(plain);
    finish('{"name":"Tracker"}');
    await opening;
    expect(s.setViewState).not.toHaveBeenCalled();
  });
  it("cleans up header actions on plugin unload and respects the off setting", async () => {
    const s = setup();
    await s.controller.openMarkdown(s.leaf, note);
    const el = s.addAction.mock.results.at(-1)?.value as { remove: ReturnType<typeof vi.fn> };
    s.plugin.settings.openNotesAsApps = false;
    s.controller.refresh();
    await settle();
    expect(el.remove).toHaveBeenCalled();
    s.addAction.mockClear();
    s.setViewState.mockClear();
    await s.controller.openAsApp(s.leaf);
    expect(s.addAction).not.toHaveBeenCalled();
    expect(s.setViewState).not.toHaveBeenCalled();
    s.plugin.settings.openNotesAsApps = true;
    await s.open(note);
    const latest = s.addAction.mock.results.at(-1)?.value as { remove: ReturnType<typeof vi.fn> };
    s.cleanup.forEach((f) => f());
    expect(latest.remove).toHaveBeenCalled();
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
