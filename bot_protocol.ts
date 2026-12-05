import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactBucketText, truncateUtf8, type BucketSecrets } from "./bucket_entries.ts";
import type { Workflow } from "./event_router.ts";
import { isBotProtocolPath, isGitBranchName } from "./native_config.ts";

const exec = promisify(execFile);
const maxBytes = 6 * 1024;

export function createBotProtocolLoader(workflows: ReadonlyMap<string, Workflow>, secrets: BucketSecrets) {
  const cache = new Map<string, { content: string; protocolRevision: string; path: string }>();
  async function load(repository: string) {
    const workflow = workflows.get(repository);
    const path = workflow?.botProtocolPath;
    const branch = workflow?.baseBranch;
    if (!workflow || !path || !isBotProtocolPath(path) || !isGitBranchName(branch)) return;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = async (...args: string[]) => (await exec("git", ["--no-replace-objects", ...args], {
      cwd: workflow.repoRoot, env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }, timeout: 5_000, maxBuffer: maxBytes,
    })).stdout;
    const ref = `refs/remotes/origin/${branch}`;
    try {
      const resolved = await git("for-each-ref", "--count=1", "--format=%(refname)%00%(objectname)%00%(symref)%00%(objecttype)", ref);
      const [name, protocolRevision, symbolic, type] = resolved.trimEnd().split("\0");
      if (name !== ref || symbolic !== "" || type !== "commit" || !/^[0-9a-f]{40}$/.test(protocolRevision)) return;
      const prior = cache.get(repository);
      if (prior?.protocolRevision === protocolRevision && prior.path === path) return prior;
      const entry = await git("--literal-pathspecs", "ls-tree", "-z", protocolRevision, "--", path);
      const blob = /^(?:100644|100755) blob ([0-9a-f]{40})\t/.exec(entry);
      if (!blob || entry.slice(blob[0].length) !== `${path}\0`) return;
      if (Number(await git("cat-file", "-s", blob[1])) > maxBytes) return;
      const content = await git("show", "--no-ext-diff", "--no-textconv", `${protocolRevision}:${path}`);
      if (content.includes("\0") || !content.trim()) return;
      const protocol = { content, protocolRevision, path };
      cache.set(repository, protocol);
      return protocol;
    } catch { return; }
  }
  async function resolve(repository: string) {
    const protocol = await load(repository);
    if (protocol) return { ...protocol, content: truncateUtf8(redactBucketText(protocol.content, secrets()), maxBytes) };
  }
  return {
    resolve,
    async project(repositories: readonly string[]) {
      const protocols = await Promise.all(repositories.map(async repository => ({ repository, ...await resolve(repository) })));
      return JSON.stringify(protocols.filter(protocol => protocol.protocolRevision)).replaceAll("<", "\\u003c");
    },
  };
}
