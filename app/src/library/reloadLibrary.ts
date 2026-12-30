// /reload-musics reconciles the configured directory in place. Do not stop
// playback or clear the previous index while checking filesystem access.
import { importLibrary } from "./libraryScan";
import { getSecret, SECRET_KEYS } from "../settings/secrets";

export type ReloadProgress =
  | { kind: "starting" }
  | { kind: "empty" }
  | { kind: "scanning" }
  | { kind: "done"; imported: number; pruned: number }
  | { kind: "no-root" }
  | { kind: "failed"; message: string };

export async function reloadLibrary(
  onProgress?: (p: ReloadProgress) => void,
): Promise<ReloadProgress> {
  const emit = (p: ReloadProgress) => {
    onProgress?.(p);
    return p;
  };

  emit({ kind: "starting" });

  try {
    const root = await getSecret(SECRET_KEYS.libraryRootPath);
    if (!root) return emit({ kind: "no-root" });
    emit({ kind: "scanning" });
    const { imported, pruned, empty } = await importLibrary(root);
    if (empty) return emit({ kind: "empty" });
    return emit({ kind: "done", imported, pruned });
  } catch (err) {
    return emit({
      kind: "failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
