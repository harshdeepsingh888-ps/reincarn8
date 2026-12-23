import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * Writes `file` whole or not at all: `produce` writes its text, piece by
 * piece, to `.<name>.<pid>.tmp` in the same folder, flushes it to disk
 * (fsync, so a crash after the rename cannot leave an empty or partial
 * `file`), and renames it over `file` (a rename replaces the target in one
 * step, on Windows too).
 * If anything fails part-way (a full disk, a throw from `produce`), the
 * temporary file is removed and `file`, if it was there, is left as it was.
 * The error is rethrown. The same rule as the CLI's and the Python SDK's.
 *
 * No signal handlers: a library leaves SIGINT and SIGTERM to its program (the
 * CLI handles them while pull writes). A process stopped part-way, or killed
 * with SIGKILL, can leave the temporary file, never a partial `file`.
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
    fsyncSync(fd);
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
