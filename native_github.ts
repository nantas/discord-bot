import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { NativeConfig } from "./native_config.ts";
import { isGitHubAuthorLogin } from "./event_router.ts";

const api = "https://api.github.com";

type App = { id: number; key: KeyObject; slug: string };
type Installation = { id: number; app: App; repository: string };
type Token = { value: string; expiresAt: number };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const userIdPattern = /^[1-9][0-9]*(?![\s\S])/;

export function createSelfAuthorMatcher(profiles: unknown, verifiedApps: ReadonlyMap<string, { slug: string }>, exclusions: readonly string[] = []) {
  const logins = new Set<string>();
  const ids = new Set<string>();
  const entries = record(profiles);
  const addLogin = (value: unknown) => {
    if (isGitHubAuthorLogin(value)) logins.add(value.toLowerCase());
  };
  const addId = (value: unknown) => { if (isId(value)) ids.add(String(value)); };
  for (const [profile, app] of verifiedApps) {
    logins.add(`${app.slug.toLowerCase()}[bot]`);
    const entry = record(entries?.[profile]);
    addLogin(entry?.authorName);
    addId(entry?.botUserId);
  }
  const human = record(entries?.human);
  if (typeof human?.login === "string") logins.add(human.login.toLowerCase());
  addLogin(human?.authorName);
  addId(human?.githubUserId);
  addId(human?.userId);
  for (const exclusion of exclusions) {
    if (userIdPattern.test(exclusion)) ids.add(exclusion);
    else addLogin(exclusion);
  }
  return (author: { login?: string; id?: number | string } | undefined): boolean =>
    !!author && ((typeof author.login === "string" && logins.has(author.login.toLowerCase())) ||
      (author.id !== undefined && ids.has(String(author.id))));
}

function readRegisteredApp(profiles: Record<string, unknown> | undefined, profile: string): App {
  try {
    const entry = record(profiles?.[profile]);
    const id = entry?.appId;
    const slug = entry?.slug;
    const path = entry?.privateKeyPath;
    if (isId(id) && typeof slug === "string" && typeof path === "string") {
      const file = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
      if (isAbsolute(file)) {
        const key = createPrivateKey(readFileSync(file));
        if (key.asymmetricKeyType === "rsa") return { id, key, slug };
      }
    }
  } catch {
    // Registry paths and key material must stay outside diagnostics.
  }
  throw new Error("无法加载已配置的 GitHub App 身份");
}

function jwt({ id, key }: App) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const data = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: String(id), iat: now - 60, exp: now + 540 })}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), key).toString("base64url")}`;
}

async function appRequest(fetcher: typeof fetch, app: App, path: string, signal: AbortSignal, body?: object) {
  const response = await fetcher(`${api}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${jwt(app)}`,
      "X-GitHub-Api-Version": "2022-11-28", ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok || response.redirected) {
    await response.body?.cancel();
    throw new Error("GitHub App 请求失败");
  }
  return record(await response.json());
}

export async function openNativeGitHub(config: NativeConfig, signal: AbortSignal, fetcher: typeof fetch = fetch,
  observeReadCredential?: (value: string) => void) {
  let profiles: Record<string, unknown> | undefined;
  try {
    const entry = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "gh-agent-identity.json"), "utf8"));
    profiles = record(record(entry)?.profiles);
  } catch {
    throw new Error("无法读取 Pi GitHub App 身份注册表");
  }
  const apps = new Map(Object.values(config.instance.githubApps).map(({ ghProfile }) => [ghProfile, readRegisteredApp(profiles, ghProfile)]));
  const execution = apps.get("local-agent");
  const review = apps.get("grok-bot");
  if (!execution || !review) throw new Error("必须登记执行和审查 GitHub App");
  const registered = [...apps.values()];
  if (new Set(registered.map(({ id }) => id)).size !== registered.length
    || new Set(registered.map(({ slug }) => slug.toLowerCase())).size !== registered.length) {
    throw new Error("GitHub App 身份必须相互独立");
  }
  await Promise.all(registered.map(async (app) => {
    try {
      const identity = await appRequest(fetcher, app, "/app", signal);
      if (identity?.id === app.id && identity.slug === app.slug) return;
    } catch {
      // Keep transport and authentication errors out of startup diagnostics.
    }
    throw new Error("GitHub App 身份验证失败");
  }));

  const installations = new Map<string, Installation>();
  for (const repo of config.workflows.keys()) {
    const [executionInstallation, reviewInstallation] = await Promise.all([execution, review].map(async (app) => {
      try {
        const installation = await appRequest(fetcher, app, `/repos/${repo}/installation`, signal);
        if (installation?.app_id === app.id && isId(installation.id) && installation.suspended_at === null) {
          return { id: installation.id, app, repository: repo };
        }
      } catch {
        // The failed response can contain credentials or API request details.
      }
      throw new Error("GitHub App 未在配置仓库中有效安装");
    }));
    if (executionInstallation.id === reviewInstallation.id) throw new Error("执行与审查的 GitHub App 安装必须相互独立");
    installations.set(repo.toLowerCase(), executionInstallation);
  }

  // Dialogue and polling use short-lived repository-scoped read credentials. The review
  // identity is validated independently and has no access to these compatibility requests.
  const tokens = new Map<string, Promise<Token>>();
  async function mint(installation: Installation): Promise<Token> {
    const token = await appRequest(fetcher, installation.app, `/app/installations/${installation.id}/access_tokens`, signal, {
      repositories: [installation.repository.split("/")[1]],
      permissions: { contents: "read", issues: "read", pull_requests: "read" },
    });
    const expiresAt = typeof token?.expires_at === "string" ? Date.parse(token.expires_at) : NaN;
    if (typeof token?.token !== "string" || !token.token || !(expiresAt > Date.now())) throw new Error("GitHub App 凭据无效");
    observeReadCredential?.(token.token);
    return { value: token.token, expiresAt };
  }

  function mintAndCache(repo: string, installation: Installation) {
    const pending = mint(installation).catch(() => {
      tokens.delete(repo);
      throw new Error("无法取得 GitHub App 只读凭据");
    });
    tokens.set(repo, pending);
    return pending;
  }

  // Fail startup before Discord can report readiness if the installation lacks read permissions.
  for (const [repo, installation] of installations) {
    await mintAndCache(repo, installation);
  }

  const fetchRepository: typeof fetch = async (input, options) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(input instanceof Request ? input.url : input);
    const repo = /^\/repos\/([a-z\d-]+\/[a-z\d_.-]+)(?:\/|$)/i.exec(url.pathname)?.[1].toLowerCase();
    const installation = repo && installations.get(repo);
    if (url.origin !== api || url.username || url.password || !repo || !installation || (options?.method ?? request?.method ?? "GET") !== "GET") {
      throw new Error("GitHub 请求超出已验证的只读仓库范围");
    }
    let pending = tokens.get(repo);
    if (pending && (await pending).expiresAt - Date.now() <= 60_000) {
      if (tokens.get(repo) === pending) tokens.delete(repo);
      pending = tokens.get(repo);
    }
    pending ??= mintAndCache(repo, installation);
    const { value } = await pending;
    const requestSignal = options?.signal ?? request?.signal;
    requestSignal?.throwIfAborted();
    const headers = new Headers(options?.headers ?? request?.headers);
    headers.set("Authorization", `Bearer ${value}`);
    const response = await fetcher(url, { ...options, headers, method: "GET", redirect: "error", signal: requestSignal });
    if (response.status === 401 && tokens.get(repo) === pending) tokens.delete(repo);
    return response;
  };
  return Object.assign(fetchRepository, {
    isReviewAuthor: (login: string) => login.toLowerCase() === `${review.slug.toLowerCase()}[bot]`,
    isSelfAuthor: createSelfAuthorMatcher(profiles, apps, config.global.discordPresentation.excludeGithubAuthors),
  });
}
