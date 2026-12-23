import { closeSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * Writes `file` whole or not at all: `produce` writes its text, piece by
 * piece, to `.<name>.<pid>.tmp` in the same folder, which is then renamed
 * over `file` (a rename replaces the target in one step, on Windows too).
 * If anything fails part-way (a full disk, a throw from `produce`), the
 * temporary file is removed and `file`, if it was there, is left as it was.
 * The error is rethrown. The same rule as the CLI's and the Python SDK's.
 */
export function writeFileAtomic(file: string, produce: (write: (piece: string) => void) => void): void {
  const temp = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.${process.pid}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "w");
    const open = fd;
    produce((piece) => {
      writeSync(open, piece, null, "utf8");
    });
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already failing: the first error is the one to report.
      }
    }
    rmSync(temp, { force: true });
    throw error;
  }
}
