import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

function owner(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const { dev, ino, size, mode } = fstatSync(fd);
    const text = (mode & constants.S_IFMT) === constants.S_IFREG && size <= 32 ? readFileSync(fd, "utf8") : "";
    const pid = Number(text.trim());
    return { dev, ino, pid: /^[1-9]\d*\s*$/.test(text) && Number.isSafeInteger(pid) && pid <= 0x7fffffff ? pid : 0 };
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

export function acquirePidLock(path: string, pid = process.pid): (() => void) | undefined {
  const attempt = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(attempt, `${pid}\n`, { flag: "wx", mode: 0o600 });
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
      if (live(stale.pid)) return;
      // Serialize reaping for the stale owner and recheck the inode under that lock.
      const releaseRecovery = acquirePidLock(`${path}.stale-${stale.pid}`, pid);
      if (!releaseRecovery) return;
      try { if (sameFile(owner(path), stale)) unlinkSync(path); }
      finally { releaseRecovery(); }
    }
  } finally { unlinkSync(attempt); }
}
