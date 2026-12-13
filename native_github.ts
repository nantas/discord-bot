import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isRepositoryName, type NativeConfig } from "./native_config.ts";
import { isGitHubAuthorLogin } from "./durable_v2_types.ts";

const api = "https://api.github.com";

export type GitHubCooldownState = { cooldownUntil: number; secondaryStreak: number };
export type GitHubCooldownStore = {
  get(installationId: number): GitHubCooldownState | undefined;
  set(installationId: number, state: GitHubCooldownState): void;
  clear?(installationId: number): void;
  active?(now: number): GitHubCooldownState | undefined;
};

type RateLimitVerdict = { limited: false } | { limited: true; cooldownUntil: number; secondaryStreak: number };

function parseRetryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed - now) : undefined;
}

async function classifyRateLimitResponse(response: Response, now: number, currentStreak: number, bodyText?: string): Promise<RateLimitVerdict> {
  if (response.status !== 403 && response.status !== 429) return { limited: false };
  const remaining = response.headers.get("x-ratelimit-remaining")?.trim();
  const resetRaw = response.headers.get("x-ratelimit-reset")?.trim();
  const resetMs = resetRaw && /^\d+$/.test(resetRaw) ? Number(resetRaw) * 1_000 : undefined;
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), now);

  if (remaining === "0") {
    const resetUntil = resetMs !== undefined ? resetMs + 1_000 : now + 60_000;
    const retryUntil = retryAfterMs !== undefined ? now + Math.max(1_000, retryAfterMs) : 0;
    return { limited: true, cooldownUntil: Math.max(now + 1_000, resetUntil, retryUntil), secondaryStreak: 0 };
  }

  if (response.status === 403 && retryAfterMs === undefined) {
    const body = bodyText ?? (typeof response.clone === "function" ? await response.clone().text().catch(() => "") : "");
    if (!/rate\s*limit|abuse\s*detection/i.test(body)) return { limited: false };
  }

  const baseMs = retryAfterMs !== undefined ? Math.max(1_000, retryAfterMs) : 60_000;
  const nextStreak = currentStreak + 1;
  const computedMs = Math.min(30 * 60_000, baseMs * 2 ** Math.min(nextStreak - 1, 10));
  const backoffMs = retryAfterMs !== undefined ? Math.max(retryAfterMs, computedMs) : computedMs;
  return { limited: true, cooldownUntil: now + backoffMs, secondaryStreak: nextStreak };
}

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

type FailureKind = "rate-limit" | "transient" | "permanent";

class ClassifiedGitHubError extends Error {
  readonly kind: FailureKind;
  constructor(message: string, kind: FailureKind) {
    super(message);
    this.kind = kind;
  }
}

const appBodyByteLimit = 64 * 1024;

type AppBodyResult = { complete: true; text: string } | { complete: false; reason: "transport" | "size-limit" };

async function readBoundedAppBody(response: Response, requestSignal: AbortSignal, callerSignal: AbortSignal): Promise<AppBodyResult> {
  if (!response.body) return { complete: true, text: "" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      requestSignal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return { complete: true, text: text + decoder.decode() };
      bytes += value.byteLength;
      if (bytes > appBodyByteLimit) {
        await reader.cancel().catch(() => {});
        return { complete: false, reason: "size-limit" };
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (callerSignal.aborted) throw error;
    return { complete: false, reason: "transport" };
  } finally {
    reader.releaseLock();
  }
}

function hasHeaderRateLimit(response: Response, now: number): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  return response.headers.get("x-ratelimit-remaining")?.trim() === "0"
    || parseRetryAfterMs(response.headers.get("retry-after"), now) !== undefined;
}

async function appRequest(fetcher: typeof fetch, app: App, path: string, signal: AbortSignal, body?: object,
  onRateLimit?: (response: Response, bodyText?: string) => Promise<boolean>, now = Date.now) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  let response: Response;
  try {
    response = await fetcher(`${api}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${jwt(app)}`,
        "X-GitHub-Api-Version": "2022-11-28", ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: requestSignal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ClassifiedGitHubError("GitHub App 请求失败", "transient");
  }

  let headerLimited = false;
  if (!response.redirected && (response.status === 403 || response.status === 429) && hasHeaderRateLimit(response, now())) {
    headerLimited = onRateLimit ? await onRateLimit(response) : true;
  }

  const bodyResult = await readBoundedAppBody(response, requestSignal, signal);

  if (!response.ok || response.redirected) {
    if (!bodyResult.complete) {
      throw new ClassifiedGitHubError("GitHub App 请求失败", headerLimited ? "rate-limit" : "transient");
    }
    let kind: FailureKind = "permanent";
    if (!response.redirected) {
      if (response.status === 403 || response.status === 429) {
        const limited = headerLimited || (onRateLimit ? await onRateLimit(response, bodyResult.text) : false);
        kind = limited ? "rate-limit" : "permanent";
      } else if (response.status >= 500 || response.status === 408) {
        kind = "transient";
      }
    }
    throw new ClassifiedGitHubError("GitHub App 请求失败", kind);
  }

  if (!bodyResult.complete) {
    throw new ClassifiedGitHubError("GitHub App 请求失败", "transient");
  }
  try {
    return record(JSON.parse(bodyResult.text));
  } catch {
    throw new ClassifiedGitHubError("GitHub App 请求失败", "transient");
  }
}

export async function openNativeGitHub(config: NativeConfig, signal: AbortSignal, fetcher: typeof fetch = fetch,
  observeReadCredential?: (value: string) => void, options: { now?: () => number; cooldownStore?: GitHubCooldownStore;
    allowReadRepository?: (repo: string) => boolean; excludedAuthors?: () => readonly string[] } = {}) {
  const now = options.now ?? Date.now;
  let cooldownStore = options.cooldownStore;
  const cooldowns = new Map<number, GitHubCooldownState>();
  const cooldownEpochs = new Map<number, number>();

  function bumpEpoch(installationId: number) {
    cooldownEpochs.set(installationId, (cooldownEpochs.get(installationId) ?? 0) + 1);
  }

  function getCooldown(installationId: number): GitHubCooldownState | undefined {
    const mem = cooldowns.get(installationId);
    const persisted = cooldownStore?.get(installationId);
    if (!mem && !persisted) return undefined;
    if (!mem) {
      cooldowns.set(installationId, persisted!);
      return persisted;
    }
    if (!persisted) return mem;
    const merged = persisted.cooldownUntil > mem.cooldownUntil ? persisted : mem;
    cooldowns.set(installationId, merged);
    return merged;
  }

  function setCooldown(installationId: number, state: GitHubCooldownState) {
    bumpEpoch(installationId);
    const current = getCooldown(installationId);
    const merged: GitHubCooldownState = {
      cooldownUntil: Math.max(current?.cooldownUntil ?? 0, state.cooldownUntil),
      secondaryStreak: state.secondaryStreak === 0 ? (current?.secondaryStreak ?? 0) : Math.max(current?.secondaryStreak ?? 0, state.secondaryStreak),
    };
    cooldowns.set(installationId, merged);
    cooldownStore?.set(installationId, merged);
  }

  function clearCooldown(installationId: number) {
    const existing = getCooldown(installationId);
    if (!existing || (existing.cooldownUntil === 0 && existing.secondaryStreak === 0)) return;
    bumpEpoch(installationId);
    cooldowns.set(installationId, { cooldownUntil: 0, secondaryStreak: 0 });
    if (cooldownStore?.clear) cooldownStore.clear(installationId);
    else cooldownStore?.set(installationId, { cooldownUntil: 0, secondaryStreak: 0 });
  }

  function cooldownResponse(cooldownUntil: number, currentNow: number) {
    const retryAfterSeconds = Math.max(1, Math.ceil((cooldownUntil - currentNow) / 1_000));
    return new Response(JSON.stringify({ message: "GitHub REST API cooldown active" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": String(retryAfterSeconds) },
    });
  }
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
  const executionApp = execution;
  const reviewApp = review;
  const registered = [...apps.values()];
  if (new Set(registered.map(({ id }) => id)).size !== registered.length
    || new Set(registered.map(({ slug }) => slug.toLowerCase())).size !== registered.length) {
    throw new Error("GitHub App 身份必须相互独立");
  }

  const installations = new Map<string, Installation>();
  const tokens = new Map<string, Promise<Token>>();
  const writeInstallations = new Map<string, Installation>();

  async function recordAppRateLimit(installationId: number, response: Response, bodyText?: string): Promise<boolean> {
    const currentNow = now();
    const active = getCooldown(installationId);
    const verdict = await classifyRateLimitResponse(response, currentNow, active?.secondaryStreak ?? 0, bodyText);
    if (verdict.limited) {
      setCooldown(installationId, {
        cooldownUntil: Math.max(active?.cooldownUntil ?? 0, verdict.cooldownUntil),
        secondaryStreak: verdict.secondaryStreak,
      });
      return true;
    }
    return false;
  }

  async function mint(installation: Installation, writePermission?: "issues" | "pull_requests"): Promise<Token> {
    const token = await appRequest(fetcher, installation.app, `/app/installations/${installation.id}/access_tokens`, signal, {
      repositories: [installation.repository.split("/")[1]],
      permissions: writePermission ? { [writePermission]: "write" } : { contents: "read", issues: "read", pull_requests: "read" },
    }, (response, bodyText) => recordAppRateLimit(installation.id, response, bodyText), now);
    const expiresAt = typeof token?.expires_at === "string" ? Date.parse(token.expires_at) : NaN;
    if (typeof token?.token !== "string" || !token.token || !(expiresAt > now())) {
      throw new ClassifiedGitHubError("GitHub App 凭据无效", "permanent");
    }
    observeReadCredential?.(token.token);
    return { value: token.token, expiresAt };
  }

  function mintAndCache(repo: string, installation: Installation) {
    const pending = mint(installation).catch((error) => {
      tokens.delete(repo);
      const kind: FailureKind = error instanceof ClassifiedGitHubError ? error.kind : "permanent";
      throw new ClassifiedGitHubError("无法取得 GitHub App 只读凭据", kind);
    });
    tokens.set(repo, pending);
    return pending;
  }

  const repositories = new Set([...config.workflows.keys(), ...(config.v2Workflows?.keys() ?? [])]);
  const configuredRepos = new Set([...repositories].map(repo => repo.toLowerCase()));
  const allowReadRepository = options.allowReadRepository ?? (repo => configuredRepos.has(repo));
  const verifying = new Map<string, Promise<void>>();

  async function verifyInstallation(repo: string, app: App, requestSignal: AbortSignal, requireRead = false) {
    let kind: FailureKind = "permanent";
    try {
      const installation = await appRequest(fetcher, app, `/repos/${repo}/installation`, requestSignal, undefined, (r, b) => recordAppRateLimit(0, r, b), now);
      const permissions = record(installation?.permissions);
      const readable = ["contents", "issues", "pull_requests"].every(name => permissions?.[name] === "read" || permissions?.[name] === "write");
      if (installation?.app_id === app.id && isId(installation.id) && installation.suspended_at === null && (!requireRead || readable)) {
        return { id: installation.id, app, repository: repo };
      }
    } catch (error) {
      if (error instanceof ClassifiedGitHubError) kind = error.kind;
    }
    throw new ClassifiedGitHubError("GitHub App 未在配置仓库中有效安装", kind);
  }

  async function verifyRepository(repo: string, writeApp?: App) {
    const [executionInstallation, reviewInstallation] = await Promise.all([executionApp, reviewApp].map(app => verifyInstallation(repo, app, signal)));
    if (executionInstallation.id === reviewInstallation.id) {
      throw new ClassifiedGitHubError("执行与审查的 GitHub App 安装必须相互独立", "permanent");
    }
    installations.set(repo.toLowerCase(), executionInstallation);
    if (writeApp) writeInstallations.set(repo, writeApp === executionApp ? executionInstallation :
      writeApp === reviewApp ? reviewInstallation : await verifyInstallation(repo, writeApp, signal));
  }

  async function ensureRepository(repo: string) {
    if (installations.has(repo)) return;
    let pending = verifying.get(repo);
    if (!pending) {
      pending = verifyRepository(repo).finally(() => verifying.delete(repo));
      verifying.set(repo, pending);
    }
    await pending;
  }

  let initialized = false;
  let permanentInitError: Error | undefined;
  let initializing: Promise<void> | undefined;
  async function ensureInitialized() {
    if (initialized) return;
    if (permanentInitError) throw permanentInitError;
    initializing ??= (async () => {
      const initEpochBefore = cooldownEpochs.get(0) ?? 0;
      const nowAtInit = now();
      const activeInitCooldown = Math.max(getCooldown(0)?.cooldownUntil ?? 0, cooldownStore?.active?.(nowAtInit)?.cooldownUntil ?? 0);
      if (nowAtInit < activeInitCooldown) {
        throw new ClassifiedGitHubError("GitHub App 冷却中", "rate-limit");
      }
      try {
        await Promise.all(registered.map(async (app) => {
          let kind: FailureKind = "permanent";
          try {
            const identity = await appRequest(fetcher, app, "/app", signal, undefined, (r, b) => recordAppRateLimit(0, r, b), now);
            if (identity?.id === app.id && identity.slug === app.slug) return;
          } catch (error) {
            if (error instanceof ClassifiedGitHubError) kind = error.kind;
          }
          throw new ClassifiedGitHubError("GitHub App 身份验证失败", kind);
        }));

        for (const repo of repositories) {
          const workflow = config.v2Workflows?.get(repo);
          const writeApp = workflow && apps.get(config.instance.githubApps[workflow.serviceIdentity.githubApp]?.ghProfile ?? "");
          if (workflow && !writeApp) throw new ClassifiedGitHubError("GitHub 写入 App 未登记", "permanent");
          await verifyRepository(repo, writeApp);
        }

        // Fail startup before Discord can report readiness if the installation lacks read permissions.
        for (const [repo, installation] of installations) {
          await mintAndCache(repo, installation);
        }
        if ((cooldownEpochs.get(0) ?? 0) === initEpochBefore) clearCooldown(0);
        initialized = true;
      } catch (error) {
        const kind: FailureKind = error instanceof ClassifiedGitHubError ? error.kind : "permanent";
        const publicError = new Error(error instanceof Error ? error.message : "GitHub App 初始化失败");
        if (kind === "permanent") {
          permanentInitError = publicError;
        } else if (kind === "transient") {
          const currentNow = now();
          const activeAny = Math.max(getCooldown(0)?.cooldownUntil ?? 0, cooldownStore?.active?.(currentNow)?.cooldownUntil ?? 0);
          if (currentNow >= activeAny) {
            const existing0 = getCooldown(0);
            const nextStreak = (existing0?.secondaryStreak ?? 0) + 1;
            const backoffMs = Math.min(300_000, 5_000 * 2 ** Math.min(nextStreak - 1, 6));
            setCooldown(0, { cooldownUntil: currentNow + backoffMs, secondaryStreak: nextStreak });
          }
        }
        throw publicError;
      }
    })().finally(() => { initializing = undefined; });
    return initializing;
  }

  const startupCooldown = cooldownStore?.active?.(now());
  if (!startupCooldown || now() >= startupCooldown.cooldownUntil) {
    await ensureInitialized();
  }

  const repositoryURL = (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const match = /^\/repos\/([a-z\d-]+\/[a-z\d_.-]+)(\/.*)?$/i.exec(url.pathname);
    return { url, repo: url.origin === api && !url.username && !url.password ? match?.[1].toLowerCase() : undefined,
      endpoint: match?.[2] ?? "" };
  };

  async function requestRepository(url: URL, repo: string, method: string, options?: RequestInit, request?: Request,
    writePermission?: "issues" | "pull_requests") {
    const requestSignal = options?.signal ?? request?.signal;
    requestSignal?.throwIfAborted();
    const currentNow = now();
    if (!initialized) {
      const deferredUntil = Math.max(getCooldown(0)?.cooldownUntil ?? 0, cooldownStore?.active?.(currentNow)?.cooldownUntil ?? 0);
      if (currentNow < deferredUntil) {
        return cooldownResponse(deferredUntil, currentNow);
      }
      await ensureInitialized();
    }
    if (!writePermission && !installations.has(repo)) {
      const deferredUntil = getCooldown(0)?.cooldownUntil ?? 0;
      if (now() < deferredUntil) return cooldownResponse(deferredUntil, now());
      await ensureRepository(repo);
    }
    if (!writePermission && !allowReadRepository(repo)) throw new Error("GitHub 请求超出已验证的只读仓库范围");
    const installation = (writePermission ? writeInstallations : installations).get(repo);
    if (!installation) throw new Error("GitHub 仓库 App 安装未经验证");
    const activeCooldown = getCooldown(installation.id);
    if (activeCooldown && currentNow < activeCooldown.cooldownUntil) {
      return cooldownResponse(activeCooldown.cooldownUntil, currentNow);
    }
    let pending = writePermission ? undefined : tokens.get(repo);
    if (pending && (await pending).expiresAt - now() <= 60_000) {
      if (tokens.get(repo) === pending) tokens.delete(repo);
      pending = tokens.get(repo);
    }
    const { value } = await (writePermission ? mint(installation, writePermission) : (pending ??= mintAndCache(repo, installation)));
    requestSignal?.throwIfAborted();
    if (!writePermission && !allowReadRepository(repo)) throw new Error("GitHub 请求超出已验证的只读仓库范围");
    const nowAfterToken = now();
    const cooldownAfterToken = getCooldown(installation.id);
    if (cooldownAfterToken && nowAfterToken < cooldownAfterToken.cooldownUntil) {
      return cooldownResponse(cooldownAfterToken.cooldownUntil, nowAfterToken);
    }
    const headers = new Headers(options?.headers ?? request?.headers);
    headers.set("Authorization", `Bearer ${value}`);
    const epochBefore = cooldownEpochs.get(installation.id) ?? 0;
    const response = await fetcher(url, { ...options, headers, method, redirect: "error", signal: requestSignal });
    if (response.status === 401 && pending && tokens.get(repo) === pending) tokens.delete(repo);
    if (response.status === 403 || response.status === 429) {
      const latestCooldown = getCooldown(installation.id);
      const verdict = await classifyRateLimitResponse(response, now(), latestCooldown?.secondaryStreak ?? 0);
      if (verdict.limited) {
        setCooldown(installation.id, {
          cooldownUntil: Math.max(latestCooldown?.cooldownUntil ?? 0, verdict.cooldownUntil),
          secondaryStreak: verdict.secondaryStreak,
        });
      } else if ((cooldownEpochs.get(installation.id) ?? 0) === epochBefore) {
        clearCooldown(installation.id);
      }
    } else if ((cooldownEpochs.get(installation.id) ?? 0) === epochBefore) {
      clearCooldown(installation.id);
    }
    return response;
  }

  const fetchRepository: typeof fetch = async (input, options) => {
    const request = input instanceof Request ? input : undefined;
    const { url, repo } = repositoryURL(input);
    if (!repo || !allowReadRepository(repo) || (options?.method ?? request?.method ?? "GET") !== "GET") {
      throw new Error("GitHub 请求超出已验证的只读仓库范围");
    }
    return requestRepository(url, repo, "GET", options, request);
  };

  const fetchControlledWrite: typeof fetch = async (input, options) => {
    const { url, repo, endpoint } = repositoryURL(input);
    const method = options?.method;
    const issueWrite = (method === "POST" && /^\/issues(?:\/[1-9]\d*\/(?:comments|labels))?$/.test(endpoint)) ||
      (method === "PATCH" && /^\/issues\/[1-9]\d*$/.test(endpoint)) ||
      (method === "PUT" && /^\/issues\/[1-9]\d*\/labels$/.test(endpoint));
    const pullWrite = method === "POST" && /^\/pulls(?:\/[1-9]\d*\/reviews)?$/.test(endpoint);
    const permission = issueWrite ? "issues" : pullWrite ? "pull_requests" : undefined;
    if (input instanceof Request || !repo || !config.v2Workflows?.has(repo) || url.search || url.hash || !permission || !method) {
      throw new Error("GitHub 请求超出已批准的写入仓库或接口范围");
    }
    return requestRepository(url, repo, method, options, undefined, permission);
  };

  const matchesVerifiedAuthor = createSelfAuthorMatcher(profiles, apps,
    options.excludedAuthors ? [] : config.global.discordPresentation.excludeGithubAuthors);
  return Object.assign(fetchRepository, {
    fetchControlledWrite,
    async githubAppCheck(repo: string, name: string, caller: AbortSignal) {
      const app = apps.get(config.instance.githubApps[name]?.ghProfile);
      if (app && isRepositoryName(repo) && now() >= (getCooldown(0)?.cooldownUntil ?? 0)) {
        try {
          // Check the same installation set as startup, without minting tokens or adding a readable repository.
          const requestSignal = AbortSignal.any([caller, signal]);
          const installs = await Promise.all([...new Set([executionApp, reviewApp, app])].map(target =>
            verifyInstallation(repo, target, requestSignal, target === executionApp || target === app)));
          if (new Set(installs.map(i => i.id)).size === installs.length) return { ok: true, actorId: `${app.slug}[bot]` } as const;
        } catch { /* Preflight never exposes API errors or request details. */ }
      }
      return { ok: false, reason: "installation_unavailable" } as const;
    },
    isReviewAuthor: (login: string) => login.toLowerCase() === `${review.slug.toLowerCase()}[bot]`,
    isSelfAuthor: (author: { login?: string; id?: number | string } | undefined) => matchesVerifiedAuthor(author) || (!!author &&
      (options.excludedAuthors?.().some(exclusion => exclusion === author.login?.toLowerCase() || exclusion === String(author.id)) ?? false)),
    bindCooldownStore(store: GitHubCooldownStore) {
      cooldownStore = store;
      for (const installation of installations.values()) {
        const persisted = store.get(installation.id);
        const mem = cooldowns.get(installation.id);
        if (persisted && (!mem || persisted.cooldownUntil >= mem.cooldownUntil)) {
          cooldowns.set(installation.id, persisted);
        } else if (mem && mem.cooldownUntil > (persisted?.cooldownUntil ?? 0)) {
          store.set(installation.id, mem);
        }
      }
    },
  });
}
