import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isRepositoryName, type NativeConfig } from "./native_config.ts";
import { resolveWorkspaceReadPath } from "./durable_worktree.ts";
import type { RepoInstructionContext } from "./durable_v2_types.ts";
import { defaultRegistryPath, parseRegistryText } from "./repo_registry.ts";
import { redactOutbound } from "./text_redact.ts";
import { runtimeLog } from "./runtime_log.ts";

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
  const registry = readRegistry(input.registryPath ?? defaultRegistryPath, input.onWarning ?? (message =>
    runtimeLog(message, undefined, { component: "repo_context", level: "warn", errorKey: "registry_entry", repo: input.repository })));
  let repoRoot: string;
  try {
    repoRoot = realpathSync.native(workflow.repoRoot);
  } catch {
    throw new Error("registry_path_mismatch");
  }
  const botEnabled = registry.get(repoRoot);
  if (botEnabled === undefined) throw new Error("registry_path_mismatch");
  if (!botEnabled) throw new Error("repository_disabled");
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

function readRegistry(path: string, onWarning?: (message: string) => void): Map<string, boolean> {
  let parsed: ReturnType<typeof parseRegistryText>;
  try {
    parsed = parseRegistryText(readRegularFile(path));
  } catch {
    throw new Error("registry_invalid");
  }
  const paths = new Map<string, boolean>();
  let index = 0;
  for (const entry of Object.values(parsed.repos)) {
    index += 1;
    let canonical: string;
    let isDir = false;
    try {
      canonical = realpathSync.native(entry.path);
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
    paths.set(canonical, entry.bot !== false);
  }
  return paths;
}

export type RepoRefReadMode = "file" | "grep" | "log";

export interface ReadRepoAtRefInput {
  repoRoot: string;
  baseBranch: string | null;
  trustedRoots: readonly string[];
  mode: RepoRefReadMode;
  target: string;
  limit?: number;
  maxBytes?: number;
  knownSecrets?: readonly string[];
}

export type ReadRepoAtRefResult =
  | { ok: true; ref: string; commit: string; mode: RepoRefReadMode; output: string; truncated: boolean }
  | { ok: false; error: string };

const STRIPPED_GIT_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
] as const;

const GIT_READ_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const COMMIT_HEX_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const INVALID_REF_RE = /[\x00-\x1f\x7f\s]|^-|\.\.|@\{/;

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_GIT_ENV_VARS) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function runGitBuffer(
  canonicalRepoRoot: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", canonicalRepoRoot, ...args],
      {
        env: sanitizedGitEnv(),
        encoding: "buffer",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: GIT_READ_TIMEOUT_MS,
      },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
        const errBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? "");
        if (!error) {
          resolve({ exitCode: 0, stdout: outBuf, stderr: errBuf });
          return;
        }
        const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        resolve({
          exitCode: typeof code === "number" ? code : 1,
          stdout: outBuf,
          stderr: errBuf,
        });
      },
    );
  });
}

function resolveTrustedRepoRoot(repoRoot: string, trustedRoots: readonly string[]): string | null {
  if (!repoRoot || repoRoot.includes("\0")) return null;
  const lst = lstatSync(repoRoot, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return null;

  let canonicalRepoRoot: string;
  try {
    canonicalRepoRoot = realpathSync.native(repoRoot);
    if (!statSync(canonicalRepoRoot).isDirectory()) return null;
  } catch {
    return null;
  }

  for (const root of trustedRoots) {
    if (!root || root.includes("\0")) continue;
    try {
      const canonicalRoot = realpathSync.native(root);
      if (!statSync(canonicalRoot).isDirectory()) continue;
      const child = relative(canonicalRoot, canonicalRepoRoot);
      if (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child)) {
        return canonicalRepoRoot;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function sanitizeRepoPath(rawPath: string, allowTrailingSlash = false): string | null {
  const trimmed = rawPath.trim();
  const clean = allowTrailingSlash ? trimmed.replace(/\/+$/, "") : trimmed;
  if (!clean) return null;
  if (
    clean.startsWith("/") ||
    clean.startsWith("-") ||
    clean.includes("\\") ||
    clean.includes(":") ||
    /[\x00-\x1f\x7f]/.test(clean)
  ) {
    return null;
  }
  const segments = clean.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return clean;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function truncateUtf8Buffer(buf: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end < maxBytes && (buf[end] & 0xc0) === 0xc0) {
    const lead = buf[end];
    const seqLen = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (end + seqLen <= maxBytes) {
      end = maxBytes;
    }
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export async function readRepoAtRef(input: ReadRepoAtRefInput): Promise<ReadRepoAtRefResult> {
  const canonicalRepoRoot = resolveTrustedRepoRoot(input.repoRoot, input.trustedRoots);
  if (!canonicalRepoRoot) {
    return { ok: false, error: "repo_root_untrusted" };
  }

  const ref = input.baseBranch?.trim() || "HEAD";
  if (INVALID_REF_RE.test(ref)) {
    return { ok: false, error: "invalid_ref" };
  }

  const revResult = await runGitBuffer(canonicalRepoRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  const commit = revResult.stdout.toString("utf8").trim();
  if (revResult.exitCode !== 0 || !COMMIT_HEX_RE.test(commit)) {
    return { ok: false, error: "ref_not_found" };
  }

  const maxBytes = clampInt(input.maxBytes, 12_000, 256, 64_000);
  const secrets = input.knownSecrets ?? [];

  if (input.mode === "file") {
    const cleanPath = sanitizeRepoPath(input.target);
    if (!cleanPath) {
      return { ok: false, error: "invalid_path" };
    }
    const showResult = await runGitBuffer(canonicalRepoRoot, [
      "show",
      "--end-of-options",
      `${commit}:${cleanPath}`,
    ]);
    if (showResult.exitCode !== 0) {
      return { ok: false, error: "file_not_found" };
    }
    if (showResult.stdout.includes(0x00)) {
      return { ok: false, error: "binary_file_unsupported" };
    }
    const rawText = showResult.stdout.toString("utf8");
    const redacted = redactOutbound(rawText, secrets);
    const { text, truncated } = truncateUtf8Buffer(Buffer.from(redacted, "utf8"), maxBytes);
    return {
      ok: true,
      ref,
      commit,
      mode: "file",
      output: text,
      truncated,
    };
  }

  if (input.mode === "grep") {
    if (
      typeof input.target !== "string" ||
      input.target.length === 0 ||
      input.target.length > 500 ||
      /[\0\r\n]/.test(input.target)
    ) {
      return { ok: false, error: "invalid_query" };
    }
    const limit = clampInt(input.limit, 30, 1, 200);
    const grepResult = await runGitBuffer(canonicalRepoRoot, [
      "grep",
      "-n",
      "-I",
      "-F",
      "--max-count",
      String(limit),
      "-e",
      input.target,
      commit,
      "--",
    ]);
    if (grepResult.exitCode === 1 && grepResult.stderr.length === 0) {
      return { ok: true, ref, commit, mode: "grep", output: "", truncated: false };
    }
    if (grepResult.exitCode !== 0) {
      return { ok: false, error: "git_read_failed" };
    }
    const rawText = grepResult.stdout.toString("utf8");
    const lines = rawText.split(/\r?\n/);
    if (lines.length > 0 && lines.at(-1) === "") {
      lines.pop();
    }
    let truncated = false;
    let cappedText: string;
    if (lines.length > limit) {
      cappedText = `${lines.slice(0, limit).join("\n")}\n`;
      truncated = true;
    } else {
      cappedText = rawText;
    }
    const redacted = redactOutbound(cappedText, secrets);
    const byteCapped = truncateUtf8Buffer(Buffer.from(redacted, "utf8"), maxBytes);
    return {
      ok: true,
      ref,
      commit,
      mode: "grep",
      output: byteCapped.text,
      truncated: truncated || byteCapped.truncated,
    };
  }

  if (input.mode === "log") {
    const limit = clampInt(input.limit, 15, 1, 100);
    const args = [
      "log",
      "-n",
      String(limit),
      "--no-color",
      "--date=short",
      "--pretty=format:%h %ad %an %s",
      commit,
    ];
    if (input.target.trim().length > 0) {
      const cleanPath = sanitizeRepoPath(input.target, true);
      if (!cleanPath) {
        return { ok: false, error: "invalid_path" };
      }
      args.push("--", cleanPath);
    }
    const logResult = await runGitBuffer(canonicalRepoRoot, args);
    if (logResult.exitCode !== 0) {
      return { ok: false, error: "git_read_failed" };
    }
    const rawText = logResult.stdout.toString("utf8");
    const redacted = redactOutbound(rawText, secrets);
    const { text, truncated } = truncateUtf8Buffer(Buffer.from(redacted, "utf8"), maxBytes);
    return {
      ok: true,
      ref,
      commit,
      mode: "log",
      output: text,
      truncated,
    };
  }

  return { ok: false, error: "invalid_mode" };
}
