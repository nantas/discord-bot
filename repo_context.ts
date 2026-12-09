import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { isRepositoryName, type NativeConfig } from "./native_config.ts";
import { resolveWorkspaceReadPath } from "./durable_worktree.ts";
import type { RepoInstructionContext } from "./durable_v2_types.ts";

const defaultRegistryPath = join(homedir(), ".config", "orbitos", "repo_registry.json");

export interface RepoContextSource {
  workflows: ReadonlyMap<string, Pick<NonNullable<ReturnType<NativeConfig["workflows"]["get"]>>, "repoRoot">>;
}

export interface RepoPromptFile {
  relativePath: string;
  text: string;
}

export interface RepoInstructionRead {
  context: RepoInstructionContext;
  agentsText: string;
  prompts: readonly RepoPromptFile[];
}

export function readRepoInstructionContext(input: {
  repository: string;
  allowedRepos: readonly string[];
  config: RepoContextSource;
  registryPath?: string;
  mode?: "read" | "write";
  onWarning?: (message: string) => void;
}): RepoInstructionRead {
  if (input.mode !== undefined && input.mode !== "read" && input.mode !== "write") throw new Error("repo_context_mode");
  if (!isRepositoryName(input.repository)) throw new Error("repository_not_admitted");
  const workflow = input.config.workflows.get(input.repository);
  if (!workflow) throw new Error("repository_not_admitted");
  if (!input.allowedRepos.includes(input.repository)) throw new Error("repository_not_allowed");
  const registry = readRegistry(input.registryPath ?? defaultRegistryPath, input.onWarning ?? ((message) => console.warn(message)));
  let repoRoot: string;
  try {
    repoRoot = realpathSync.native(workflow.repoRoot);
  } catch {
    throw new Error("registry_path_mismatch");
  }
  if (!registry.has(repoRoot)) throw new Error("registry_path_mismatch");
  const agentsText = readWorkspaceFileFromRoot(repoRoot, "AGENTS.md");
  const prompts = listPromptFiles(repoRoot);
  return {
    context: { repository: input.repository, localPath: repoRoot, agentsPath: "AGENTS.md", promptPaths: prompts.map((file) => file.relativePath) },
    agentsText,
    prompts,
  };
}

export function readRepoWorkspaceFile(workspaceRoot: string, inputPath: string): string {
  let root: string;
  try {
    root = realpathSync.native(workspaceRoot);
  } catch {
    throw new Error("repo_read_failed");
  }
  return readWorkspaceFileFromRoot(root, inputPath);
}

function readWorkspaceFileFromRoot(root: string, inputPath: string): string {
  if (inputPath.split("/").includes("..")) throw new Error("workspace_escape");
  let target: string;
  try {
    target = resolveWorkspaceReadPath(root, inputPath);
  } catch (error) {
    if (error instanceof Error && error.message === "workspace_escape") throw error;
    throw new Error("repo_read_failed");
  }
  return readWorkspaceTarget(root, target);
}

function listPromptFiles(repoRoot: string): RepoPromptFile[] {
  let directory: string;
  try {
    directory = resolveWorkspaceReadPath(repoRoot, "prompts");
  } catch (error) {
    if (error instanceof Error && error.message === "workspace_escape") throw error;
    return [];
  }
  let names: string[];
  try {
    if (!statSync(directory).isDirectory()) return [];
    names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith(".md") && (entry.isFile() || entry.isSymbolicLink()))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error instanceof Error && error.message === "workspace_escape") throw error;
    return [];
  }
  const files: RepoPromptFile[] = [];
  for (const name of names) {
    const relativePath = `prompts/${name}`;
    let target: string;
    try {
      target = resolveWorkspaceReadPath(repoRoot, relativePath);
      if (!statSync(target).isFile()) continue;
      files.push({ relativePath, text: readWorkspaceTarget(repoRoot, target) });
    } catch (error) {
      if (error instanceof Error && error.message === "workspace_escape") throw error;
      throw new Error("repo_read_failed");
    }
  }
  return files;
}

function readWorkspaceTarget(root: string, target: string) {
  const child = relative(root, target);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error("workspace_escape");
  const directories = [root];
  for (const part of child.split(sep).slice(0, -1)) directories.push(join(directories.at(-1)!, part));
  const statAt = (path: string, directory: boolean) => {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error("workspace_escape");
    return stat;
  };
  const sameFile = (left: { dev: bigint; ino: bigint }, right: { dev: bigint; ino: bigint }) => left.dev === right.dev && left.ino === right.ino;
  let fd: number | undefined;
  try {
    const parents = directories.map((path) => statAt(path, true));
    const before = statAt(target, false);
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(before, opened) || !sameFile(opened, statAt(target, false)) ||
      directories.some((path, index) => !sameFile(parents[index], statAt(path, true)))) throw new Error("workspace_escape");
    return readFileSync(fd, "utf8");
  } catch {
    throw new Error("workspace_escape");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readRegularFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not_regular_file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readRegistry(path: string, onWarning?: (message: string) => void) {
  try {
    return parseRegistry(readRegularFile(path), onWarning);
  } catch {
    throw new Error("registry_invalid");
  }
}

function parseRegistry(text: string, onWarning?: (message: string) => void) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("registry_invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("registry_invalid");
  const top = Object.keys(parsed);
  if (top.length !== 1 || top[0] !== "repos") throw new Error("registry_invalid");
  const repos = (parsed as { repos: unknown }).repos;
  if (!repos || typeof repos !== "object" || Array.isArray(repos)) throw new Error("registry_invalid");
  const paths = new Set<string>();
  let index = 0;
  for (const [id, value] of Object.entries(repos)) {
    index += 1;
    if (!isRegistryId(id) || !value || typeof value !== "object" || Array.isArray(value)) throw new Error("registry_invalid");
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== "path") throw new Error("registry_invalid");
    const repoPath = (value as { path: unknown }).path;
    if (typeof repoPath !== "string" || !isRegistryPath(repoPath)) throw new Error("registry_invalid");
    let canonical: string;
    let isDir = false;
    try {
      canonical = realpathSync.native(repoPath);
      isDir = statSync(canonical).isDirectory();
    } catch {
      onWarning?.(`Skipping repo_registry entry #${index}: missing_or_unreadable`);
      continue;
    }
    if (!isDir) {
      onWarning?.(`Skipping repo_registry entry #${index}: not_a_directory`);
      continue;
    }
    if (paths.has(canonical)) throw new Error("registry_invalid");
    paths.add(canonical);
  }
  return paths;
}

function isRegistryId(id: string) {
  return !!id && !/[/\\\p{Cc}]/u.test(id);
}

function isRegistryPath(path: string) {
  return isAbsolute(path) && !path.includes("\0") && !path.includes("\\") && !path.includes("..");
}
