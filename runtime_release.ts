import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const defaultDeployRoot = process.env.DISCORD_BOT_DEPLOY_ROOT || "/Volumes/Shuttle/projects/durable/discord-bot-dist";
export const releaseIdPattern = /^[0-9a-f]{7,40}(?:-[A-Za-z0-9._-]+)?$/;
export const sourceRefPattern = /^[A-Za-z0-9][A-Za-z0-9._/~^+-]{0,254}$/;

export type ReleaseMetadata = {
  releaseId: string;
  sha: string;
  shortSha: string;
  builtAt: string;
  sourceRef: string;
  lockfileSha256: string;
};

const noRelease = {
  releaseId: null, sha: null, shortSha: null, builtAt: null, sourceRef: null, lockfileSha256: null,
} as const;

export type RuntimeReleaseInfo = ({ mode: "dist" } & ReleaseMetadata) |
  ({ mode: "checkout" | "invalid" } & typeof noRelease);

export function parseReleaseMetadata(value: unknown, directoryName: string): ReleaseMetadata | null {
  if (!value || typeof value !== "object") return null;
  const { version, releaseId, sha, shortSha, builtAt, sourceRef, lockfileSha256 } = value as Record<string, unknown>;
  if (version !== 1 || typeof releaseId !== "string" || !releaseIdPattern.test(releaseId) || releaseId !== directoryName ||
    typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha) ||
    typeof shortSha !== "string" || !/^[0-9a-f]{7,40}$/.test(shortSha) || !sha.startsWith(shortSha) ||
    !sha.startsWith(releaseId.split("-", 1)[0]) ||
    typeof builtAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(builtAt) ||
    !Number.isFinite(Date.parse(builtAt)) ||
    typeof sourceRef !== "string" || !sourceRefPattern.test(sourceRef) || sourceRef.includes("..") || sourceRef.includes("//") ||
    typeof lockfileSha256 !== "string" || !/^[0-9a-f]{64}$/.test(lockfileSha256)) return null;
  return { releaseId, sha, shortSha, builtAt, sourceRef, lockfileSha256 };
}

export function readRuntimeRelease(moduleUrl: string | URL = import.meta.url): RuntimeReleaseInfo {
  const invalid = { mode: "invalid", ...noRelease } as const;
  try {
    const directory = realpathSync(dirname(fileURLToPath(new URL("./release.json", moduleUrl))));
    const manifest = join(directory, "release.json");
    const entry = lstatSync(manifest, { throwIfNoEntry: false });
    if (!entry) return { mode: "checkout", ...noRelease };
    if (!entry.isFile()) return invalid;
    const release = parseReleaseMetadata(JSON.parse(readFileSync(manifest, "utf8")), basename(directory));
    return release ? { mode: "dist", ...release } : invalid;
  } catch {
    return invalid;
  }
}
