import { open, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

/** pull was stopped by Ctrl-C (SIGINT) or SIGTERM while writing: nothing was changed. */
export class WriteInterrupted extends Error {
  constructor(readonly signal: "SIGINT" | "SIGTERM") {
    super(`stopped by ${signal}`);
  }
}

/**
 * Writes `file` whole or not at all: `pieces` are written in turn to
 * `.<name>.<pid>.tmp` in the same folder, flushed to disk (fsync), and the
 * temporary file is renamed over `file` (a rename replaces the target in one
 * step, on Windows too). If anything fails part-way (a full disk, a throw
 * from `pieces`), the temporary file is removed and `file`, if it was there,
 * is left as it was. The error is rethrown. The same rule as the SDK's and
 * the Python CLI's.
 *
 * While it writes, SIGINT and SIGTERM (Ctrl-C, a kill) stop it the same way
 * and throw WriteInterrupted: Node's default would exit at once and leave the
 * temporary file. It waits between pieces, so a signal is handled within one
 * piece. The handlers are removed when the write ends. The SDK installs no
 * handlers: a library leaves signals to its program. SIGKILL cannot be
 * caught: it can leave the temporary file, never a partial `file`.
 */
export async function writeFileAtomic(file: string, pieces: Iterable<string>): Promise<void> {
  const temp = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.${process.pid}.tmp`);
  let stoppedBy: "SIGINT" | "SIGTERM" | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    stoppedBy = signal === "SIGTERM" ? "SIGTERM" : "SIGINT";
  };
  const stopIfSignalled = (): void => {
    if (stoppedBy !== undefined) {
      throw new WriteInterrupted(stoppedBy);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temp, "w");
    for (const piece of pieces) {
      stopIfSignalled();
      await writeAll(handle, Buffer.from(piece, "utf8"));
    }
    stopIfSignalled();
    await handle.sync();
    await handle.close();
    handle = undefined;
    stopIfSignalled();
    await rename(temp, file);
  } catch (error) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await rm(temp, { force: true });
    throw error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/** Writes all of `bytes`: a write may take fewer than it was given. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    offset += bytesWritten;
  }
}
