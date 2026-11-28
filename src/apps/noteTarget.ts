/** Note properties select an existing app; they never grant permissions. */
import { parseManifest } from "./manifest";
import { resolvePath } from "../paths/resolver";

export const APP_PROPERTY = "html-playground-app";
export type NoteTarget = { ok: true; manifestPath: string } | { ok: false; error: string };

export async function resolveNoteTarget(
  value: unknown,
  manifests: readonly string[],
  exclusions: readonly string[],
  read: (path: string) => Promise<string | null>,
): Promise<NoteTarget> {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, error: `${APP_PROPERTY} must name an app folder or manifest.json path.` };
  }
  const target = resolvePath(value, { allowRelativeFallback: false, exclusions });
  if (!target.ok) return { ok: false, error: "App not found." };
  const manifestPath = target.path.endsWith(".json") ? target.path : `${target.path}/manifest.json`;
  if (!manifests.includes(manifestPath)) return { ok: false, error: "App not found." };
  const text = await read(manifestPath);
  if (text === null) return { ok: false, error: "App not found." };
  const parsed = parseManifest(text);
  return parsed.ok ? { ok: true, manifestPath } : parsed;
}
