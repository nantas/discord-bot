import { createHash, randomBytes } from "node:crypto";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { type ControlStore, type GateRecord, type WorkRecord } from "./control_store.ts";
import type { GateOpenedEvent, HerdrExecutor, WorkUpdateEvent } from "./herdr_executor.ts";
import { listLocalHerdrInventory, type LocalInventoryResult } from "./herdr_inventory.ts";
import { githubAskTools, type GitHubAskOptions } from "./github_ask_tools.ts";
import { clip, messageLimit, renderGitHubEvent, type GitHubEvent } from "./github_templates.ts";
import type { ConversationPort } from "./conversation_memory.ts";
import { defaultRegistryPath, discoverRegistryRepos, removeRegistryRepo, setRegistryRepoBotEnabled, upsertRegistryRepo } from "./repo_registry.ts";
import type { PolicyProvider } from "./policy_provider.ts";
import { redactObject, redactOutbound } from "./text_redact.ts";
import type { MergedPullRequest } from "./self_deploy.ts";

/** What leaves for Discord. Every string has already passed the single outbound redaction gate. */
export interface ControlDiscordPort {
  send(channelId: string, content: string, options?: { buttons?: readonly { label: string; customId: string }[]; replyTo?: string;
    /** Discord drops a second message with the same nonce, so a retried send is not posted twice. */
    nonce?: string }): Promise<string>;
  /** Receives watchdog and operator alerts that belong to no channel. */
  opsChannelId?: string | null;
}

export interface InboundMessage { channelId: string; userId: string; messageId: string; text: string; bot: boolean }

export type DeployPort = { postMerge(pr: MergedPullRequest): Promise<{ offered: true; id: string; gateId: string; targetSha: string } | { offered: false; reason: string }> };

export interface ControlPlaneDeps {
  store: ControlStore;
  policy: PolicyProvider;
  executor: HerdrExecutor;
  discord: ControlDiscordPort;
  /** Created lazily so the conversation can be given this plane's tools. */
  memory: () => ConversationPort;
  hcExec: (args: readonly string[]) => Promise<string>;
  health: () => unknown;
  github?: GitHubAskOptions;
  deploy?: DeployPort;
  shutdown: AbortController;
  now?: () => number;
  onError?: (error: unknown) => void;
}

const workLabels: Record<WorkRecord["status"], string> = { running: "运行中", blocked: "等待确认", done: "已完成", stopped: "已停止",
  handed_off: "已移交人工", failed: "失败" };
/** A worker option that withholds consent. Every other option, and the default pair, approves. */
const rejection = /reject|deny|refuse|decline|hold|block|pause|abort|cancel|stop|取消|拒绝|驳回|否决|不同意|不要|暂缓|暂停|稍后|保留|停止/i;
const eventConsumer = "github-events";
const deployTtlSeconds = 5 * 60;

const objectSchema = (properties: object, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const result = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });

function oneLine(value: unknown, limit: number): string {
  return typeof value === "string" ? clip(value.replace(/\s+/g, " ").trim(), limit) : "";
}

function gateOptions(gate: GateRecord): string[] {
  try {
    const payload = JSON.parse(gate.redactedPayload) as { options?: unknown } | null;
    if (payload && Array.isArray(payload.options) && payload.options.length && payload.options.every(option => typeof option === "string" && option.trim())) {
      return payload.options.map(option => oneLine(option, 100));
    }
  } catch { /* Opaque text has the default options. */ }
  return ["approve", "reject"];
}

function mentions(text: string, token: string): boolean {
  const escaped = token.replaceAll(/[$()*+.?[\\\]^{|}]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

/**
 * The thin control plane: one conversation with four tools per channel, deterministic operator
 * commands, the HumanGate loop, GitHub event routing and one outbound redaction gate.
 */
export class ControlPlane {
  private readonly deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
  }

  private get store() { return this.deps.store; }
  private secrets() { return this.deps.policy.knownSecrets(); }
  private out(text: string) { return clip(redactOutbound(text, this.secrets()), messageLimit); }
  /** A nonce derived from the content lets Discord drop a retried send of the same card or broadcast. */
  private nonce(content: string) { return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 24); }

  /** Reports a failed side effect without failing the caller's flow. */
  private fire(task: Promise<unknown>): void {
    void task.catch(error => this.deps.onError?.(error));
  }

  /** Uniform authorization: every state-changing path asks the live policy the same question. */
  isAuthorized(userId: string) { return this.deps.policy.isDiscordApprover(userId); }

  private async safe<T>(task: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await task();
    } catch (error) {
      this.deps.onError?.(error);
      return fallback;
    }
  }

  private async remember(channelId: string, note: string) {
    if (!channelId) return;
    await this.safe(() => this.deps.memory().observe(channelId, redactOutbound(note, this.secrets())), undefined);
  }

  // ----- the four semantic tools -----

  async inspect(): Promise<string> {
    const policy = this.deps.policy.current();
    const inventory: LocalInventoryResult = await this.safe(() => listLocalHerdrInventory(this.deps.hcExec), "unknown") as LocalInventoryResult;
    const view = redactObject({
      repos: [...policy.repos.values()].map(repo => ({ repository: repo.repository, channelId: repo.channelId, baseBranch: repo.baseBranch, approverGroup: repo.approverGroup })),
      policyLoadedAt: policy.loadedAt,
      works: this.store.listWorks({ limit: 30 }).map(work => ({ workId: work.workId, repo: work.repo, status: work.status, objective: oneLine(work.objective, 200),
        herdrAddress: work.herdrAddress, updatedAt: work.updatedAt, summary: work.summary === null ? null : oneLine(work.summary, 300), errorReason: work.errorReason })),
      gates: this.store.listOpenGates().map(gate => ({ gateId: gate.gateId, workId: gate.workId, kind: gate.kind, title: oneLine(gate.title, 200), payloadHash: gate.payloadHash,
        options: gateOptions(gate), preview: oneLine(gate.redactedPayload, 300), expiresAt: gate.expiresAt })),
      frictions: this.store.listFrictions({ limit: 20 }).map(friction => ({ kind: friction.kind, workId: friction.workId, repo: friction.repo, summary: oneLine(friction.summary, 200), createdAt: friction.createdAt })),
      unknownEffects: this.store.listUnknownEffects().map(effect => ({ effectId: effect.effectId, workId: effect.workId, kind: effect.kind })),
      herdr: inventory === "unknown" ? "unknown" : { complete: inventory.complete, remoteCount: inventory.remoteCount,
        terminals: inventory.terminals.map(terminal => ({ address: terminal.address, state: terminal.state, name: terminal.name, status: terminal.status })) },
      health: this.deps.health(),
    }, this.secrets());
    return clip(JSON.stringify(view), 12_000);
  }

  async startWork(input: { channelId: string; requesterId: string; objective: string; repo?: string }): Promise<string> {
    const repo = this.deps.policy.resolveRepoForChannel(input.channelId, input.repo);
    if (!repo) return `无法确定仓库：请用 \`repo\` 指定，且该仓库须绑定到当前频道。可用：${[...this.deps.policy.current().repos.keys()].join(", ") || "无"}`;
    const workId = `w_${randomBytes(6).toString("hex")}`;
    this.store.createWork({ workId, repo: repo.repository, channelId: input.channelId, requesterId: input.requesterId, objective: input.objective });
    const started = await this.deps.executor.start(workId);
    return this.describe({ started, workId });
  }

  async sendWork(workId: string, text: string): Promise<string> {
    return this.describe({ sent: await this.deps.executor.send(workId, text), workId });
  }

  async stopWork(workId: string, disposition: "stopped" | "handed_off"): Promise<string> {
    return this.describe({ stopped: await this.deps.executor.stop(workId, disposition), workId });
  }

  private describe(outcome: Record<string, unknown>): string {
    return clip(redactObject(JSON.stringify(outcome), this.secrets()) as string, 4_000);
  }

  /** Registered once in the conversation memory; each call re-reads the live policy and the requester. */
  tools(): ToolRegistration[] {
    const turn = async (api: { conversationId: ConversationId }) => {
      const current = this.deps.memory().turnOf(api.conversationId);
      if (!current || !this.isAuthorized(current.requesterId)) throw new Error("unauthorized: 该用户无权操作工作。");
      return current;
    };
    const control = (name: string, description: string, properties: object, required: string[],
      run: (args: Record<string, unknown>, current: Awaited<ReturnType<typeof turn>>) => Promise<string>) =>
      defineTool({ name, description, parameters: objectSchema(properties, required), replay: "unsafe", callers: ["model"],
        async execute(args, api) {
          const current = await turn(api);
          return result(await run((args ?? {}) as Record<string, unknown>, current));
        } }) as ToolRegistration;
    return [
      control("inspect", "查看工作、确认、摩擦、Herdr 终端、仓库和健康状态。只读。", {}, [], async () => this.inspect()),
      control("start_work", "在当前频道绑定的仓库里启动一项隔离工作树中的 Herdr 工作。", { objective: { type: "string" }, repo: { type: "string" } }, ["objective"],
        async (args, current) => this.startWork({ channelId: current.channelId, requesterId: current.requesterId, objective: String(args.objective), repo: args.repo === undefined ? undefined : String(args.repo) })),
      control("send_work", "向一个活跃工作追加说明。", { work_id: { type: "string" }, text: { type: "string" } }, ["work_id", "text"],
        async args => this.sendWork(String(args.work_id), String(args.text))),
      control("stop_work", "停止一项工作：stopped 终止终端并清理工作树，handed_off 保留现场交给人工。", { work_id: { type: "string" },
        disposition: { type: "string", enum: ["stopped", "handed_off"] } }, ["work_id", "disposition"],
        async args => this.stopWork(String(args.work_id), args.disposition === "handed_off" ? "handed_off" : "stopped")),
      ...githubAskTools(async (_api, _context, _tool, repository) => [...this.deps.policy.current().repos.values()].some(repo => repo.repository === repository.toLowerCase()),
        this.deps.shutdown.signal, () => this.secrets(), this.deps.github),
    ];
  }

  // ----- conversation and commands -----

  async handleMessage(message: InboundMessage, replyTo?: string): Promise<void> {
    if (message.bot || this.deps.shutdown.signal.aborted) return;
    const command = /^[/!]([a-z_]+)(?:[ \t\n]+([\s\S]*))?$/.exec(message.text.trim());
    const answer = command
      ? await this.command(command[1]!, command[2]?.trim() ?? "", message)
      : await this.converse(message);
    if (answer) await this.deps.discord.send(message.channelId, answer, { replyTo: replyTo ?? message.messageId });
  }

  private async converse(message: InboundMessage): Promise<string | undefined> {
    if (!this.isAuthorized(message.userId)) return this.out("该账号无权使用控制面。");
    const answer = await this.safe(() => this.deps.memory().ask(message.channelId, message.messageId, redactOutbound(message.text, this.secrets()),
      message.userId, this.deps.shutdown.signal), undefined);
    return answer ? this.out(String(answer)) : this.out("暂时无法给出可靠的回答。你可以换个说法再问一次。");
  }

  async command(name: string, args: string, actor: { channelId: string; userId: string }): Promise<string> {
    if (!this.isAuthorized(actor.userId)) return this.out("该账号无权执行控制面命令。");
    const [head, ...rest] = args.split(/\s+/);
    const store = this.store;
    const policy = this.deps.policy.current();
    switch (name) {
      case "status": {
        const unknown = store.listUnknownEffects().length;
        return this.out([`控制面：策略加载于 ${policy.loadedAt}，仓库 ${policy.repos.size} 个`,
          `活跃工作 ${store.listActiveWorks().length} · 待确认 ${store.listOpenGates().length} · 未决效应 ${unknown}`,
          `健康：${clip(JSON.stringify(redactObject(this.deps.health() as object, this.secrets())), 600)}`].join("\n"));
      }
      case "works": {
        const works = head === "all" ? store.listWorks({ limit: 30 }) : store.listActiveWorks();
        if (!works.length) return this.out("当前没有活跃工作。用 `/works all` 查看最近记录。");
        return this.out(works.map(work => `• \`${work.workId}\` [${work.repo}] ${workLabels[work.status]} · ${oneLine(work.objective, 100)}` +
          (work.summary ? `\n  ${oneLine(work.summary, 200)}` : "") + (work.errorReason ? `\n  原因：${oneLine(work.errorReason, 100)}` : "")).join("\n"));
      }
      case "gates": {
        const gates = store.listOpenGates();
        if (!gates.length) return this.out("没有待确认事项。");
        return this.out(gates.map(gate => `• \`${gate.gateId}\` 工作 ${gate.workId} · ${oneLine(gate.title, 120)}\n  选项：${gateOptions(gate).map((option, index) => `${index + 1}=${option}`).join(" / ")}` +
          `\n  ${oneLine(gate.redactedPayload, 200)}`).join("\n"));
      }
      case "frictions": {
        const frictions = store.listFrictions({ limit: 10 });
        if (!frictions.length) return this.out("没有记录到摩擦。");
        return this.out(frictions.map(friction => `• ${friction.createdAt.slice(0, 19).replace("T", " ")} ${friction.kind}${friction.workId ? ` ${friction.workId}` : ""} · ${oneLine(friction.summary, 200)}`).join("\n"));
      }
      case "reload": {
        const reloaded = await this.deps.policy.reload();
        return reloaded.ok ? this.out(`已重载配置（${reloaded.reloadedAt}）：仓库 ${reloaded.policy.repos.size} 个。`)
          : this.out(`配置重载失败，沿用上一次有效配置：${reloaded.error}`);
      }
      case "repos":
        return this.repos(head ?? "list", rest);
      case "start": {
        const repo = this.deps.policy.resolveRepoForChannel(actor.channelId);
        if (!repo) return this.out("当前频道没有唯一绑定的仓库，无法启动工作。");
        return this.out(await this.startWork({ channelId: actor.channelId, requesterId: actor.userId, objective: args.slice(head!.length).trim() }));
      }
      case "send":
        return head && rest.length ? this.out(await this.sendWork(head, rest.join(" "))) : this.out("用法：`/send <workId> <说明>`");
      case "stop":
        return head ? this.out(await this.stopWork(head, rest[0] === "handoff" ? "handed_off" : "stopped")) : this.out("用法：`/stop <workId> [handoff]`");
      case "gate":
        return this.decideGate(head ?? "", rest[0] ?? "", rest.slice(1).join(" "), actor.userId);
      case "deploy":
        return this.out("请使用 `/deploy` 斜杠命令预检并确认部署。");
      default:
        return this.out("未知命令。可用：`/status` `/works [all]` `/gates` `/frictions` `/repos …` `/reload` `/start <目标>` `/send <workId> <说明>` `/stop <workId> [handoff]` `/gate <gateId> <选项> [说明]`");
    }
  }

  private async repos(sub: string, args: string[]): Promise<string> {
    const registryPath = this.deps.policy.current().registryPath ?? defaultRegistryPath;
    const [id, path] = args;
    if (sub !== "list" && !id) return this.out("用法：`/repos list|add <id> <path>|update <id> <path>|enable <id>|disable <id>|remove <id>`");
    if ((sub === "add" || sub === "update") && !path) return this.out("`add` 和 `update` 需要仓库路径。");
    try {
      if (sub === "add" || sub === "update") upsertRegistryRepo(registryPath, id!, path!, { bot: sub === "add" ? true : undefined });
      else if (sub === "enable") setRegistryRepoBotEnabled(registryPath, id!, true);
      else if (sub === "disable") setRegistryRepoBotEnabled(registryPath, id!, false);
      else if (sub === "remove") removeRegistryRepo(registryPath, id!);
      else if (sub !== "list") return this.out("未知的 `/repos` 子命令。");
    } catch (error) {
      return this.out(`仓库注册表更新失败：${error instanceof Error ? error.message : "unknown"}`);
    }
    const reloaded = await this.deps.policy.reload();
    const repos = discoverRegistryRepos({ registryPath, includeDisabled: true });
    const bound = new Set(this.deps.policy.current().repos.keys());
    return this.out([
      ...repos.repos.map(repo => `• ${repo.id} ${repo.repository ?? "（未识别远程仓库）"} · ${repo.botEnabled ? "已启用" : "已禁用"} · ${bound.has(repo.id.toLowerCase()) ? "已纳入策略" : "未纳入策略"}`),
      ...repos.skipped.map(skip => `• ${skip.id} · 目录不存在或不是目录`),
      reloaded.ok ? `策略已重载（${reloaded.reloadedAt}）。` : `策略重载失败，沿用上一次有效配置：${reloaded.error}`,
    ].join("\n"));
  }

  // ----- HumanGate loop -----

  gateButtonId(gateId: string, index: number) { return `cpg:${gateId}:${index}`; }

  private gateCard(gate: GateRecord): string {
    const options = gateOptions(gate);
    return this.out([`**需要确认：${gate.title}**`, `工作 \`${gate.workId}\` · 类型 ${gate.kind} · 校验 \`${gate.payloadHash.slice(0, 16)}\``,
      clip(gate.redactedPayload, 700), `选项：${options.map((option, index) => `${index + 1}=${option}`).join(" / ")}`,
      `点击按钮，或回复 \`/gate ${gate.gateId} <序号|approve|reject> [说明]\``].join("\n"));
  }

  /** Executor callback: a worker is blocked and needs a human decision. */
  async presentGate({ gate, work }: GateOpenedEvent): Promise<void> {
    const options = gateOptions(gate);
    const card = this.gateCard(gate);
    const messageId = await this.safe(() => this.deps.discord.send(gate.channelId, card,
      { buttons: options.slice(0, 5).map((label, index) => ({ label: oneLine(label, 80) || String(index + 1), customId: this.gateButtonId(gate.gateId, index) })),
        nonce: this.nonce(card) }), "") as string;
    if (messageId) this.store.updateGateMessage(gate.gateId, messageId);
    await this.remember(work.channelId, `[控制面观察] 工作 ${work.workId} 进入等待确认：${oneLine(gate.title, 200)}（确认 ${gate.gateId}）`);
  }

  async onButton(button: { customId: string; userId: string; channelId: string }): Promise<string | undefined> {
    const match = /^cpg:(g_[a-f0-9]{32}):(\d+)$/.exec(button.customId);
    if (!match) return undefined;
    return this.decideGate(match[1]!, String(Number(match[2]) + 1), "", button.userId);
  }

  async decideGate(gateId: string, option: string, note: string, userId: string): Promise<string> {
    if (!this.isAuthorized(userId)) return this.out("该账号无权决定该确认。");
    const gate = this.store.getGate(gateId);
    if (!gate) return this.out("确认不存在。");
    // Deployment confirmations are settled on their own card, whose hash pins the target commit.
    if (gate.kind === "self_deploy") return this.out("部署确认请在部署确认卡上点击按钮处理。");
    const options = gateOptions(gate);
    const label = /^\d+$/.test(option) ? options[Number(option) - 1] : option.toLowerCase();
    if (!label) return this.out(`选项无效。可用：${options.map((item, index) => `${index + 1}=${item}`).join(" / ")}`);
    const decision = rejection.test(label) ? "rejected" : "approved";
    let replay = false;
    try {
      ({ replay } = this.store.resolveGate({ gateId, decision, decidedBy: userId, note: note || null }));
    } catch (error) {
      const code = error instanceof Error ? error.message : "gate_not_open";
      return this.out(code === "gate_expired" ? "该确认已过期。" : code === "gate_not_found" ? "确认不存在。" : "该确认已被处理。");
    }
    if (!replay) {
      if (decision === "rejected") this.store.recordFriction({ kind: "gate_rejected", workId: gate.workId, summary: `确认被拒绝：${gate.title}` });
      this.fire(this.deps.executor.resume(gate.workId, redactOutbound(
        `确认 ${gate.gateId}「${gate.title}」已${decision === "approved" ? "通过" : "被拒绝"}。决定：${label}${note ? `。说明：${clip(note, 500)}` : ""}。`, this.secrets())));
    }
    const reply = `确认 \`${gateId}\` 已${decision === "approved" ? "通过" : "拒绝"}：${label}${note ? `（${oneLine(note, 200)}）` : ""}`;
    await this.remember(gate.channelId, `[控制面观察] ${reply}（工作 ${gate.workId}）`);
    return this.out(reply);
  }

  /** Executor callback: a work reached a terminal state. */
  async onWorkUpdate(event: WorkUpdateEvent): Promise<void> {
    const work = this.store.getWork(event.workId);
    const text = this.out(`**工作 \`${event.workId}\` ${workLabels[event.status]}**${work ? ` · [${work.repo}]` : ""}\n` +
      (event.summary ? oneLine(event.summary, 1_200) : event.reason ? `原因：${oneLine(event.reason, 200)}` : ""));
    if (work) this.fire(this.deps.discord.send(work.channelId, text));
    await this.remember(work?.channelId ?? "", `[控制面观察] 工作 ${event.workId} ${workLabels[event.status]}${event.summary ? `：${oneLine(event.summary, 400)}` : ""}${event.reason ? `（原因 ${event.reason}）` : ""}`);
  }

  // ----- GitHub events -----

  private excludedAuthor(actor: string | undefined): boolean {
    if (!actor) return false;
    const login = actor.toLowerCase();
    const excluded = this.deps.policy.current().excludedAuthors;
    return excluded.includes(login) || excluded.includes(login.replace(/\[bot\]$/, ""));
  }

  private selfRepository(): string | undefined {
    const policy = this.deps.policy.current();
    if (!policy.selfDeploy) return undefined;
    return [...policy.repos.values()].find(repo => repo.repoRoot === policy.selfDeploy?.repoPath)?.repository;
  }

  async onGitHubEvent(event: GitHubEvent): Promise<void> {
    const store = this.store;
    // Deduplicate by delivery identity before any side effect.
    const deliveryId = `${event.repository}:${event.type}:${event.id}`;
    if (store.getEventCursor(eventConsumer, deliveryId)) return;
    store.recordEventCursor({ consumerId: eventConsumer, deliveryId, source: "github", eventType: event.type, repo: event.repository, cursorValue: event.id });
    if (this.excludedAuthor(event.actor)) return;
    const policy = this.deps.policy.current();
    const channelId = policy.repos.get(event.repository.toLowerCase())?.channelId ?? this.deps.discord.opsChannelId;
    const text = [event.title, event.commentBody, event.releaseBody].filter(Boolean).join("\n");
    // A comment that names an active work by its string id goes straight to that worker.
    for (const work of store.listActiveWorks().filter(work => work.repo === event.repository.toLowerCase())) {
      if (!mentions(text, work.workId)) continue;
      this.fire(this.deps.executor.send(work.workId, renderGitHubEvent(event, policy.knownSecrets)));
    }
    if (channelId) {
      if (event.route !== "agent") {
        const text = renderGitHubEvent(event, policy.knownSecrets);
        this.fire(this.deps.discord.send(channelId, text, { nonce: this.nonce(text) }));
      }
      else await this.remember(channelId, `[GitHub 观察] ${renderGitHubEvent(event, policy.knownSecrets)}`);
    }
    await this.offerDeploy(event);
  }

  /** A merged PR of the Bot's own repository, merged by an authorized GitHub approver, offers the deployment card. */
  async offerDeploy(event: GitHubEvent): Promise<void> {
    const deploy = this.deps.deploy;
    const self = this.selfRepository();
    if (!deploy || !self || event.type !== "PullRequestEvent" || event.action !== "closed" || !event.merged || event.repository.toLowerCase() !== self.toLowerCase()) return;
    const policy = this.deps.policy.current();
    const repo = policy.repos.get(self);
    const mergedById = event.mergedById === undefined || event.mergedById === null ? "" : String(event.mergedById);
    if (!mergedById || !this.deps.policy.isGithubApprover(mergedById, repo?.approverGroup ?? undefined)) return;
    const channelId = repo?.channelId ?? this.deps.discord.opsChannelId;
    if (!channelId || !event.headSha || event.number === undefined) return;
    const workId = `deploy-${createHash("sha256").update(`${self}#${event.number}`).digest("hex").slice(0, 12)}`;
    if (!this.store.getWork(workId)) this.store.createWork({ workId, repo: self, channelId, requesterId: null, objective: `部署已合并的 PR #${event.number}（${event.headSha}）` });
    // A redelivered merge must not offer or record the same deployment twice.
    if (this.store.listOpenGates(workId).length) return;
    const gate = this.store.openGate({ workId, channelId, kind: "self_deploy", ttlSeconds: deployTtlSeconds, title: `合入 #${event.number} 后部署确认`,
      payload: { pullRequest: event.number, headSha: event.headSha, deployGateId: null } });
    // The human owns the deployment from here; the gate only records that the offer was made.
    this.store.transitionWork(workId, "handed_off", { summary: "已提供合入后部署确认卡" });
    const headSha = event.headSha;
    const number = event.number;
    if (!number) return;
    const offered = await this.safe(() => deploy.postMerge({ repository: event.repository, number, headSha,
      baseBranch: event.baseBranch ?? null, mergedById }), { offered: false, reason: "post_merge_failed" }) as Awaited<ReturnType<DeployPort["postMerge"]>>;
    if (!offered.offered) {
      this.store.supersedeOpenGates(workId);
      this.store.recordFriction({ kind: "watchdog_alert", workId, repo: self, summary: "合入后未提供部署确认卡", details: { reason: offered.reason, number: event.number } });
      await this.remember(channelId, `[控制面观察] PR #${event.number} 已合并，但未提供部署确认卡（${offered.reason}）。`);
      return;
    }
    await this.remember(channelId, `[控制面观察] PR #${event.number} 已合并，已提供部署确认卡（目标提交 ${offered.targetSha}）。部署由人工确认。`);
  }
}
