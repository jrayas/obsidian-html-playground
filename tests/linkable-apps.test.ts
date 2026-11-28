import { beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownView, Notice, parseYaml, type Command, type TFile, type WorkspaceLeaf } from "obsidian";
import { NoteApps } from "../src/apps/noteApps";
import { AppView } from "../src/apps/view";
import { NoteAppView } from "../src/apps/noteView";
import type HtmlPlaygroundPlugin from "../src/main";

vi.mock("obsidian", () => {
  class View {
    file: TFile | null = null;
    constructor(public leaf: WorkspaceLeaf) {}
    addAction() { return { remove: vi.fn() }; }
  }
  return {
    FileView: View, ItemView: View, MarkdownView: class extends View {}, FuzzySuggestModal: class {},
    Notice: vi.fn(), parseYaml: vi.fn(),
    getFrontMatterInfo: () => ({ exists: true, frontmatter: "html-playground-app: Apps/Tracker" }),
    stringifyYaml: (value: Record<string, unknown>) => Object.entries(value).map(([key, val]) => `${key}: ${JSON.stringify(val)}\n`).join(""),
  };
});
vi.mock("../src/apps/runner", () => ({ AppRunner: vi.fn() }));

function setup(name = "Tracker", manifestPath = "Apps/Tracker/manifest.json") {
  const files = new Map<string, TFile>();
  const contents = new Map<string, string>();
  const properties = new Map<TFile, unknown>();
  const addFile = (path: string, content: string, property?: unknown) => {
    const file = { path, name: path.split("/").at(-1), basename: path.split("/").at(-1)?.replace(/\.md$/, ""), extension: path.split(".").at(-1) } as TFile;
    files.set(path, file);
    contents.set(path, content);
    properties.set(file, property);
    return file;
  };
  addFile(manifestPath, JSON.stringify({ name }));
  const create = vi.fn(async (path: string, content: string) => {
    if (files.has(path)) throw new Error("File already exists.");
    return addFile(path, content, JSON.parse(content.split("\n")[1].slice("html-playground-app: ".length)));
  });
  const read = vi.fn(async (file: TFile) => contents.get(file.path)!);
  const openFile = vi.fn(async (_file: TFile) => {});
  const newLeaf = { openFile } as unknown as WorkspaceLeaf;
  const leaf = {} as WorkspaceLeaf;
  const getLeaf = vi.fn(() => newLeaf);
  const addCommand = vi.fn<(command: Command) => void>();
  const exclusions: string[] = [];
  const plugin = {
    settings: { openNotesAsApps: true, appsFolder: "Apps" },
    app: {
      workspace: {
        on: vi.fn(), onLayoutReady: vi.fn(), getLeaf, setActiveLeaf: vi.fn(),
        getActiveViewOfType: (type: typeof AppView | typeof NoteAppView) => leaf.view instanceof type ? leaf.view : null,
      },
      metadataCache: {
        on: vi.fn(),
        getFileCache: (file: TFile) => properties.has(file) ? { frontmatter: { "html-playground-app": properties.get(file) } } : null,
        fileToLinktext: (file: TFile) => file.path.replace(/\.md$/, ""),
      },
      vault: {
        on: vi.fn(), getFiles: () => [...files.values()],
        getMarkdownFiles: () => [...files.values()].filter((file) => file.extension === "md"),
        getFileByPath: (path: string) => files.get(path) ?? null,
        getAbstractFileByPath: (path: string) => files.get(path) ?? null,
        cachedRead: read, create,
      },
    },
    exclusionList: () => exclusions,
    registerView: vi.fn(), registerEvent: vi.fn(), register: vi.fn(), addCommand,
  } as unknown as HtmlPlaygroundPlugin;
  const controller = plugin.noteApps = new NoteApps(plugin);
  controller.register();
  const view = new AppView(leaf, plugin);
  vi.spyOn(view, "getState").mockReturnValue({ manifestPath });
  leaf.view = view;
  const command = addCommand.mock.calls.find(([command]) => command.id === "make-app-linkable")![0];
  return { plugin, controller, view, leaf, command, create, read, files, contents, properties, exclusions, addFile, openFile, getLeaf };
}

beforeEach(() => vi.clearAllMocks());

describe("Make this app linkable", () => {
  it("creates a property-only note beside the app folder and opens a new tab", async () => {
    const s = setup();
    expect(s.command.name).toBe("Make this app linkable");
    expect(s.command.checkCallback?.(true)).toBe(true);
    expect(s.create).not.toHaveBeenCalled();
    await s.controller.makeLinkable(s.view);
    expect(s.create).toHaveBeenCalledExactlyOnceWith("Apps/Tracker.md", '---\nhtml-playground-app: "Apps/Tracker"\n---\n');
    expect(s.getLeaf).toHaveBeenCalledWith("tab");
    expect(s.openFile).toHaveBeenCalledWith(s.files.get("Apps/Tracker.md"));
    expect(Notice).toHaveBeenCalledWith("HTML Playground: link to this app with [[Apps/Tracker]].");
  });

  it("does not overwrite notes or folders when choosing a numbered filename", async () => {
    const s = setup();
    s.addFile("Apps/Tracker.md", "keep");
    s.files.set("Apps/Tracker 1.md", { path: "Apps/Tracker 1.md" } as TFile);
    await s.controller.makeLinkable(s.view);
    expect(s.create.mock.calls[0]?.[0]).toBe("Apps/Tracker 2.md");
    expect(s.contents.get("Apps/Tracker.md")).toBe("keep");
  });

  it.each(["Apps/Tracker", "Apps/Tracker/manifest.json", " Apps/Tracker/ "])("reuses a note anywhere in the vault pointing to %s", async (property) => {
    const s = setup();
    s.addFile("Unrelated.md", "plain");
    const existing = s.addFile("Notes/My tracker.md", "source", property);
    await s.controller.makeLinkable(s.view);
    expect(s.create).not.toHaveBeenCalled();
    expect(s.openFile).toHaveBeenCalledWith(existing);
    expect(s.contents.get(existing.path)).toBe("source");
  });

  it("finds an existing note before the metadata cache has indexed it", async () => {
    const s = setup();
    const existing = s.addFile("Elsewhere.md", "---\nhtml-playground-app: Apps/Tracker\n---\n");
    s.properties.delete(existing);
    vi.mocked(parseYaml).mockReturnValue({ "html-playground-app": "Apps/Tracker" });
    await s.controller.makeLinkable(s.view);
    expect(s.create).not.toHaveBeenCalled();
    expect(s.openFile).toHaveBeenCalledWith(existing);
  });

  it("reopens a note-backed app's own note without creating another", async () => {
    const s = setup();
    const view = new NoteAppView(s.leaf, s.plugin);
    view.file = s.addFile("Original.md", "source", "Apps/Tracker");
    s.leaf.view = view;
    expect(s.command.checkCallback?.(true)).toBe(true);
    await s.controller.makeLinkable(view);
    expect(s.create).not.toHaveBeenCalled();
    expect(s.openFile).toHaveBeenCalledWith(view.file);
  });

  it("is unavailable outside app views or when a note app has no file", () => {
    const s = setup();
    s.leaf.view = new MarkdownView(s.leaf);
    expect(s.command.checkCallback?.(true)).toBe(false);
    expect(s.command.checkCallback?.(false)).toBe(false);
    s.leaf.view = new NoteAppView(s.leaf, s.plugin);
    expect(s.command.checkCallback?.(true)).toBe(false);
    expect(s.create).not.toHaveBeenCalled();
  });

  it.each(["invalid", "deleted", "excluded", "outside apps folder"])("refuses an app that is %s", async (reason) => {
    const s = setup();
    if (reason === "invalid") s.contents.set("Apps/Tracker/manifest.json", "{}");
    if (reason === "deleted") s.files.delete("Apps/Tracker/manifest.json");
    if (reason === "excluded") s.exclusions.push("Apps/Tracker/");
    if (reason === "outside apps folder") s.plugin.settings.appsFolder = "Other";
    await s.controller.makeLinkable(s.view);
    expect(s.create).not.toHaveBeenCalled();
    expect(s.getLeaf).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalled();
  });

  it.each([
    ['../Launch: [Tracker] / "test"?*<>|^\\', "Launch Tracker test"],
    ["...", "HTML app"],
    ["CON", "_CON"],
    ["CON.txt", "_CON.txt"],
    ["%2fOther", "2fOther"],
    ["Launch\nTracker\u0000", "Launch Tracker"],
  ])("sanitizes manifest name %j", async (name, expected) => {
    const s = setup(name);
    await s.controller.makeLinkable(s.view);
    expect(s.create.mock.calls[0]?.[0]).toBe(`Apps/${expected}.md`);
  });

  it("creates next to a top-level app folder and escapes YAML-sensitive paths", async () => {
    const s = setup("Tracker", "# Tracker/manifest.json");
    s.plugin.settings.appsFolder = "";
    await s.controller.makeLinkable(s.view);
    expect(s.create).toHaveBeenCalledWith("Tracker.md", '---\nhtml-playground-app: "# Tracker"\n---\n');
  });

  it("uses the manifest path when the app itself is at the vault root", async () => {
    const s = setup("Tracker", "manifest.json");
    s.plugin.settings.appsFolder = "";
    await s.controller.makeLinkable(s.view);
    expect(s.create).toHaveBeenCalledWith("Tracker.md", '---\nhtml-playground-app: "manifest.json"\n---\n');
  });

  it("serializes repeated invocations, then reuses the note on a later run", async () => {
    const s = setup();
    const first = s.controller.makeLinkable(s.view);
    expect(s.command.checkCallback?.(true)).toBe(false);
    await Promise.all([first, s.controller.makeLinkable(s.view)]);
    await s.controller.makeLinkable(s.view);
    expect(s.create).toHaveBeenCalledOnce();
    expect(s.openFile).toHaveBeenCalledTimes(2);
    expect(s.command.checkCallback?.(true)).toBe(true);
  });

  it("reports write errors and allows retry", async () => {
    const s = setup();
    s.create.mockRejectedValueOnce(new Error("Read-only vault."));
    await s.controller.makeLinkable(s.view);
    expect(Notice).toHaveBeenCalledWith("HTML Playground: Read-only vault.");
    expect(s.openFile).not.toHaveBeenCalled();
    await s.controller.makeLinkable(s.view);
    expect(s.openFile).toHaveBeenCalledOnce();
  });

  it("executes from the palette and still creates a normal note when automatic opening is off", async () => {
    const s = setup();
    s.plugin.settings.openNotesAsApps = false;
    expect(s.command.checkCallback?.(false)).toBe(true);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(s.create).toHaveBeenCalledOnce();
    expect(s.openFile).toHaveBeenCalledOnce();
  });
});
