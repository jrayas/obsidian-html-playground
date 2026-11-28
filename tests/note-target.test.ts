import { describe, expect, it, vi } from "vitest";
import { resolveNoteTarget } from "../src/apps/noteTarget";

const path = "Apps/Launch Tracker/manifest.json";
const read = async () => '{"name":"Launch Tracker"}';

describe("note app targets", () => {
  it.each(["Apps/Launch Tracker", " Apps/Launch Tracker/ ", path])("opens a listed folder or manifest: %s", async (target) => {
    expect(await resolveNoteTarget(target, [path], [], read)).toEqual({ ok: true, manifestPath: path });
  });
  it.each([undefined, null, true, 42, [], {}, "", "  "])("rejects a non-path property: %j", async (target) => {
    expect((await resolveNoteTarget(target, [path], [], read)).ok).toBe(false);
  });
  it.each(["../Apps/Launch Tracker", "/Apps/Launch Tracker", "https://example.com/app", "Apps/%2e%2e/Launch Tracker", ".obsidian/app", "./Apps/Launch Tracker"])("rejects unsafe targets: %s", async (target) => {
    const reader = vi.fn(read);
    expect((await resolveNoteTarget(target, [path], [], reader)).ok).toBe(false);
    expect(reader).not.toHaveBeenCalled();
  });
  it("never reads an unlisted or excluded app", async () => {
    const reader = vi.fn(read);
    expect((await resolveNoteTarget("Other/Tracker", [path], [], reader)).ok).toBe(false);
    expect((await resolveNoteTarget(path, [path], ["Apps/Launch Tracker/"], reader)).ok).toBe(false);
    expect(reader).not.toHaveBeenCalled();
  });
  it("uses existing manifest validation and handles a deleted manifest", async () => {
    for (const text of ["{", "[]", '{"name":""}', null]) {
      expect((await resolveNoteTarget(path, [path], [], async () => text)).ok).toBe(false);
    }
  });
});
