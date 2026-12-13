import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { isRepositoryName, isWorkflowConfigV2, parseWorkflowConfigV2 } from "./native_config.ts";

/**
 * `repo_registry.json` is the operator-maintained repository source of truth. Each entry maps an
 * operator-chosen id to an absolute local path plus one optional `bot` switch. The switch is
 * discovery-and-dispatch permission only: it is not a capability record and never holds secrets.
 */
export type RegistryRepoEntry = { path: string; bot?: boolean };
export type RegistryFile = { repos: Record<string, RegistryRepoEntry> };

export interface DiscoveredRegistryRepo {
  id: string;
  /** The absolute path exactly as registered. */
  path: string;
  /** The canonical directory the entry resolves to. */
  canonicalPath: string;
  /** False only for an explicit `"bot": false`. Omitted means enabled. */
  botEnabled: boolean;
  /** Canonical `owner/repo` read from the local Git remote, or null when it cannot be derived. */
  repository: string | null;
  hasAgentsMd: boolean;
}

export interface SkippedRegistryEntry {
  id: string;
  path: string;
  reason: "missing_or_not_directory";
  /** False only for an explicit `"bot": false`. Omitted means enabled. */
  botEnabled: boolean;
}

export interface DiscoverRegistryOptions {
  registryPath?: string;
  includeDisabled?: boolean;
  onWarning?: (message: string) => void;
}

export const defaultRegistryPath = join(homedir(), ".config", "orbitos", "repo_registry.json");

const registryFileMode = 0o600;
const workflowsDirectoryMode = 0o700;
const gitTimeoutMs = 5_000;

export function isRegistryId(id: string) {
  // Prototype-related names would be swallowed or reinterpreted by ordinary object assignment in
  // this module or any downstream JSON consumer, so they are rejected instead of silently lost.
  return !!id && !/[/\\\p{Cc}]/u.test(id) && id !== "__proto__" && id !== "constructor" && id !== "prototype";
}

export function isRegistryPath(path: string) {
  return isAbsolute(path) && !path.includes("\0") && !path.includes("\\") && !path.split(sep).includes("..");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function registryError(detail?: string): never {
  throw new Error(detail === undefined ? "registry_invalid" : `registry_invalid: ${detail}`);
}

/** Structural validation shared by discovery and every operator-maintenance writer. */
export function parseRegistryText(text: string): RegistryFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    registryError();
  }
  if (!isPlainObject(parsed)) registryError();
  if (Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "repos")) registryError("expected only a top-level repos object");
  const repos = parsed.repos;
  if (!isPlainObject(repos)) registryError("repos must be an object");
  // A null prototype keeps every accepted id a real own property, so no id can be lost on write.
  const entries: Record<string, RegistryRepoEntry> = Object.create(null);
  for (const [id, value] of Object.entries(repos)) {
    if (!isRegistryId(id)) registryError(`invalid repository id ${JSON.stringify(id)}`);
    if (!isPlainObject(value)) registryError(`repos.${id} must be an object`);
    if (Object.keys(value).some((key) => key !== "path" && key !== "bot")) registryError(`repos.${id} has an unknown field`);
    const repoPath = value.path;
    if (typeof repoPath !== "string" || !isRegistryPath(repoPath)) registryError(`repos.${id}.path`);
    if (Object.hasOwn(value, "bot") && typeof value.bot !== "boolean") registryError(`repos.${id}.bot`);
    entries[id] = Object.hasOwn(value, "bot") ? { path: repoPath, bot: value.bot as boolean } : { path: repoPath };
  }
  return { repos: entries };
}

// Reads the registry without following a link, so a swapped registry cannot redirect discovery or
// an atomic rewrite to another file. A missing file is reported as undefined.
function readRegistryText(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const link = lstatSync(path, { throwIfNoEntry: false });
    if (!link) return undefined;
    if (link.isSymbolicLink() || !link.isFile()) throw new Error("registry_unsafe");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error("registry_unsafe");
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof Error && (error.message === "registry_unsafe" || error.message.startsWith("registry_invalid"))) throw error;
    throw new Error("registry_unreadable");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function loadRegistry(path: string): RegistryFile {
  const text = readRegistryText(path);
  return text === undefined ? { repos: Object.create(null) } : parseRegistryText(text);
}

function canonicalDirectory(path: string): string | undefined {
  try {
    const canonical = realpathSync.native(path);
    return statSync(canonical).isDirectory() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function isRegularFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Normalizes a local Git remote to a lowercase `owner/repo`, or null for anything else. */
const githubHosts = new Set(["github.com", "www.github.com"]);
// The URL parser drops a scheme's default port, so an explicit default port arrives as "".
const acceptedPorts: Record<string, readonly string[]> = {
  "https:": ["", "443"],
  "http:": ["", "80"],
  "ssh:": ["", "22"],
  "git:": ["", "9418"],
};

function urlRepositorySegments(value: string): [string, string] | undefined {
  // Reject raw markers before the URL parser normalizes them: an empty query or fragment folds to
  // "", and "/%2e/" resolves to a parent segment, so both would otherwise look canonical.
  if (value.includes("?") || value.includes("#") || value.includes("%") || /\/\.\.?(?:\/|$)/.test(value)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const ports = acceptedPorts[url.protocol];
  if (!ports || !githubHosts.has(url.hostname.toLowerCase()) || !ports.includes(url.port)) return undefined;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length !== 2) return undefined;
  const name = segments[1].replace(/\.git$/i, "");
  return name ? [segments[0], name] : undefined;
}

export function normalizeGitRemote(remote: string): string | null {
  const value = remote.trim();
  const scp = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(value);
  const segments: [string, string] | undefined = scp ? [scp[1], scp[2]] : urlRepositorySegments(value);
  if (!segments) return null;
  const repository = segments.join("/").toLowerCase();
  return isRepositoryName(repository) ? repository : null;
}

// `git remote get-url` resolves linked worktrees, where `.git` is a file pointing at a gitdir whose
// per-worktree config has no remotes. The top-level check keeps a registered subdirectory of some
// other repository from borrowing that repository's identity. Failures report an unknown repository.
export function readRepositoryIdentity(canonicalPath: string): string | null {
  const git = (...args: string[]) => execFileSync("git", ["-C", canonicalPath, ...args],
    { encoding: "utf8", timeout: gitTimeoutMs, stdio: ["ignore", "pipe", "ignore"] });
  try {
    if (realpathSync.native(git("rev-parse", "--show-toplevel").trim()) !== canonicalPath) return null;
    return normalizeGitRemote(git("remote", "get-url", "origin"));
  } catch {
    return null;
  }
}

export function discoverRegistryRepos(options: DiscoverRegistryOptions = {}, candidateText?: string): { repos: DiscoveredRegistryRepo[]; skipped: SkippedRegistryEntry[] } {
  const registryPath = options.registryPath ?? defaultRegistryPath;
  const includeDisabled = options.includeDisabled === true;
  const text = candidateText ?? readRegistryText(registryPath);
  if (text === undefined) {
    // Warnings leave the process, so they carry a stable reason code and never an id or a path.
    options.onWarning?.("repo_registry_unreadable");
    return { repos: [], skipped: [] };
  }
  const registry = parseRegistryText(text);
  // Resolve and deduplicate every entry first, so the outcome of a duplicate canonical directory
  // does not depend on whether disabled entries were requested.
  const resolved: { index: number; id: string; path: string; botEnabled: boolean; canonicalPath: string | undefined }[] = [];
  const canonicalPaths = new Map<string, string>();
  for (const [index, [id, entry]] of Object.entries(registry.repos).entries()) {
    const canonicalPath = canonicalDirectory(entry.path);
    if (canonicalPath !== undefined) {
      const existing = canonicalPaths.get(canonicalPath);
      if (existing !== undefined) throw new Error(`registry_duplicate_path: ${existing} and ${id} resolve to the same directory`);
      canonicalPaths.set(canonicalPath, id);
    }
    resolved.push({ index, id, path: entry.path, botEnabled: entry.bot !== false, canonicalPath });
  }
  const repos: DiscoveredRegistryRepo[] = [];
  const skipped: SkippedRegistryEntry[] = [];
  for (const entry of resolved) {
    if (!entry.botEnabled && !includeDisabled) continue;
    if (entry.canonicalPath === undefined) {
      skipped.push({ id: entry.id, path: entry.path, reason: "missing_or_not_directory", botEnabled: entry.botEnabled });
      options.onWarning?.(`repo_registry_entry_skipped:#${entry.index}:missing_or_not_directory`);
      continue;
    }
    repos.push({
      id: entry.id,
      path: entry.path,
      canonicalPath: entry.canonicalPath,
      botEnabled: entry.botEnabled,
      repository: readRepositoryIdentity(entry.canonicalPath),
      hasAgentsMd: isRegularFile(join(entry.canonicalPath, "AGENTS.md")),
    });
  }
  return { repos, skipped };
}

function serializeRegistry(registry: RegistryFile) {
  return `${JSON.stringify(registry, null, 2)}\n`;
}

// Best effort: persists the rename itself on filesystems that expose directory handles.
function fsyncDirectory(directory: string) {
  let fd: number | undefined;
  try {
    fd = openSync(directory, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Directory handles are optional; the rename is still atomic.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function assertRegistryWritable(path: string) {
  const parent = statSync(dirname(path), { throwIfNoEntry: false });
  if (!parent?.isDirectory()) throw new Error("registry_unwritable");
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error("registry_unsafe");
}

// The temp file lives in the target directory so `renameSync` is an atomic same-filesystem replace.
function writeRegistryAtomic(path: string, registry: RegistryFile) {
  writeConfigAtomic(path, serializeRegistry(registry));
}

/** Shared private-mode atomic replacement for managed JSON and byte-for-byte rollback. */
export function writeConfigAtomic(path: string, text: string) {
  assertRegistryWritable(path);
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, registryFileMode);
    writeFileSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* The temp file is removed below. */ }
    }
    try { unlinkSync(temp); } catch { /* The temp file may never have been created. */ }
    if (error instanceof Error && (error.message === "registry_unsafe" || error.message === "registry_unwritable")) throw error;
    throw new Error("registry_unwritable");
  }
}

/** Enables or disables bot discovery for an existing entry. `true` removes the redundant key. */
export function setRegistryRepoBotEnabled(registryPath: string, repoId: string, enabled: boolean) {
  const registry = loadRegistry(registryPath);
  const entry = Object.hasOwn(registry.repos, repoId) ? registry.repos[repoId] : undefined;
  if (!entry) throw new Error("registry_repo_unknown");
  registry.repos[repoId] = enabled ? { path: entry.path } : { path: entry.path, bot: false };
  writeRegistryAtomic(registryPath, registry);
  return registry.repos[repoId];
}

/** Adds or updates one entry. The target must be an absolute existing directory. */
export function upsertRegistryRepo(registryPath: string, repoId: string, repoPath: string, options: { bot?: boolean } = {}) {
  if (!isRegistryId(repoId)) throw new Error("registry_repo_id_invalid");
  if (!isRegistryPath(repoPath)) throw new Error("registry_path_invalid");
  if (options.bot !== undefined && typeof options.bot !== "boolean") throw new Error("registry_invalid: bot");
  const canonicalPath = canonicalDirectory(repoPath);
  if (canonicalPath === undefined) throw new Error("registry_path_invalid");
  const registry = loadRegistry(registryPath);
  for (const [id, entry] of Object.entries(registry.repos)) {
    if (id !== repoId && canonicalDirectory(entry.path) === canonicalPath) throw new Error("registry_duplicate_path");
  }
  registry.repos[repoId] = options.bot === false ? { path: repoPath, bot: false } : { path: repoPath };
  writeRegistryAtomic(registryPath, registry);
  return registry.repos[repoId];
}

export function removeRegistryRepo(registryPath: string, repoId: string) {
  const registry = loadRegistry(registryPath);
  if (!Object.hasOwn(registry.repos, repoId)) throw new Error("registry_repo_unknown");
  delete registry.repos[repoId];
  writeRegistryAtomic(registryPath, registry);
  return registry;
}

function assertPlainDirectory(path: string, error: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(error);
  return true;
}

// One normalized file per repository. The validated repository name contains a single slash, so the
// slug never introduces a path separator or a traversal component.
export function workflowSlug(repository: string) {
  const [owner, name, ...rest] = repository.split("/");
  if (!owner || !name || rest.length) throw new Error("workflow_invalid");
  return `${owner}__${name}`.toLowerCase();
}

/**
 * Validates a v2 workflow and writes it to `<instanceDir>/workflows/<owner>__<repo>.json`, the
 * instance-local layer that overrides the built-in layer for the same repository.
 */
export function writeInstanceWorkflowOverride(instanceDir: string, workflow: unknown) {
  const canonical = canonicalDirectory(instanceDir);
  if (canonical === undefined) throw new Error("instance_dir_invalid");
  const text = JSON.stringify(workflow, null, 2);
  if (!isWorkflowConfigV2(text)) throw new Error("workflow_invalid");
  const parsed = parseWorkflowConfigV2(text, "实例工作流");
  const target = join(canonical, "workflows", `${workflowSlug(parsed.repository)}.json`);
  if (!assertPlainDirectory(dirname(target), "workflow_path_invalid")) {
    try {
      mkdirSync(dirname(target), { mode: workflowsDirectoryMode });
    } catch {
      throw new Error("workflow_unwritable");
    }
  }
  return writeWorkflowFileAtomic(target, workflow);
}

/** Validates a v2 workflow and atomically replaces `target`, refusing to write through a link. */
export function writeWorkflowFileAtomic(target: string, workflow: unknown) {
  const text = JSON.stringify(workflow, null, 2);
  if (!isWorkflowConfigV2(text)) throw new Error("workflow_invalid");
  parseWorkflowConfigV2(text, "实例工作流");
  const directory = dirname(target);
  if (!assertPlainDirectory(directory, "workflow_path_invalid")) throw new Error("workflow_path_invalid");
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error("workflow_path_invalid");
  const temp = join(directory, `.${basename(target)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, registryFileMode);
    writeFileSync(fd, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    fsyncDirectory(directory);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* The temp file is removed below. */ }
    }
    try { unlinkSync(temp); } catch { /* The temp file may never have been created. */ }
    if (error instanceof Error && error.message.startsWith("workflow_")) throw error;
    throw new Error("workflow_unwritable");
  }
  return target;
}
