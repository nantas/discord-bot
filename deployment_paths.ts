import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function canonicalDeploymentPath(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync.native(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(absolute, { throwIfNoEntry: false })) throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(canonicalDeploymentPath(parent), basename(absolute));
  }
}

export function deploymentPathsOverlap(left: string, right: string) {
  const contains = (parent: string, child: string) => {
    const path = relative(parent, child);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  return contains(left, right) || contains(right, left);
}
