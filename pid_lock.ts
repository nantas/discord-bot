import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

function owner(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const { dev, ino, size, mode } = fstatSync(fd);
    const text = (mode & constants.S_IFMT) === constants.S_IFREG && size <= 1024 ? readFileSync(fd, "utf8") : "";
    let pid = 0;
    if (/^[1-9]\d*\s*$/.test(text)) pid = Number(text.trim());
    else if (text.startsWith("{")) {
      try { pid = JSON.parse(text).pid; } catch { /* Fail closed on incomplete records. */ }
    }
    return { dev, ino, pid: Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : 0 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

type Owner = NonNullable<ReturnType<typeof owner>>;
function sameFile(left: Owner | undefined, right: Owner) {
  return left?.dev === right.dev && left.ino === right.ino && left.pid === right.pid;
}

function live(pid: number) {
  if (pid === 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

export function isPidLockHeld(path: string) {
  const current = owner(path);
  return current !== undefined && live(current.pid);
}

export function acquirePidLock(path: string, pid = process.pid, options?: { metadata: object; onHeld: (pid: number) => void }): (() => void) | undefined {
  const attempt = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const record = options ? JSON.stringify({ ...options.metadata, pid }) : `${pid}\n`;
  writeFileSync(attempt, record, { flag: "wx", mode: 0o600 });
  try {
    const ours = owner(attempt)!;
    for (;;) {
      try {
        // Publish a complete record before any contender can inspect it.
        linkSync(attempt, path);
        return () => { if (sameFile(owner(path), ours)) unlinkSync(path); };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stale = owner(path);
      if (!stale) continue;
      if (live(stale.pid)) {
        options?.onHeld(stale.pid);
        return;
      }
      // Serialize reaping for the stale owner and recheck the inode under that lock.
      const releaseRecovery = acquirePidLock(`${path}.stale-${stale.pid}`, pid);
      if (!releaseRecovery) return;
      try { if (sameFile(owner(path), stale)) unlinkSync(path); }
      finally { releaseRecovery(); }
    }
  } finally { unlinkSync(attempt); }
}
