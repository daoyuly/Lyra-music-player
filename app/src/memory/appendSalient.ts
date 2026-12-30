import type { SalientMoment } from "./types";
import { readMemoryFile, writeMemoryFile } from "./fileIO";
import { parseMemoryMd } from "./parser";
import { serializeMemoryMd } from "./writer";

/**
 * Read memory.md → parse → append moment to salientMoments → serialize → write back.
 * The native reader returns "" for a missing file. Propagate other errors to avoid overwriting valid memory.
 */
export async function appendSalientMomentToMemoryMd(moment: SalientMoment): Promise<void> {
  const content = await readMemoryFile();
  const parsed = parseMemoryMd(content);
  parsed.salientMoments.push(moment);
  const updated = serializeMemoryMd(parsed);
  await writeMemoryFile(updated);
}
