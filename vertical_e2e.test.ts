import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAssistantMessageEventStream, type AssistantMessage, type ProviderStreams, type ToolCall } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { Events, MessageFlags, type Client } from "discord.js";
import { ComponentType, type APIButtonComponentWithCustomId } from "discord.js";
import { assertValidModal, assertValidV2Message, type RenderedV2Message } from "./discord_cards.ts";
import type { ControlPlane, ControlDiscordPort } from "./control_plane.ts";
import { ControlStore, type WorkRecord } from "./control_store.ts";
import type { ConversationPort } from "./conversation_memory.ts";
import type { EventBus } from "./event_bus.ts";
import { openControlRuntime } from "./discord_bot.ts";
import { listenDiscord } from "./discord_port.ts";
import { createRelayTransport, type SequencedEvent } from "./event_relay.ts";
import { populatePreV2Events } from "./fixtures/pre-v2-events.ts";
import { startHealthServer } from "./health_contract.ts";
import { type HerdrExecutor, worktreeBranch, type WorkReceipt, type WorktreePort } from "./herdr_executor.ts";
import { PolicyProvider } from "./policy_provider.ts";
import { readRuntimeRelease } from "./runtime_release.ts";

const actor = "10001";
const outsider = "10002";
const channel = "20001";
const designChannel = "20002";
const repoName = "fixture/alpha";
const designName = "fixture/dwbonk-design";
const secret = "ghp_onlyForVerticalFixture0123456789";
const privatePath = "/Users/fixture/private-file.md";
const sensitive = `${secret} ${privatePath}`;
const epoch = Date.parse("2026-06-02T12:00:00Z");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const writeJson = (path: string, payload: unknown) => writeFileSync(path, JSON.stringify(payload), { mode: 0o600 });

type ToolRequest = Pick<ToolCall, "name" | "arguments">;

function fakeModel() {
  const modelRef = { provider: "fixture", modelId: "vertical" };
  const baseUrl = "http://127.0.0.1";
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const history: string[] = [];
  const toolResults: { name: string; text: string; isError: boolean }[] = [];
  const requests = new Map<string, ToolRequest>([
    ["Start fixture work", { name: "dispatch_work_step", arguments: { intent: "Check the fixture" } }],
  ]);
  const state = { pause: undefined as Promise<void> | undefined, tryAgentTool: false };
  const stream: ProviderStreams["stream"] = (model, context) => {
    const last = context.messages.filter(message => message.role !== "system").at(-1);
    const prompt = last?.role === "user" && typeof last.content === "string" ? last.content : "";
    const request = requests.get(prompt) ?? (state.tryAgentTool && prompt.startsWith("只读分流：")
      ? requests.get("Start fixture work") : undefined);
    history.push(JSON.stringify(context.messages.filter(message => message.role === "user")));
    if (last?.role === "toolResult") {
      toolResults.push({ name: last.toolName, isError: last.isError,
        text: last.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n") });
    }
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
      content: request ? [{ type: "toolCall", id: `call_${history.length}`, ...request }]
        : [{ type: "text", text: "Fixture response" }],
      stopReason: request ? "toolUse" : "stop",
    };
    const response = createAssistantMessageEventStream();
    const deliver = () => {
      response.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
      if (request && message.content[0]?.type === "toolCall") {
        response.push({ type: "toolcall_end", contentIndex: 0, toolCall: message.content[0], partial: message });
      } else {
        response.push({ type: "text_end", contentIndex: 0, content: "Fixture response", partial: message });
      }
      response.push({ type: "done", reason: request ? "toolUse" : "stop", message });
    };
    if (state.pause && request) void state.pause.then(deliver);
    else deliver();
    return response;
  };
  const models = createModels();
  models.setProvider(createProvider({ id: modelRef.provider, name: "Vertical fixture", baseUrl, api: { stream, streamSimple: stream },
    auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture-model-key" } }) } },
    models: [{ id: modelRef.modelId, name: "Vertical fixture", api: "fixture", provider: modelRef.provider, baseUrl,
      input: ["text"], reasoning: false, cost, contextWindow: 128_000, maxTokens: 8_192 }] }));
  return { models, modelRef, history, state, requests, toolResults };
}

async function eventually(check: () => unknown) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.ok(check(), "expected asynchronous control-plane delivery");
}

const combatChannel = "20003";
const opsChannel = "20004";
const bucketRepoA = "owner/repo-a";
const bucketRepoB = "owner/repo-b";
const committedCode = "export const damage = 10;\n";

async function fixture(context: TestContext, options: { buckets?: boolean; at?: number; admin?: boolean } = {}) {
  const repositoryA = options.buckets ? bucketRepoA : repoName;
  const repositoryB = options.buckets ? bucketRepoB : designName;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "thin-vertical-")));
  const trusted = join(root, "trusted");
  const repoRoot = join(trusted, "alpha");
  const designRoot = join(trusted, "dwbonk-design");
  const worktreesRoot = join(trusted, "worktrees");
  const builtinConfigDir = join(root, "config");
  const instance = join(root, "instance");
  const instancePath = join(instance, "fixture.json");
  const registryPath = join(instance, "repo_registry.json");
  const stateDir = join(instance, "state");
  const shutdown = new AbortController();
  let store: ControlStore;
  let bus: EventBus;
  let memory: ConversationPort;
  let plane: ControlPlane;
  let executor: HerdrExecutor;
  let tick: Awaited<ReturnType<typeof openControlRuntime>>["tick"];
  let health: Awaited<ReturnType<typeof startHealthServer>> | undefined;
  const checks: string[] = [];
  const faults = { installation: false, inventory: false, sendWorker: false, sendDiscord: false, discordReady: true, relayDown: false, ackDown: false,
    onWorkerSend: undefined as ((text: string) => void) | undefined };
  let clock = options.at ?? epoch;
  const now = () => clock;
  context.after(async () => {
    shutdown.abort();
    await health?.close();
    await memory?.close();
    bus?.close();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const [directory, remote] of [[repoRoot, repositoryA], [designRoot, repositoryB]] as const) {
    mkdirSync(directory, { recursive: true });
    git(directory, "init", "-q", "-b", "main");
    if (options.buckets || options.admin) {
      writeFileSync(join(directory, "combat.ts"), committedCode);
      git(directory, "add", "combat.ts");
    }
    git(directory, "-c", "user.name=Vertical Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture baseline");
    git(directory, "remote", "add", "origin", `https://github.com/${remote}.git`);
  }
  mkdirSync(worktreesRoot);
  mkdirSync(join(builtinConfigDir, "workflows"), { recursive: true });
  mkdirSync(join(instance, "workflows"), { recursive: true, mode: 0o700 });
  writeJson(join(builtinConfigDir, "control-plane.json"), {
    version: 1, discordPresentation: { mode: "channel", timezone: "UTC", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 }, relayTransport: "sse",
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
  });
  const workflow = (repository: string, repoRoot: string, discordChannel: string, defaultRoute: "agent" | "notice") => ({
    version: 2, repository, repoRoot, baseBranch: "main", discordChannel, approval: { approverGroup: "owners", discord: true, github: true },
    serviceIdentity: { actorId: "fixture-bot", githubApp: "executor" }, routing: { defaultRoute },
  });
  const binding = (alias: string, role: "primary" | "topic") => ({ alias, role, triggerMode: "all_authorized", dailyCutoffHourLocal: 4 });
  if (options.buckets) {
    const { discordChannel: _, ...first } = workflow(repositoryA, repoRoot, "repo-a-main", "notice");
    const { discordChannel: __, ...second } = workflow(repositoryB, designRoot, "repo-b-main", "notice");
    writeJson(join(instance, "workflows", "alpha.json"), {
      ...first, discordChannels: [binding("repo-a-main", "primary"), binding("repo-a-combat", "topic")],
    });
    writeJson(join(instance, "workflows", "design.json"), { ...second, discordChannels: [binding("repo-b-main", "primary")] });
  } else {
    writeJson(join(instance, "workflows", "alpha.json"), workflow(repositoryA, repoRoot, "alpha", "agent"));
  }
  writeJson(instancePath, {
    ...(options.admin && { selfDeploy: { operatorGroup: "owners", repoPath: repoRoot, launchAgentLabel: "fixture.bot", helperLabel: "fixture.deploy" } }),
    version: 1, stateDir, trustedRoots: [trusted], githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
    approverGroups: { owners: { discordUserIds: [actor], githubUserIds: ["42"] } },
    relay: { baseUrl: "https://relay.example.test", consumerId: "fixture", secretRef: "env:FIXTURE_RELAY" },
    discord: { guildId: "10000", secretRef: "env:FIXTURE_DISCORD", ...(options.buckets ? {
      channelIds: { "repo-a-main": channel, "repo-a-combat": combatChannel, "repo-b-main": designChannel, "bot-ops": opsChannel },
      opsChannels: { "bot-ops": { operatorGroup: "owners", triggerMode: "all_authorized", dailyCutoffHourLocal: 4 } },
    } : { channelIds: { alpha: channel, design: designChannel } }) },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "fixture/vertical", secretRef: "env:FIXTURE_MAGPIE" }, web: {},
  });
  writeJson(registryPath, { repos: { alpha: { path: repoRoot } } });
  const policy = await PolicyProvider.create({ instancePath, registryPath, builtinConfigDir, now,
    env: { FIXTURE_RELAY: "vertical-relay-secret", FIXTURE_DISCORD: "vertical-discord-secret", FIXTURE_MAGPIE: "vertical-magpie-secret" } });
  const model = fakeModel();
  const sent: { address: string; text: string }[] = [];
  const terminals = new Map<string, { address: string; name: string; cwd: string; state: "live" | "finished"; status?: string; agent?: string }>();
  const commands: string[] = [];
  const launches: string[][] = [];
  const terminalCleanup: string[][] = [];
  const cleared: string[] = [];
  let nextTerminal = 0;
  const inventory = () => JSON.stringify({ terminals: [...terminals.values()] });
  const hcExec = async (args: readonly string[]) => {
    commands.push(args[0]!);
    switch (args[0]) {
      case "ls":
        assert.deepEqual(args, ["ls", "--all", "--json"]);
        if (faults.inventory) throw new Error("fixture inventory offline");
        return inventory();
      case "run": {
        launches.push([...args]);
        const address = `t${++nextTerminal}`;
        const cwd = args[args.indexOf("--cwd") + 1]!;
        assert.ok(cwd.startsWith(worktreesRoot + "/"));
        assert.ok(args.includes("--session"));
        terminals.set(address, { address, cwd, name: args[args.indexOf("--name") + 1]!, state: "live", status: "idle", agent: "pi" });
        return JSON.stringify({ address });
      }
      case "get": {
        assert.deepEqual(args, ["get", args[1], "--json"]);
        const terminal = terminals.get(args[1]!);
        assert.ok(terminal);
        return JSON.stringify({ ...terminal, status: terminal.state === "live" ? { app: "pi", state: "idle" } : null });
      }
      case "send":
        if (faults.sendWorker) throw new Error("fixture Herdr send offline");
        assert.equal(terminals.get(args[1]!)?.state, "live");
        sent.push({ address: args[1]!, text: args[2]! });
        faults.onWorkerSend?.(args[2]!);
        return "";
      case "kill": terminalCleanup.push([...args]); terminals.get(args[1]!)!.state = "finished"; return "";
      case "rm": terminalCleanup.push([...args]); terminals.delete(args[1]!); return "";
      default: throw new Error(`unexpected fixture hc: ${args[0]}`);
    }
  };
  // The injected runner creates actual Git worktrees, without invoking the host's Worktrunk configuration.
  const worktrees: WorktreePort = {
    path: (_repo, _base, id) => join(worktreesRoot, id),
    async ensure(repo, base, id, cwd) { git(repo, "worktree", "add", "-qb", worktreeBranch(id), cwd, base ?? "main"); },
    async cleanup(repo, _base, _id, cwd) {
      cleared.push(cwd);
      git(repo, "worktree", "remove", cwd);
      return { status: "removed" };
    },
  };
  const messages: { channelId: string; content: string; buttons?: APIButtonComponentWithCustomId[]; options?: Parameters<ControlDiscordPort["send"]>[2] }[] = [];
  const edits: { channelId: string; messageId: string; message: RenderedV2Message }[] = [];
  const threads: string[] = [];
  const discord: ControlDiscordPort = { opsChannelId: options.buckets ? opsChannel : channel,
    async startThread(_channelId, messageId) {
      threads.push(messageId);
      return { threadId: messageId };
    }, async edit(channelId, messageId, message) {
    assert.equal(message.kind, "v2");
    assertValidV2Message(message);
    edits.push({ channelId, messageId, message });
  }, async send(channelId, message, options) {
    if (faults.sendDiscord) throw new Error("fixture Discord delivery offline");
    if (message.kind === "text") messages.push({ channelId, content: message.content, options });
    else {
      assertValidV2Message(message);
      const buttons = message.components.flatMap(part => part.type === ComponentType.Container ? part.components.flatMap(row =>
        row.type === ComponentType.ActionRow ? row.components.filter((item): item is APIButtonComponentWithCustomId => item.type === ComponentType.Button && "custom_id" in item) : []) : []);
      messages.push({ channelId, content: message.previewText!, options, buttons });
    }
    return String(messages.length);
  } };
  const snapshot = () => ({ ok: true, ready: faults.discordReady, pid: process.pid, startedAt: epoch, release: readRuntimeRelease(),
    worksCount: store.listActiveWorks().length, gatesCount: store.listOpenGates().length,
    frictionsCount: Number(store.db.prepare("SELECT count(*) AS n FROM frictions").get()?.n), runtimeVersion: 3 });
  const queue: SequencedEvent[] = [];
  const acks: number[] = [];
  const comments = new Map<number, string>();
  let pullRequestHead: string | undefined;
  const httpRequests: string[] = [];
  let limited: 403 | 429 | undefined;
  const github: typeof fetch = async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    httpRequests.push(url.pathname);
    const [, , owner, repo, , resource, commentId] = url.pathname.split("/");
    const repository = `${owner}/${repo}`;
    assert.ok([repositoryA, repositoryB].includes(repository));
    const rootUrl = `${url.origin}/repos/${repository}`;
    if (!resource) return Response.json({ id: repository === repositoryA ? 31 : 32, full_name: repository });
    if (resource === "comments") {
      if (limited) return new Response(null, { status: limited, headers: { "retry-after": "60" } });
      return Response.json({ id: Number(commentId), issue_url: `${rootUrl}/issues/7`, user: { id: 99, login: "fixture-user" }, body: comments.get(Number(commentId)) });
    }
    if (url.pathname.endsWith("/issue-field-values")) return Response.json([]);
    if (url.pathname.endsWith("/timeline")) return Response.json([rootUrl, "https://api.github.com/repos/other/repo"].map((repository_url, i) =>
      ({ event: "cross-referenced", source: { issue: { number: 7 + i, repository_url, state: "open", draft: false,
        title: "Fixture pull request", updated_at: new Date(epoch).toISOString(), pull_request: { merged_at: null } } } })));
    if (resource === "243") return Response.json({ number: 243, state: "open", title: "Fixture ticket", labels: [], updated_at: new Date(epoch).toISOString() });
    assert.equal(resource, "7");
    if (url.pathname.endsWith("/pulls/7")) {
      assert.ok(pullRequestHead);
      return Response.json({ number: 7, state: "open", title: "Fixture pull request", body: "Fixes #243\nResolves #244", draft: false, merged: false, closed_at: null,
        head: { ref: pullRequestHead, sha: git(repoRoot, "rev-parse", "main") }, base: { ref: "main", repo: { id: 31 } },
        updated_at: new Date(now()).toISOString() });
    }
    return Response.json({ number: 7, state: "open", title: "Fixture discussion", labels: [], updated_at: new Date(epoch).toISOString() });
  };
  const relay = createRelayTransport(policy.current().relay.baseUrl, "fixture", "vertical-relay-secret", async (input, options) => {
    const url = new URL(String(input));
    assert.equal(new Headers(options?.headers).get("x-relay-consumer"), "fixture");
    if (faults.relayDown) return new Response(null, { status: 503 });
    if (url.pathname === "/v1/ack") {
      if (faults.ackDown) return new Response(null, { status: 503 });
      const sequence = JSON.parse(String(options?.body)).sequence;
      acks.push(sequence);
      return Response.json({ acknowledged: sequence });
    }
    assert.equal(url.pathname, "/v1/events");
    const after = Number(url.searchParams.get("after"));
    const events = queue.filter(event => event.sequence > after);
    return Response.json({ events, nextAfter: events.at(-1)?.sequence ?? after });
  });
  async function open() {
    store = new ControlStore(stateDir, { now, knownSecrets: () => policy.knownSecrets() });
    const runtime = await openControlRuntime({ store, policy, port: discord, hcExec, worktrees, snapshot, github, relay, shutdown,
      githubAppCheck: async (repo, app) => {
        checks.push(`${repo}:${app}`);
        return faults.installation ? { ok: false, reason: secret } : { ok: true, actorId: "fixture[bot]" };
      },
      discordReady: () => faults.discordReady, isSelfAuthor: () => false, models: model.models, model: model.modelRef, now,
      instructions: "Fixture control plane", report: (message, error) => { if (message !== "事件总线待处理 (event)" && !(faults.inventory && message === "控制面处理失败")) assert.fail(`${message}: ${String(error)}`); } });
    ({ executor, plane, memory, eventBus: bus, tick } = runtime);
  }

  await open();
  health = await startHealthServer({ getSnapshot: snapshot });
  const baseUrl = `http://${health.host}:${health.port}`;
  async function command(name: string, args = "", channelId = channel, userId = actor) { return plane.command(name, args, { channelId, userId }); }
  let messageSeq = 0;
  async function inbound(text: string, channelId = channel) {
    const messageId = `fixture-message-${++messageSeq}`;
    await plane.handleMessage({ channelId, messageId, userId: actor, text, bot: false });
    return messageId;
  }
  async function callTool(prompt: string, request: ToolRequest, channelId = channel) {
    const before = model.toolResults.length;
    model.requests.set(prompt, request);
    const messageId = await inbound(prompt, channelId);
    assert.equal(model.toolResults.length, before + 1);
    const result = model.toolResults[before]!;
    assert.equal(result.name, request.name);
    assert.equal(result.isError, false, result.text);
    return { result: JSON.parse(result.text), messageId };
  }
  async function start(intent: string, channelId = channel): Promise<WorkRecord> {
    const { result } = await callTool(intent, { name: "dispatch_work_step", arguments: { intent } }, channelId);
    assert.equal(result.outcome, "sent");
    return store.getWork(result.workId)!;
  }
  // Legacy gate reconciliation still handles work already created before step receipts existed.
  async function startLegacy(objective: string): Promise<WorkRecord> {
    const workId = `w_${"1".padStart(12, "0")}`;
    store.createWork({ workId, repo: repositoryA, channelId: channel, requesterId: actor, objective });
    assert.equal((await executor.start(workId)).outcome, "started");
    return store.getWork(workId)!;
  }
  function comment(repository: string, id: number, body: string, deliveryId = `delivery-${id}`, branch?: string, action = "created") {
    comments.set(id, body);
    const timestamp = new Date(now()).toISOString();
    if (branch) pullRequestHead = branch;
    queue.push({ sequence: queue.length + 1, deliveryId, repository: { id: repository === repositoryA ? 31 : 32, fullName: repository },
      object: { kind: branch ? "pull_request" : "issue", number: 7 },
      event: "issue_comment", action, actor: "fixture-user", commentId: id, updatedAt: timestamp, receivedAt: timestamp });
  }
  function issueEvent() {
    const timestamp = new Date(now()).toISOString();
    queue.push({ sequence: queue.length + 1, deliveryId: "issue-243", repository: { id: 31, fullName: repositoryA },
      object: { kind: "issue", number: 243 }, event: "issues", action: "opened", actor: "fixture-user", updatedAt: timestamp, receivedAt: timestamp });
  }
  async function consume() { await bus.pullOnce(0); await bus.processOnce(); }
  async function quiet() { clock += 25_000; await bus.processOnce(); }
  function receipt(work: WorkRecord, value: Omit<WorkReceipt, "version" | "workId">) {
    const path = work.receiptPath!;
    const step = work.currentStepSeq ? { version: 2, stepSeq: work.currentStepSeq } : { version: 1 };
    writeJson(path + ".tmp", { ...step, workId: work.workId, ...value });
    renameSync(path + ".tmp", path);
  }
  async function cli(command: string) {
    const hcPath = join(root, "hc");
    writeFileSync(join(root, "inventory.json"), inventory());
    writeFileSync(hcPath, '#!/bin/sh\ntest "$*" = "ls --all --json" || exit 1\nexec /bin/cat "${0%/*}/inventory.json"\n', { mode: 0o700 });
    const { stdout } = await promisify(execFile)(process.execPath,
      [fileURLToPath(new URL("./cli.ts", import.meta.url)), command, "--json", "--state-dir", stateDir, "--base-url", baseUrl],
      { env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, timeout: 5000 });
    return JSON.parse(stdout);
  }
  return { get store() { return store; }, get executor() { return executor; }, get plane() { return plane; }, policy, messages, threads, edits, sent, terminals, commands, cleared,
    launches, terminalCleanup, shutdown, acks, httpRequests, faults, checks, advance(ms: number) { clock += ms; }, setTime(at: number) { clock = at; },
    set limited(value: typeof limited) { limited = value; }, policyPath: registryPath, model, baseUrl, repoRoot, designRoot, worktreesRoot,
    tick: () => tick(), command, inbound, callTool, start, startLegacy, comment, issueEvent, consume, quiet, receipt, cli,
    async restart() { await memory.close(); bus.close(); store.close(); await open(); },
    addDesign() {
      writeJson(join(instance, "workflows", "design.json"), workflow(designName, designRoot, "design", "notice"));
      writeJson(registryPath, { repos: { alpha: { path: repoRoot }, "dwbonk-design": { path: designRoot } } });
    },
  };
}

function assertCurrentStep(f: Awaited<ReturnType<typeof fixture>>, work: WorkRecord) {
  const step = f.store.getWorkStep(work.workId, work.currentStepSeq)!;
  const context = readFileSync(step.contextPath, "utf8");
  for (const surface of [f.sent.at(-1)!.text, readFileSync(work.taskPath!, "utf8"), context.split("\n\n")[0]!]) {
    for (const term of [`workId=${work.workId}`, `stepSeq=${work.currentStepSeq}`, `contextPath=${step.contextPath}`,
      `receiptPath=${work.receiptPath}`, "read-only", "Do not overwrite", "Never reuse", "rename"]) assert.ok(surface.includes(term), term);
  }
}

test("vertical: an Issue timeline discovers an unseen same-repository PR with its current state", { timeout: 15_000 }, async context => {
  const f = await fixture(context, { buckets: true });
  f.issueEvent();
  await f.consume();
  assert.deepEqual(f.store.graph.describeGitHubObject(bucketRepoA, "issue", 243).pullRequests, [7]);
  assert.ok(f.messages.at(-1)!.content.includes("Issue #243 ← refs PR #7 (open)"));
  assert.doesNotMatch(f.messages.at(-1)!.content, /PR #8/);
});

test("vertical: independent review reports PR and Issue links and reclaims only its Git worktree", { timeout: 15_000 }, async context => {
  const f = await fixture(context, { buckets: true });
  const coding = await f.start("Code the change");
  const { result } = await f.callTool("Start a separate review", { name: "dispatch_work_step", arguments: { mode: "review", intent: "Review PR #7" } });
  const review = f.store.getWork(result.workId)!;
  assert.equal(review.mode, "review");
  assert.notEqual(review.worktreePath, coding.worktreePath);
  assert.notEqual(review.sessionPath, coding.sessionPath);
  assert.notEqual(git(review.worktreePath!, "branch", "--show-current"), coding.branchName);
  f.comment(bucketRepoA, 88, "Review requested", "pr-branch", coding.branchName!);
  await f.consume();
  const graph = f.store.graph.describeWorkContext(bucketRepoA, coding.workId);
  assert.ok(graph.lines.includes(`Work ${coding.workId} ↔ PR #7 (open) → fixes Issue #243`));
  assert.match(f.messages.at(-1)!.content, /PR #7 .*resolves Issue #244/);
  f.issueEvent();
  await f.consume();
  assert.ok(f.httpRequests.some(url => url.endsWith("/issues/243/timeline")));
  assert.deepEqual(f.store.db.prepare("SELECT from_id FROM object_links WHERE source='timeline'").all().map(r => r.from_id), ["7"]);
  assert.match(f.messages.at(-1)!.content, /Work .*PR #7 .*Issue #243/);
  writeJson(review.receiptPath!, { version: 3, workId: review.workId, stepSeq: 1, status: "completed", summary: "No findings",
    deliveryReadiness: "ready_to_close", pendingActions: [], linkedObjects: [{ kind: "pull_request", number: 7, relation: "reviews" }] });
  assert.equal((await f.executor.inspectOne(review.workId)).state, "idle_warm");
  assert.match(f.messages.at(-1)!.content, /Work .*PR #7 .*Issue #243/);
  const fleet = JSON.parse(await f.plane.inspect({ channelId: channel, userId: actor }));
  assert.equal(fleet.currentChannelLeaseWorkId, coding.workId);
  assert.match(fleet.works.find((w: WorkRecord) => w.mode === "review").links.join(" "), /PR #7 .*Issue #243/);
  await f.callTool("Close the review", { name: "close_work_lease", arguments: { work_id: review.workId, disposition: "done" } });
  assert.deepEqual(f.cleared, [review.worktreePath]);
  assert.equal(f.store.getWork(review.workId)?.status, "done");
  assert.equal(f.store.getWork(coding.workId)?.status, "running");
  assert.equal(git(coding.worktreePath!, "branch", "--show-current"), coding.branchName);
  assert.equal(f.terminals.get(coding.herdrAddress!)?.state, "live");
});

test("vertical: after restart close requires a work_id until only one auxiliary lease remains", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const coding = await f.start("Keep coding");
  const startAux = async (mode: "review" | "research") => {
    const { result } = await f.callTool(`Start ${mode}`, { name: "dispatch_work_step", arguments: { mode, intent: `Run ${mode}` } });
    const work = f.store.getWork(result.workId)!;
    f.receipt(work, { status: "completed", summary: "Finished inspection" });
    assert.equal((await f.executor.inspectOne(work.workId)).state, "idle_warm");
    return work;
  };
  const review = await startAux("review");
  const research = await startAux("research");
  await f.restart();
  const close = async (args = "") => {
    const plan = f.plane.planInteraction({ kind: "slash", name: "close", channelId: channel, userId: actor, args, stillCurrent: () => true });
    assert.ok(plan?.mode === "defer_reply" && plan.ephemeral);
    const result = await plan.run();
    assert.ok(result.action === "reply" && result.message.kind === "text");
    return result.message.content;
  };
  const choices = await close();
  for (const work of [coding, review, research]) {
    assert.ok(choices.includes(work.workId) && choices.includes(work.mode), choices);
    assert.equal(f.terminals.get(work.herdrAddress!)?.state, "live");
  }
  assert.deepEqual(f.cleared, []);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM lease_audit_log").get()?.n, 0);
  assert.equal(JSON.parse(await close(`work_id:${review.workId}`)).status, "done");
  assert.deepEqual(f.cleared, [review.worktreePath]);
  assert.equal(f.store.getWork(coding.workId)?.status, "running");
  assert.equal(JSON.parse(await close(`handoff work_id:${coding.workId}`)).status, "handed_off");
  const last = await f.callTool("Close the sole remaining research lease", { name: "close_work_lease", arguments: {} });
  assert.equal(last.result.workId, research.workId);
  assert.equal(last.result.status, "done");
  assert.deepEqual(f.cleared, [review.worktreePath, research.worktreePath]);
  assert.equal(f.terminals.get(coding.herdrAddress!)?.state, "live");
  assert.equal(git(coding.worktreePath!, "branch", "--show-current"), coding.branchName);
  assert.equal(await close(), "当前频道没有未结租约。");
});

test("vertical: a restarted agent burst waits for quiet and projects one triage with canonical receipts", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  f.comment(repoName, 101, "obsolete note");
  await f.consume();
  f.advance(20_000);
  f.comment(repoName, 101, "intermediate change", "edit-101a", undefined, "edited");
  await f.consume();
  f.comment(repoName, 101, "revised note", "edit-101b", undefined, "edited");
  f.comment(repoName, 102, "second note");
  await f.consume();
  await f.restart();
  f.advance(24_999);
  await f.consume();
  assert.equal(f.model.history.length, 0);
  f.advance(1);
  await f.consume();
  assert.equal(f.model.history.length, 1);
  assert.match(f.model.history[0]!, /revised note.*second note/s);
  assert.doesNotMatch(f.model.history[0]!, /obsolete note|intermediate change/);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0]!.content, /最新 2 条动态/);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM discord_deliveries JOIN event_inbox USING(event_id)").get()?.n, 4);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM github_agent_queue").get()?.n, 0);
  assert.deepEqual(f.store.listHandoffEventsAfter(channel).map(h => h.kind), ["github_digest"]);
});

test("vertical: notice edits survive a restart and only one compact observation reaches Pi", { timeout: 15_000 }, async context => {
  const f = await fixture(context, { buckets: true });
  f.comment(bucketRepoA, 91, "first note");
  await f.consume();
  await f.restart();
  f.advance(1000);
  f.comment(bucketRepoA, 91, "revised note", "edit-91", undefined, "edited");
  f.comment(bucketRepoA, 92, "second note");
  await f.consume();
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.edits.map(edit => edit.messageId), ["1", "1"]);
  assert.match(f.edits[1]!.message.previewText!, /最新 2 条动态.*revised note.*second note/s);
  assert.doesNotMatch(f.edits[1]!.message.previewText!, /first note/);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM discord_deliveries JOIN event_inbox USING(event_id)").get()?.n, 3);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM event_inbox WHERE json_extract(event,'$.commentBody') IS NOT NULL").get()?.n, 3);
  await f.inbound("Read digest");
  assert.match(f.model.history.at(-1)!, /GitHub 动态摘要/);
  assert.doesNotMatch(f.model.history.at(-1)!, /revised note|second note/);
});

test("vertical A: Discord tool authorization, Relay string work ID, gate and completion feedback, and CLI", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const inbound = (messageId: string, userId: string, text: string) => f.plane.handleMessage({ channelId: channel, messageId, userId, text, bot: false });
  const before = f.policy.current();
  await inbound("1", outsider, `Start fixture work ${sensitive}`);
  await inbound("2", outsider, `/reload ${sensitive}`);
  assert.equal(f.policy.current(), before);
  assert.equal(f.model.history.length, 0);
  assert.deepEqual(f.store.listWorks(), []);
  assert.equal(f.messages.length, 2);
  for (const message of f.messages) assert.match(message.content, /无权/);
  assert.doesNotMatch(JSON.stringify(f.messages), /ghp_onlyForVerticalFixture|private-file/);

  await inbound("3", actor, "Start fixture work");
  const [work] = f.store.listWorks();
  assert.ok(work);
  assert.equal(work.status, "running");
  assert.match(work.workId, /^w_[0-9a-f]{12}$/);
  assert.match(git(work.worktreePath!, "branch", "--show-current"), /^durable\/[a-f0-9]{12}$/);
  assert.equal(git(f.repoRoot, "branch", "--show-current"), "main");
  assert.ok(work.worktreePath!.startsWith(f.worktreesRoot + "/"));
  assert.match(readFileSync(work.taskPath!, "utf8"), /Check the fixture/);
  assertCurrentStep(f, work);

  f.comment(repoName, 1, `Please update ${work.workId} with this fixture feedback`);
  await f.consume();
  assert.equal(f.sent.length, 1);
  await f.quiet();
  await eventually(() => f.sent.length === 2);
  f.comment(repoName, 1, `Please update ${work.workId} with this fixture feedback`, "delivery-1");
  await f.consume();
  assert.deepEqual(f.acks, [1, 2]);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1]?.address, work.herdrAddress);
  assert.match(f.sent[1]!.text, /fixture feedback/);
  assert.deepEqual(JSON.parse(f.store.getEventCursor("fixture", "relay:cursor")!.cursorValue), { persisted: 2, acknowledged: 2 });
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM event_cursors WHERE source = 'github'").get()?.n, 1);

  f.receipt(work, { status: "blocked", summary: "Review needed", gate: { kind: "approval", title: "Review fixture",
    payload: `Confirm fixture containing ${sensitive}`, options: ["Approve", "Reject"] } });
  const blockedBytes = readFileSync(work.receiptPath!);
  assert.deepEqual((await f.executor.pollActive()).map(item => item.state), ["blocked"]);
  const [gate] = f.store.listOpenGates(work.workId);
  assert.ok(gate?.messageId);
  assert.equal(f.store.getWork(work.workId)?.status, "blocked");
  assert.match(gate.redactedPayload, /Confirm fixture containing/);
  assert.doesNotMatch(JSON.stringify(gate) + JSON.stringify(f.messages), /ghp_onlyForVerticalFixture|private-file/);
  const card = f.messages.find(message => message.buttons?.length);
  assert.equal(card?.channelId, channel);
  assert.match(card.content, /Review fixture/);
  assert.equal((await f.cli("status")).openGates, 1);
  assert.equal((await f.cli("gates")).gates[0].gate_id, gate.gateId);
  const audit = await f.cli("audit");
  assert.equal(audit.complete, true);
  assert.equal(audit.works[0].herdr, "live");
  assert.equal(audit.works[0].work_id, work.workId);
  const customId = card.buttons![0]!.custom_id;
  assert.match((await f.plane.onButton({ customId, userId: outsider, channelId: channel }))!, /无权/);
  const source = { userId: actor, channelId: channel, messageId: gate.messageId, stillCurrent: () => true };
  const modal = f.plane.planInteraction({ ...source, kind: "button", customId: card.buttons!.find(b => b.custom_id.startsWith("cpg:m:"))!.custom_id });
  assert.equal(modal?.mode, "modal");
  assertValidModal(modal.modal);
  const submission = f.plane.planInteraction({ ...source, kind: "submit", customId: modal.modal.custom_id, values: ["0"], note: "记录已复核" });
  assert.ok(submission?.mode === "defer_reply" && submission.ephemeral);
  const confirmation = await submission.run();
  assert.ok(confirmation.action === "reply" && confirmation.ephemeral && confirmation.message.kind === "text");
  assert.match(confirmation.message.content, /已通过.*记录已复核/);
  assert.equal(f.edits[0].messageId, gate.messageId);
  assert.match(f.edits[0].message.previewText!, /^### 已批准 · <@10001> 选择「Approve」\n.*说明「记录已复核」/s);
  const replay = f.plane.planInteraction({ ...source, kind: "button", customId });
  assert.equal(replay?.mode, "defer_update");
  const replayed = await replay.run();
  assert.ok(replayed.action === "update" && replayed.message.kind === "v2");
  assertValidV2Message(replayed.message);
  assert.deepEqual(replayed.message, f.edits[0].message);
  await eventually(() => f.store.getWork(work.workId)?.status === "running");
  assert.equal(f.store.getGate(gate.gateId)?.status, "approved");
  assert.equal(existsSync(work.receiptPath!), true, "the old receipt remains available for diagnostics");
  const resumed = f.store.getWork(work.workId)!;
  assert.equal(resumed.currentStepSeq, 2);
  assertCurrentStep(f, resumed);
  assert.ok(f.sent.at(-1)!.text.includes(resumed.taskPath!));
  const continuation = f.store.getWorkStep(work.workId, 2)!;
  assert.ok(readFileSync(resumed.taskPath!, "utf8").includes(continuation.contextPath!));
  assert.match(readFileSync(continuation.contextPath!, "utf8"), /已通过/);
  f.receipt(resumed, { status: "completed", summary: `Fixture complete ${sensitive}`, artifacts: ["fixture.md"] });
  assert.deepEqual((await f.executor.pollActive()).map(item => item.state), ["idle_warm"]);
  const completionNoticeCount = f.messages.length;
  assert.deepEqual((await f.executor.pollActive()).map(item => item.state), ["idle_warm"]);
  assert.equal(f.messages.length, completionNoticeCount, "polling again did not emit the completion twice");
  assert.deepEqual(readFileSync(work.receiptPath!), blockedBytes);
  assert.equal(f.sent.length, 3, "two step deliveries and one external comment");
  assert.match(f.messages.at(-1)!.content, /Fixture complete/);
  await inbound("4", actor, "What happened?");
  assert.match(f.model.history.at(-1)!, /\[控制面观察\].*Review fixture.*\[控制面观察\].*Fixture complete/);
  assert.doesNotMatch(JSON.stringify(f.messages) + f.model.history.at(-1), /ghp_onlyForVerticalFixture|private-file/);
  const closed = await f.callTool("Close the completed fixture", { name: "close_work_lease", arguments: { disposition: "done" } });
  assert.deepEqual(closed.result, { workId: work.workId, outcome: "committed_terminal", status: "done" });
  assert.equal(f.edits[1].messageId, String(completionNoticeCount));
  assert.match(f.edits[1].message.previewText!, /第 2 步 · 已完成.*Fixture complete.*fixture.md/s);
  assert.equal(JSON.stringify(f.edits[1].message.components).match(/"disabled":true/g)?.length, 2);
  assert.equal(JSON.stringify(f.edits[1].message.components).match(/"disabled":false/g)?.length, 2);
  assert.deepEqual(await f.executor.pollActive(), []);
  assert.equal((await f.cli("works")).works[0].status, "done");
  assert.equal((await f.cli("status")).activeWorks, 0);
  assert.deepEqual((await f.cli("frictions")).frictions, []);
  const health = await f.cli("health");
  assert.equal(health.ok, true);
  assert.equal(health.snapshot.worksCount, 0);
  const status = await fetch(`${f.baseUrl}/api/status`);
  assert.deepEqual(await status.json(), health.snapshot);
});

test("vertical: a durable reader and an explicitly opened gate thread survive restart with independent chat and lease", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  await f.inbound("Parent chatter only");
  const parent = await f.start("Check compatibility");
  f.receipt(parent, { status: "blocked", summary: "Current step progress", artifacts: ["report.md"], gate: {
    kind: "approval", title: "Choose format", payload: "Which format?", background: "Evidence\n```ts\n" + "😀".repeat(1800) + "\n```",
    recommendation: "Keep it", refs: ["https://github.com/owner/project/issues/4"], impact: `Parser behavior ${sensitive}`,
    options: [{ label: "Keep", decision: "approved", action: "Read both", tradeoff: "More code" }, "Reject"] } });
  await f.executor.pollActive();
  const [gate] = f.store.listOpenGates(parent.workId);
  const threadId = gate.messageId!;
  const original = f.messages.at(-1)!;
  for (const piece of ["Current step progress", "report.md", parent.branchName!, parent.objective, "Read both", "More code", "Keep it", "Parser behavior"]) {
    assert.ok(original.content.includes(piece), piece);
  }
  const interact = (customId: string, sourceEphemeral = false) => f.plane.planInteraction({ kind: "button", channelId: channel, userId: actor,
    messageId: threadId, customId, sourceEphemeral, stillCurrent: () => true });
  const readerId = original.buttons!.find(b => b.label === "查看完整背景")!.custom_id;
  const expandId = original.buttons!.find(b => b.label === "展开到子区")!.custom_id;
  assert.deepEqual(f.threads, []);
  f.advance(16 * 60_000);
  await f.restart();
  const read = interact(readerId);
  assert.ok(read?.mode === "defer_reply" && read.ephemeral);
  const page = await read.run();
  assert.ok(page.action === "reply" && page.ephemeral && page.message.kind === "v2");
  assert.match(page.message.previewText!, /完整背景 · 1 \/ 2.*Evidence/s);
  const next = interact(`cpr:gate:${gate.gateId}:2`, true);
  assert.equal(next?.mode, "defer_update");
  const second = await next.run();
  assert.ok(second.action === "update" && second.message.kind === "v2");
  assert.match(second.message.previewText!, /完整背景 · 2 \/ 2.*More code.*report.md/s);
  const expand = interact(expandId);
  assert.ok(expand?.mode === "defer_reply" && expand.ephemeral);
  const notices = await Promise.all([expand.run(), expand.run()]);
  for (const notice of notices) assert.ok(notice.action === "reply" && notice.ephemeral && notice.message.kind === "text" && notice.message.content.includes(`<#${threadId}>`));
  assert.deepEqual(f.threads, [threadId]);
  const chunks = f.messages.filter(m => m.channelId === threadId);
  assert.ok(chunks.length >= 3 && chunks.every(m => m.content.length <= 1950 && !m.buttons && m.content.isWellFormed()));
  assert.ok(chunks[0].content.includes(`https://discord.com/channels/10000/${channel}/${threadId}`));
  assert.doesNotMatch(JSON.stringify(chunks), /ghp_onlyForVerticalFixture|private-file/);
  assert.equal(f.store.getChannelThread(threadId)?.seededChunkCount, chunks.length);
  await f.restart();
  const again = interact(expandId);
  assert.equal(again?.mode, "defer_reply");
  await again.run();
  assert.deepEqual(f.threads, [threadId]);
  assert.equal(f.messages.filter(m => m.channelId === threadId).length, chunks.length);
  assert.match(await f.command("gate", gate.gateId + " 1", threadId), /其他频道/);
  assert.equal(f.store.getGate(gate.gateId)?.status, "open");
  const child = await f.start("Discuss an alternative", threadId);
  assert.equal(child.channelId, threadId);
  assert.equal(child.threadId, threadId);
  assert.equal(f.store.findUnsettledChannelLease(threadId)?.workId, child.workId);
  assert.equal(f.store.findUnsettledChannelLease(channel)?.workId, parent.workId);
  assert.notEqual(f.store.getActiveBucket(channel)?.bucketId, f.store.getActiveBucket(threadId)?.bucketId);
  assert.match(f.model.history.at(-1)!, /子区来源.*Check compatibility.*More code/);
  assert.doesNotMatch(f.model.history.at(-1)!, /Parent chatter only/);
  f.receipt(child, { status: "completed", summary: "Thread result" });
  await f.executor.pollActive();
  const childCard = f.messages.at(-1)!;
  assert.equal(childCard.channelId, threadId);
  assert.deepEqual(childCard.buttons?.map(b => b.label), ["关闭并回收", "移交人工", "查看完整摘要"]);
  const later = await f.start("Thread continuation", threadId);
  assert.equal(later.workId, child.workId);
  f.receipt(later, { status: "blocked", summary: "Thread decision context", gate: { kind: "approval", title: "Discuss?", payload: "Continue?" } });
  await f.executor.pollActive();
  const childGate = f.messages.at(-1)!;
  assert.equal(childGate.channelId, threadId);
  assert.match(childGate.content, /本步背景.*Thread decision context/s);
  assert.ok(childGate.buttons?.every(button => !button.custom_id.startsWith("cpt:")));
  await f.inbound("Parent again");
  assert.doesNotMatch(f.model.history.at(-1)!, /Thread result|Discuss an alternative|Thread decision context/);
});

test("vertical gate resume preserves blocked history and recovers a misplaced receipt once across restart", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const work = await f.start("Read the fixture before approval");
  const { workId } = work;
  writeJson(work.sessionPath!, { type: "session", version: 3, id: "fixture-session", cwd: work.worktreePath });
  f.receipt(work, { status: "blocked", summary: "Approval required", gate: { kind: "approval", title: "Continue?",
    payload: "Review fixture", options: ["Approve", "Reject"] } });
  assert.equal((await f.executor.inspectOne(workId)).state, "blocked");
  const first = f.store.getWorkStep(workId, 1)!;
  const gate = f.store.listOpenGates(workId)[0]!;
  assert.ok(gate.messageId);
  f.terminals.get(work.herdrAddress!)!.status = "done";
  assert.match(await f.plane.decideGate(gate.gateId, "Approve", "Reviewed", actor, channel), /已通过/);
  const resumed = f.store.getWork(workId)!;
  assert.equal(resumed.currentStepSeq, 2);
  assert.equal(resumed.herdrAddress, work.herdrAddress);
  assert.equal(resumed.piSessionId, "fixture-session");
  assertCurrentStep(f, resumed);
  assert.equal(f.edits.length, 1);
  assert.equal(f.edits[0]!.messageId, gate.messageId);
  const messageCount = f.messages.length;
  f.receipt(work, { status: "completed", summary: `Misplaced ${sensitive}` });
  const misplaced = readFileSync(work.receiptPath!);
  await Promise.all([f.executor.pollActive(), f.executor.inspectOne(workId)]);
  await f.restart();
  await f.executor.pollActive();
  assert.equal(f.store.getWork(workId)?.status, "running");
  assert.equal(f.store.getWork(workId)?.consumedStepSeq, 1);
  assert.equal(f.store.getWorkStep(workId, 2)?.deliveryState, "sent");
  assert.deepEqual(f.store.getWorkStep(workId, 1), first);
  assert.equal(first.outcomeStatus, "blocked");
  assert.deepEqual(f.store.listOpenGates(workId), []);
  assert.equal(f.messages.length, messageCount);
  assert.equal(f.sent.length, 3);
  assert.match(f.sent[2]!.text, /Receipt correction only.*stepSeq=2.*receipts\/step-2\.json/);
  assert.equal(f.store.listFrictions({ workId, kind: "manual_correction" }).length, 1);
  const diagnostic = await f.command("frictions");
  assert.match(diagnostic, /stepSeq=2.*receipts\/step-2\.json missing.*step-1\.json mutated=true/);
  assert.doesNotMatch(diagnostic, /Misplaced|ghp_onlyForVerticalFixture|private-file/);
  f.receipt(resumed, { status: "completed", summary: "Verified after approval" });
  await Promise.all([f.executor.pollActive(), f.executor.inspectOne(workId)]);
  assert.equal(f.store.getWork(workId)?.status, "idle_warm");
  assert.equal(f.store.getWork(workId)?.consumedStepSeq, 2);
  assert.equal(f.store.getRuntimeMeta(`receipt_watch:${workId}:2`), undefined);
  assert.deepEqual(f.store.getWorkStep(workId, 1), first);
  assert.deepEqual(readFileSync(work.receiptPath!), misplaced);
  assert.deepEqual(f.store.listHandoffEventsAfter(channel).map(event => [event.kind, event.stepSeq]),
    [["gate_opened", 1], ["gate_decided", 1], ["step_completed", 2]]);
  assert.equal(f.messages.length, messageCount + 1);
  assert.match(f.messages.at(-1)!.content, /第 2 步.*Verified after approval/s);
  assert.equal(f.launches.length, 1);
  assert.equal(f.sent.length, 3);
  assert.match(await f.command("close"), /committed_terminal/);
  assert.equal(f.store.getRuntimeMeta(`receipt_fp:${workId}`), undefined);
});

test("vertical B: restart preserves terminal state and handoff, dead workers use diagnostic fallback only", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const done = await f.start("Fixture completes");
  f.receipt(done, { status: "completed", summary: "Finished" });
  assert.equal((await f.executor.pollActive())[0]?.state, "idle_warm");
  assert.match(await f.command("close"), /committed_terminal/);
  const initialCalls = f.commands.length;
  await f.restart();
  assert.deepEqual(await f.executor.pollActive(), []);
  assert.equal(f.commands.length, initialCalls);
  const initialSends = f.sent.length;
  f.comment(repoName, 1, `Late follow-up for ${done.workId}`);
  await f.consume();
  await f.quiet();
  assert.equal(f.store.getWork(done.workId)?.status, "done");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM event_cursors WHERE source = 'github'").get()?.n, 1);
  assert.equal(f.sent.length, initialSends);
  assert.deepEqual(await f.executor.pollActive(), []);

  const handed = await f.start("Fixture requires takeover");
  const beforeHandoffCleanup = f.terminalCleanup.length;
  const beforeHandoffWorktrees = f.cleared.length;
  assert.match(await f.command("close", "handoff"), /committed_terminal/);
  assert.equal(f.store.getWork(handed.workId)?.status, "handed_off");
  assert.equal(f.store.listFrictions({ workId: handed.workId })[0]?.kind, "forced_handoff");
  assert.equal(f.terminals.get(handed.herdrAddress!)?.state, "live");
  assert.equal(git(handed.worktreePath!, "branch", "--show-current"), handed.branchName);
  assert.equal(f.cleared.length, beforeHandoffWorktrees);
  assert.equal(f.terminalCleanup.length, beforeHandoffCleanup);

  const dead = await f.start("Fixture worker exits early");
  writeFileSync(dead.sessionPath!, JSON.stringify({ message: { role: "assistant", content: `Claimed completion ${sensitive}` } }) + "\n");
  assert.equal((await f.executor.pollActive())[0]?.state, "running", "session text alone cannot settle a live worker");
  f.terminals.get(dead.herdrAddress!)!.state = "finished";
  assert.equal((await f.executor.pollActive())[0]?.state, "failed");
  assert.equal(f.store.getWork(dead.workId)?.errorReason, "herdr_dead");
  const [friction] = f.store.listFrictions({ workId: dead.workId, kind: "herdr_dead" });
  assert.match(friction!.detailsJson!, /Claimed completion/);
  assert.doesNotMatch(friction!.detailsJson!, /ghp_onlyForVerticalFixture|private-file/);
  assert.deepEqual(await f.executor.pollActive(), []);
});

test("vertical C: hot-reload adds a repo and live Discord and GitHub routing, and rejects invalid configuration atomically", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const startsBeforeReload = f.launches.length;
  await f.inbound("Before reload", designChannel);
  assert.match(f.messages.at(-1)!.content, /无权/);
  assert.equal(f.launches.length, startsBeforeReload);
  f.addDesign();
  assert.match(await f.command("reload", ""), /已重载配置/);
  const valid = f.policy.current();
  assert.equal(valid.repos.get(designName)?.source, "workflow+registry");
  const work = await f.start("Design repository work", designChannel);
  assert.equal(work.repo, designName);
  f.comment(designName, 1, `Design update for ${work.workId}`);
  await f.consume();
  await eventually(() => f.sent.length === 2);
  assert.equal(f.sent[1]?.address, work.herdrAddress);
  assert.equal(f.messages.at(-1)?.channelId, designChannel);
  assert.match(f.messages.at(-1)!.content, /Design update/);

  writeJson(f.policyPath, { repos: { invalid: { path: `relative ${sensitive}` } } });
  const denial = await f.command("reload", "");
  assert.match(denial, /沿用上一次有效配置/);
  assert.doesNotMatch(denial, /ghp_onlyForVerticalFixture|private-file/);
  assert.equal(f.policy.current(), valid);
  f.comment(designName, 2, `Design still routed for ${work.workId}`);
  await f.consume();
  await eventually(() => f.sent.length === 3);
  assert.match(f.sent[2]!.text, /Design still routed/);
});

test("vertical D: Watchdog redacts and deduplicates alerts and GitHub 403/429 defer Relay processing", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const work = await f.start("Observe stalled work");
  f.store.recordEffect({ effectId: "fixture-unknown", workId: work.workId, kind: `fixture ${sensitive}` });
  f.store.markEffectUnknown("fixture-unknown");
  // A successful idle pull keeps Relay contact fresh, like the production event loop would.
  await f.consume();
  f.advance(61 * 60_000);
  await f.consume();
  assert.deepEqual((await f.tick()).map(item => item.kind).sort(), ["unknown_effect", "work_timeout"]);
  assert.deepEqual(await f.tick(), []);
  assert.deepEqual(f.store.listFrictions().map(item => item.kind).sort(), ["unknown_effect", "work_timeout"]);
  const alerts = f.messages.filter(message => message.content.includes("控制面巡检"));
  assert.deepEqual(alerts.map(message => message.channelId), [channel, channel]);
  assert.doesNotMatch(JSON.stringify(alerts), /ghp_onlyForVerticalFixture|private-file/);
  assert.equal(f.store.getWork(work.workId)?.status, "running");

  for (const status of [403, 429] as const) {
    f.limited = status;
    f.comment(repoName, status, `GitHub resumed ${work.workId}`);
    await f.consume();
    const requests = f.httpRequests.length;
    const sends = f.sent.length;
    f.limited = undefined;
    await f.consume();
    assert.equal(f.httpRequests.length, requests);
    assert.equal(f.sent.length, sends);
    f.advance(61_000);
    await f.consume();
    await f.quiet();
    await eventually(() => f.sent.length === sends + 1);
    assert.match(f.sent.at(-1)!.text, /GitHub resumed/);
  }
});

test("vertical: live Git ahead state overrides a ready receipt and requires a private confirmation", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const work = await f.start("Prepare ahead commit");
  const path = work.worktreePath!;
  git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "local change");
  writeJson(work.receiptPath!, { version: 3, workId: work.workId, stepSeq: 1, status: "completed", summary: "Claimed ready",
    deliveryReadiness: "ready_to_close", pendingActions: [] });
  assert.equal((await f.executor.inspectOne(work.workId)).state, "idle_warm");
  assert.match(f.messages.at(-1)!.content, /待继续交付.*领先基线 1 个提交/s);
  assert.ok(!f.messages.at(-1)!.buttons?.some(button => button.custom_id.startsWith("cpw:close:")));
  const by = { channelId: channel, userId: actor, stillCurrent: () => true };
  const slash = f.plane.planInteraction({ ...by, kind: "slash", name: "close", args: "" });
  assert.ok(slash?.mode === "defer_reply" && slash.ephemeral);
  const result = await slash.run();
  assert.ok(result.action === "reply" && result.message.kind === "v2");
  assertValidV2Message(result.message);
  assert.match(JSON.stringify(result.message), /保留现场并移交.*确认放弃交付并停止/);
  assert.equal(f.store.getWork(work.workId)?.status, "idle_warm");
  assert.equal(f.terminalCleanup.length, 0);
  const old = f.plane.planInteraction({ ...by, kind: "button", messageId: f.store.getWork(work.workId)!.lastCardMessageId!,
    customId: `cpw:close:${work.workId}:1` });
  assert.ok(old?.mode === "defer_update");
  const followup = await old.run();
  assert.ok(followup.action === "reply" && followup.ephemeral && followup.message.kind === "v2");
  const container = result.message.components[0]!;
  assert.ok(container.type === ComponentType.Container);
  const row = container.components.at(-1)!;
  assert.ok(row.type === ComponentType.ActionRow);
  const discard = row.components[1]!;
  assert.ok("custom_id" in discard);
  const confirm = (sourceEphemeral: boolean) => f.plane.planInteraction({ ...by, kind: "button", customId: discard.custom_id, messageId: "private", sourceEphemeral });
  const invalid = confirm(false);
  assert.ok(invalid?.mode === "defer_update");
  assert.equal((await invalid.run()).action, "reply");
  assert.equal(f.store.getWork(work.workId)?.status, "idle_warm");
  const confirmed = confirm(true);
  assert.ok(confirmed?.mode === "defer_update");
  assert.equal((await confirmed.run()).action, "update");
  assert.equal(f.store.getWork(work.workId)?.status, "stopped");
  assert.equal(f.terminals.size, 0);
  assert.equal(git(path, "log", "-1", "--format=%s"), "local change");
  assert.deepEqual(f.store.db.prepare("SELECT * FROM lease_audit_log ORDER BY audit_id").all().map(row =>
    [row.actor_id, row.trigger_source, row.action, row.worktree_state]), [[actor, "slash_command", "blocked", "dirty_or_ahead"],
    [actor, "button", "blocked", "dirty_or_ahead"], [actor, "button", "discard", "dirty_or_ahead"]]);
});

test("vertical: text stop and close update the latest receipt in place and keep the command reply", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  for (const [command, status, label] of [["close", "done", "已完成"], ["stop", "stopped", "已停止"], ["close handoff", "handed_off", "已移交人工"]]) {
    const work = await f.start(`Prepare ${command}`);
    f.receipt(work, { status: "completed", summary: "Ready for review", artifacts: ["docs/check.md"] });
    assert.equal((await f.executor.inspectOne(work.workId)).state, "idle_warm");
    const receiptId = f.store.getWork(work.workId)!.lastCardMessageId;
    assert.ok(receiptId);
    const before = f.messages.length;
    const replyTo = await f.inbound(`/${command}${command === "stop" ? ` ${work.workId}` : ""}`);
    assert.equal(f.messages.length, before + 1);
    assert.equal(f.messages.at(-1)!.options?.replyTo, replyTo);
    assert.deepEqual(JSON.parse(f.messages.at(-1)!.content), { workId: work.workId, outcome: "committed_terminal", status });
    const edit = f.edits.at(-1)!;
    assert.equal(edit.messageId, receiptId);
    assert.equal(edit.channelId, channel);
    assert.ok(edit.message.previewText!.includes(label));
    assert.match(edit.message.previewText!, /Ready for review.*docs\/check.md/s);
    assert.equal(JSON.stringify(edit.message.components).match(/"disabled":true/g)?.length, 2);
  }
  assert.equal(f.edits.length, 3);
});

test("vertical: an approved gate survives failed delivery and restart, keeps custom options and resumes once", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const work = await f.startLegacy("Preserve the pending decision");
  const options = [{ label: "Ship the compatibility patch", decision: "approved" }, "Hold for input",
    { label: "Ship the alternative", decision: "approved" }] as const;
  f.receipt(work, { status: "blocked", summary: "Need a decision", gate: { kind: "approval", title: "Custom gate", payload: "Custom payload", options } });
  await f.executor.pollActive();
  const [gate] = f.store.listOpenGates(work.workId);
  assert.deepEqual(gate?.options, options);
  const card = f.messages.find(message => message.buttons?.length);
  assert.deepEqual(card?.buttons?.map(item => item.label), ["批准 · Ship the compatibility patch", "拒绝 · Hold for input", "批准 · Ship the alternative", "附说明裁决…", "查看完整背景", "展开到子区"]);
  assert.match(await f.command("gate", `${gate!.gateId} reejct`), /选项无效/);
  assert.match(await f.command("gate", `${gate!.gateId} approve`), /选项无效/);
  assert.equal(f.store.getGate(gate!.gateId)?.status, "open");
  assert.equal(f.store.getPendingResume(work.workId), null);
  f.faults.sendWorker = true;
  assert.match((await f.plane.onButton({ customId: card!.buttons![0]!.custom_id, userId: actor, channelId: channel }))!, /回送待确认/);
  assert.equal(f.store.getGate(gate!.gateId)?.status, "approved");
  assert.equal(f.store.getGate(gate!.gateId)?.decisionOption, options[0].label);
  assert.match(await f.command("gate", `${gate!.gateId} Ship the alternative`), /已被处理/);
  assert.equal(f.store.getWork(work.workId)?.status, "blocked");
  assert.equal(f.store.getPendingResume(work.workId)?.gateId, gate!.gateId);
  assert.ok(existsSync(work.receiptPath!));
  await f.restart();
  await f.executor.pollActive();
  assert.equal(f.store.getPendingResume(work.workId)?.gateId, gate!.gateId);
  assert.equal(f.messages.filter(item => item.buttons?.length).length, 1);
  f.faults.sendWorker = false;
  assert.equal((await f.executor.pollActive())[0]?.state, "running");
  assert.equal(f.store.getPendingResume(work.workId), null);
  assert.equal(existsSync(work.receiptPath!), true, "the old receipt remains available for diagnostics");
  assert.match(f.sent.at(-1)!.text, /Ship the compatibility patch/);
  await f.executor.pollActive();
  assert.equal(f.sent.length, 2);
});

test("vertical: resume preserves a completion receipt written during delivery of a legacy gate decision", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const work = await f.startLegacy("Complete concurrent receipt");
  f.receipt(work, { status: "blocked", summary: "Waiting", gate: { kind: "approval", title: "Legacy gate", payload: "fixture" } });
  await f.executor.pollActive();
  const [gate] = f.store.listOpenGates(work.workId);
  f.store.db.prepare("UPDATE gates SET context_ref = ? WHERE gate_id = ?").run(work.receiptPath, gate!.gateId);
  f.faults.onWorkerSend = () => f.receipt(work, { status: "completed", summary: "New receipt during send" });
  assert.match(await f.command("gate", `${gate!.gateId} approve`), /已通过/);
  await f.restart();
  assert.equal((await f.executor.pollActive())[0]?.state, "done");
  assert.equal(f.store.getWork(work.workId)?.summary, "New receipt during send");
  assert.equal(f.store.listOpenGates(work.workId).length, 0);
  assert.equal(f.sent.length, 2);
});

test("vertical: a failed Discord notice remains pending across restart without repeating its successful worker delivery", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  f.addDesign();
  await f.command("reload");
  const work = await f.start("Design notice", designChannel);
  f.faults.sendDiscord = true;
  f.comment(designName, 1, `External reply about ${work.workId}`);
  await f.consume();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1]!.text, /^\[UNTRUSTED GITHUB DATA[^\n]*\n".*External reply.*"\n\[\/UNTRUSTED GITHUB DATA\]$/);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM event_cursors WHERE source = 'github'").get()?.n, 0);
  assert.equal(f.store.db.prepare("SELECT status FROM event_inbox").get()?.status, "pending");
  await f.restart();
  f.faults.sendDiscord = false;
  f.advance(120_000);
  await f.consume();
  assert.equal(f.sent.length, 2);
  assert.match(f.messages.at(-1)!.content, /External reply/);
  assert.equal(f.store.db.prepare("SELECT status FROM event_inbox").get()?.status, "processed");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM event_cursors WHERE source = 'github'").get()?.n, 1);
});

test("vertical: legacy ops handoffs survive the 04:00 rollover when their source bucket belongs to the channel", { timeout: 15_000 }, async context => {
  const f = await fixture(context, { buckets: true, at: new Date(2026, 5, 3, 3, 59).getTime() });
  const bucketDate = "2026-06-02";
  const formerRepo = f.store.ensureActiveBucket({ channelId: opsChannel, repo: bucketRepoA, bucketDate }).bucket;
  const ops = f.store.ensureActiveBucket({ channelId: opsChannel, repo: null, bucketDate }).bucket;
  const foreign = f.store.ensureActiveBucket({ channelId: "other-ops", repo: null, bucketDate }).bucket;
  for (const [bucket, notice] of [[formerRepo, "Legacy repo notice"], [ops, "Legacy ops notice"], [foreign, "Legacy foreign notice"]] as const) {
    f.store.appendHandoffEvent({ channelId: opsChannel, repo: bucketRepoA, kind: "late_github_event",
      payload: { bucketId: bucket.bucketId, deliveryId: `fixture:${notice}`, notice } });
  }
  f.advance(120_000);
  await f.restart();
  await f.inbound("Read prior ops observations", opsChannel);
  assert.equal(f.store.getActiveBucket(opsChannel)?.prevBucketId, ops.bucketId);
  const history = f.model.history.at(-1)!;
  assert.match(history, /Legacy ops notice/);
  assert.doesNotMatch(history, /Legacy (repo|foreign) notice/);
});

for (const [route, legacyPlan] of [["agent", false], ["notice", false], ["agent", true]] as const) {
  test(`vertical: GitHub ${route} retry across 04:00 reuses its original handoff and triage${legacyPlan ? " with a bucket-keyed plan" : ""}`,
    { timeout: 15_000 }, async context => {
    const f = await fixture(context, { buckets: true, at: new Date(2026, 5, 3, 3, 59).getTime() });
    const delivery = { id: `overnight-${route}`, repository: bucketRepoA, type: "IssueCommentEvent" as const,
      url: "https://github.com/owner/repo-a/issues/7", commentBody: `Overnight ${route} fixture`, route };
    f.faults.sendDiscord = true;
    await assert.rejects(f.plane.onGitHubEvent(delivery), /fixture Discord delivery offline/);
    f.faults.sendDiscord = false;
    const first = f.store.getActiveBucket(channel)!;
    assert.equal(first.bucketDate, "2026-06-02");
    if (legacyPlan) {
      const deliveryId = `${delivery.repository}:${delivery.type}:${delivery.id}`;
      f.store.setRuntimeMeta(`github_delivery:${deliveryId}`, { workers: [], channelId: channel,
        delivered: [`handoff:${channel}:${first.bucketId}`] });
    }
    await f.inbound("Read before 04:00");
    assert.match(f.model.history.at(-1)!, /控制面观察.*Overnight/);

    f.advance(120_000);
    await f.restart();
    await f.inbound("Open the new bucket after 04:00");
    assert.equal(f.store.getActiveBucket(channel)?.bucketDate, "2026-06-03");
    await f.plane.onGitHubEvent(delivery);
    await f.inbound("Read after retry");
    const handoffs = f.store.listHandoffEventsAfter(channel).filter(event => event.kind === "late_github_event");
    const observations = f.model.history.flatMap(history => (JSON.parse(history) as { content: string }[])
      .filter(({ content }) => typeof content === "string" && content.startsWith("[控制面观察]") && content.includes(`Overnight ${route} fixture`)));
    const triage = f.model.history.filter(history => /只读分流：.*Overnight/.test(history));
    assert.deepEqual({ handoffs: handoffs.length, observations: observations.length, triage: triage.length },
      { handoffs: 1, observations: 1, triage: route === "agent" ? 1 : 0 });
    assert.equal(JSON.parse(handoffs[0]!.payloadRedacted).bucketId, first.bucketId);
  });
}

test("vertical: passive observations preserve in-flight operator identity and agent triage cannot start work", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const gate = Promise.withResolvers<void>();
  f.model.state.pause = gate.promise;
  const ask = f.plane.handleMessage({ channelId: channel, userId: actor, messageId: "inflight", text: "Start fixture work", bot: false });
  try {
    await eventually(() => f.model.history.length > 0);
    f.store.appendHandoffEvent({ channelId: channel, repo: repoName, kind: "late_github_event",
      payload: { notice: "A concurrent passive note" } });
  } finally { gate.resolve(); }
  await ask;
  assert.equal(f.store.listActiveWorks().length, 1, "the operator's tool remained authorized after the observation");
  f.model.state.pause = undefined;
  f.model.state.tryAgentTool = true;
  f.comment(repoName, 1, "Unowned comment attempts to start another work");
  await f.consume();
  await f.quiet();
  assert.match(f.model.history.at(-1)!, /只读分流.*Unowned comment/);
  assert.equal(f.model.toolResults.at(-1)?.name, "dispatch_work_step");
  assert.equal(f.model.toolResults.at(-1)?.isError, true);
  await f.inbound("Read the passive note");
  assert.match(f.model.history.at(-1)!, /A concurrent passive note/);
  assert.equal(f.store.listActiveWorks().length, 1, "the system actor's write tool was denied");
  assert.equal(f.store.db.prepare("SELECT status FROM event_inbox").get()?.status, "processed");
});

test("vertical: readiness and runtime operation errors recover after Discord and Herdr reconnect", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  await f.tick(); // Observe initial readiness before simulating a runtime disconnect.
  f.faults.discordReady = false;
  f.faults.inventory = true;
  for (let attempt = 0; attempt < 3; attempt++) await f.plane.inspect();
  assert.deepEqual((await f.tick()).map(item => item.kind).sort(), ["discord_not_ready", "repeated_errors"]);
  f.faults.discordReady = true;
  f.faults.inventory = false;
  await f.plane.inspect();
  assert.deepEqual(await f.tick(), []);
  f.faults.discordReady = false;
  assert.deepEqual((await f.tick()).map(item => item.kind), ["discord_not_ready"]);
});

test("vertical D: a populated v1 and v2 ledger migrates twice and keeps the cursor and v2 work", context => {
  const stateDir = mkdtempSync(join(tmpdir(), "thin-vertical-upgrade-"));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const path = join(stateDir, "events.sqlite3");
  populatePreV2Events(path);
  {
    using db = new DatabaseSync(path);
    db.exec(`CREATE TABLE v2_work_index (work_id TEXT PRIMARY KEY, repository TEXT NOT NULL, target TEXT,
      discord_scope_id TEXT NOT NULL, disposition TEXT) STRICT;
      INSERT INTO v2_work_index VALUES ('w_legacy', 'fixture/alpha', 'issue#7', '20001', 'handed_off');`);
  }
  for (const attempt of [1, 2]) {
    const store = new ControlStore(stateDir);
    try {
      assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), [], `open ${attempt}`);
      assert.equal(store.getWork("w_legacy")?.status, "handed_off");
      assert.equal(store.getWork("w_legacy")?.channelId, channel);
      assert.deepEqual(JSON.parse(store.getLatestCursor("fixture")!.cursorValue), { persisted: 7, acknowledged: 5 });
      assert.equal(store.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'transactions'").get(), undefined);
    } finally { store.close(); }
  }
});


test("vertical: a new blocked receipt supersedes an unconfirmed old resume after restart", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const work = await f.startLegacy("Check two consecutive gates");
  f.receipt(work, { status: "blocked", summary: "First decision", gate: { kind: "approval", title: "First gate", payload: "fixture" } });
  await f.executor.pollActive();
  const [first] = f.store.listOpenGates(work.workId);
  f.faults.onWorkerSend = () => {
    f.receipt(work, { status: "blocked", summary: "Second decision", gate: { kind: "approval", title: "Second gate", payload: "fixture" } });
    throw new Error("delivery accepted but response lost");
  };
  assert.match(await f.command("gate", `${first!.gateId} approve`), /回送待确认/);
  assert.equal(f.store.getPendingResume(work.workId)?.gateId, first!.gateId);
  assert.equal(f.sent.length, 2);
  await f.restart();
  f.faults.onWorkerSend = undefined;
  assert.equal((await f.executor.pollActive())[0]?.state, "blocked");
  assert.equal(f.store.getPendingResume(work.workId), null);
  const [second] = f.store.listOpenGates(work.workId);
  assert.notEqual(first!.gateId, second?.gateId);
  assert.equal(second?.title, "Second gate");
  assert.equal(f.store.getGate(first!.gateId)?.status, "approved");
  assert.equal(f.sent.length, 2, "the stale first decision was not sent to the second gate");
});

test("vertical: workflow creation preserves a workflowless channel and lease, rechecks installation at confirmation and only publishes an approved preview", { timeout: 15_000 }, async context => {
  const f = await fixture(context, { admin: true });
  const by = { channelId: channel, userId: actor, stillCurrent: () => true };
  writeJson(f.policyPath, { repos: { alpha: { path: f.repoRoot }, design: { path: f.designRoot } } });
  assert.ok((await f.policy.reload("managed")).ok);
  const preview = async (bind = false) => {
    const plan = f.plane.planInteraction({ ...by, kind: "slash_subcommand", name: bind ? "channel" : "workflow", subcommand: bind ? "bind-repo" : "create",
      options: bind ? { repo: "design", channel: designChannel } : { repo: "design", github_app: "executor" } });
    assert.ok(plan?.mode === "defer_reply" && plan.ephemeral);
    const response = await plan.run();
    assert.ok(response.action === "reply" && response.message.kind === "v2");
    const json = JSON.stringify(response.message);
    assert.ok(!json.includes(f.designRoot) && !json.includes(secret));
    const id = json.match(/cfg:confirm:[a-f0-9]{12}/)?.[0];
    assert.ok(id, json);
    return id;
  };
  const confirm = async (customId: string) => {
    const plan = f.plane.planInteraction({ ...by, kind: "button", messageId: "500", sourceEphemeral: true, customId });
    assert.ok(plan?.mode === "defer_update");
    return plan.run();
  };
  assert.equal((await confirm(await preview(true))).action, "update");
  const bound = f.policy.resolveChannelBinding(designChannel);
  assert.equal(f.policy.resolveRepoForChannel(designChannel)?.configRevision, null);
  await f.inbound("workflowless chat", designChannel);
  assert.equal(f.store.getActiveBucket(designChannel)?.repo, designName);
  assert.ok(f.policy.canReadRepoInChannel(actor, channel, designName));
  for (const channelId of [channel, designChannel]) {
    const { result } = await f.callTool("read workflowless fixture " + channelId, { name: "read_repo_at_ref",
      arguments: { mode: "file", target: "combat.ts", ...(channelId === channel && { repo: designName }) } }, channelId);
    assert.equal(result.output, committedCode);
    assert.equal(result.ref, "HEAD");
  }
  assert.equal(f.launches.length, 0);
  const lease = await f.start("workflowless coding lease", designChannel);
  assert.equal(lease.repo, designName);
  const first = await preview();
  f.faults.installation = true;
  const failed = await confirm(first);
  assert.ok(failed.action === "reply" && failed.ephemeral && failed.message.kind === "v2");
  assert.match(failed.message.previewText!, /安装/);
  assert.ok(!JSON.stringify(failed).includes(secret));
  assert.deepEqual(f.policy.resolveChannelBinding(designChannel), bound);
  assert.equal(f.policy.resolveRepoForChannel(designChannel)?.configRevision, null);
  f.faults.installation = false;
  const expired = await preview();
  f.advance(300_000);
  assert.match(JSON.stringify(await confirm(expired)), /过期/);
  assert.deepEqual(f.policy.resolveChannelBinding(designChannel), bound);
  assert.equal(f.policy.resolveRepoForChannel(designChannel)?.configRevision, null);
  const applied = await confirm(await preview());
  assert.equal(applied.action, "update");
  assert.deepEqual(f.checks, Array(5).fill(`${designName}:executor`));
  assert.equal(f.policy.resolveRepoForChannel(designChannel)?.serviceIdentity?.actorId, "fixture[bot]");
  assert.equal(f.policy.resolveRepoForChannel(designChannel)?.source, "workflow+registry");
  assert.deepEqual(f.policy.resolveChannelBinding(designChannel), bound);
  assert.equal(f.store.getWork(lease.workId)?.channelId, designChannel);
  await f.inbound("hello new workflow", designChannel);
  assert.equal(f.store.getActiveBucket(designChannel)?.repo, designName);
});

test("vertical: native admin preview, primary-safe topic rebind and routing modal reload isolate same-day chat", { timeout: 15_000 }, async context => {
  const f = await fixture(context, { buckets: true, admin: true });
  const gateway = Object.assign(new EventEmitter(), { user: { id: "10003" } });
  const errors: unknown[] = [];
  const drain = listenDiscord(gateway as unknown as Pick<Client, "on" | "user">, {
    guildId: "10000", shutdown: f.shutdown, controlPlane: f.plane, policy: f.policy, onError: error => errors.push(error),
  });
  const cards: string[] = [];
  const common = { inGuild: () => true, guildId: "10000", channelId: opsChannel, user: { id: actor },
    isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => false,
    deferReply: async (options: unknown) => assert.deepEqual(options, { flags: MessageFlags.Ephemeral }), deferUpdate: async () => {},
    editReply: async (message: RenderedV2Message) => { assertValidV2Message(message); cards.push(JSON.stringify(message.components)); },
    showModal: async (modal: Parameters<typeof assertValidModal>[0]) => { assertValidModal(modal); cards.push(JSON.stringify(modal)); } };
  const emit = async (event: object) => {
    gateway.emit(Events.InteractionCreate, { ...common, ...event });
    await drain();
    assert.deepEqual(errors, []);
    assert.ok(cards.length);
    const result = cards.shift()!;
    assert.ok(!result.includes(secret));
    return result;
  };
  const slash = (commandName: string, name: string, options: object[]) => emit({ commandName, isChatInputCommand: () => true, options: { data: [{ type: 1, name, options }] } });
  const click = (card: string, op: string) => {
    const customId = card.match(new RegExp(`cfg:${op}:[a-f0-9]{12}`))?.[0];
    assert.ok(customId, card);
    return emit({ customId, isButton: () => true, message: { id: "100", flags: { has: () => true } } });
  };
  await f.inbound("old tenant private history", combatChannel);
  const previous = f.store.getActiveBucket(combatChannel)!;
  const repoOption = { type: 3, name: "repo", value: bucketRepoB };
  const preview = await slash("channel", "bind-repo", [{ type: 7, name: "channel", value: combatChannel, channel: { type: 0 } },
    repoOption, { type: 3, name: "role", value: "topic" }]);
  assert.match(preview, /_r2/);
  assert.equal(f.policy.resolveRepoForChannel(combatChannel)?.repository, bucketRepoA);
  assert.match(await click(preview, "confirm"), /已应用并重载/);
  assert.equal(f.policy.resolveRepoForChannel(combatChannel)?.repository, bucketRepoB);
  assert.match(await f.command("reload"), /已重载配置/);
  await f.inbound("new tenant hello", combatChannel);
  const current = f.store.getActiveBucket(combatChannel)!;
  assert.equal(current.bucketId, previous.bucketId + "_r2");
  assert.equal(current.repo, bucketRepoB);
  assert.doesNotMatch(await f.command("buckets", "old tenant", combatChannel), /old tenant private history/);
  assert.equal(f.policy.resolvePrimaryChannelForRepo(bucketRepoB)?.channelId, designChannel);
  const config = await slash("workflow", "show", [repoOption]);
  const modal = await click(config, "modal");
  const fields = { default_route: "notice", issue_routing: '{"ready":"agent"}', pr_routing: "{}", stage_field: "Phase" };
  const update = await emit({ isModalSubmit: () => true, customId: modal.match(/cfg:submit:[a-f0-9]{12}/)?.[0],
    fields: { getTextInputValue: (id: keyof typeof fields) => fields[id] } });
  assert.match(update, /ready/);
  assert.match(await click(update, "confirm"), /已应用并重载/);
  assert.deepEqual(f.policy.current().repos.get(bucketRepoB)?.routing?.issue, { ready: "agent" });
  assert.equal(f.launches.length, 0);
});

test("vertical: authorized multi-channel buckets roll at 04:00 and cold-wake the original Pi session", { timeout: 15_000 }, async context => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 5, day, hour, minute).getTime();
  const f = await fixture(context, { buckets: true, at: local(10, 15) });
  const discordClient = Object.assign(new EventEmitter(), { user: { id: "10003" } });
  const discordErrors: unknown[] = [];
  const drain = listenDiscord(discordClient as unknown as Pick<Client, "on" | "user">, {
    guildId: "10000", shutdown: f.shutdown, controlPlane: f.plane, policy: f.policy, onError: error => discordErrors.push(error),
  });
  let messageSequence = 0;
  async function discordMessage(channelId: string, content: string) {
    const id = `bucket-message-${++messageSequence}`;
    discordClient.emit(Events.MessageCreate, { id, channelId, content, guildId: "10000", inGuild: () => true,
      author: { id: actor, bot: false }, mentions: { users: new Map() } });
    await drain();
    assert.deepEqual(discordErrors, []);
    assert.equal(f.messages.at(-1)?.channelId, channelId);
    assert.equal(f.messages.at(-1)?.options?.replyTo, id);
    return id;
  }
  async function tool(channelId: string, prompt: string, request: ToolRequest) {
    const before = f.model.toolResults.length;
    f.model.requests.set(prompt, request);
    const messageId = await discordMessage(channelId, prompt);
    assert.equal(f.model.toolResults.length, before + 1);
    const result = f.model.toolResults[before]!;
    assert.equal(result.name, request.name);
    assert.equal(result.isError, false, result.text);
    return { result: JSON.parse(result.text), messageId };
  }

  const keyword = "combatcalibration";
  const codePrompt = `Inspect combat.ts for ${keyword}`;
  const dirtyCode = "export const damage = 999; // uncommitted\n";
  writeFileSync(join(f.repoRoot, "combat.ts"), dirtyCode);
  const code = await tool(combatChannel, codePrompt, { name: "read_repo_at_ref", arguments: { mode: "file", target: "combat.ts" } });
  assert.equal(code.result.ok, true);
  assert.equal(code.result.output, committedCode);
  assert.equal(readFileSync(join(f.repoRoot, "combat.ts"), "utf8"), dirtyCode);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(readdirSync(f.worktreesRoot), []);
  for (const repoRoot of [f.repoRoot, f.designRoot]) assert.equal(git(repoRoot, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);

  const dayOne = f.store.getActiveBucket(combatChannel)!;
  assert.match(dayOne.bucketId, /^bkt_.*_2026-06-10$/);
  const firstIntent = "Implement the initial damage rule";
  const first = await tool(combatChannel, firstIntent, { name: "dispatch_work_step", arguments: { intent: firstIntent } });
  assert.equal(first.result.outcome, "sent");
  assert.equal(first.result.stepSeq, 1);
  assert.equal(first.result.reusedLease, false);
  const workId: string = first.result.workId;
  const work = f.store.getWork(workId)!;
  const firstWatermark = work.lastProjectedTurnSeq;
  assert.equal(firstWatermark, f.store.getBucketTurnByMessage(combatChannel, first.messageId)?.turnSeq);
  assert.ok(work.herdrAddress && work.sessionPath && work.worktreePath && work.receiptPath && work.branchName);
  assert.match(work.sessionPath, /\/session\.jsonl$/);
  assert.match(work.receiptPath, /\/receipts\/step-1\.json$/);
  const session = { type: "session", id: "sess-134-e2e", cwd: realpathSync(work.worktreePath) };
  writeFileSync(work.sessionPath, `${JSON.stringify(session)}\n`);
  const summary = "Initial damage rule is implemented";
  const artifact = "docs/combat-result.md";
  const afterDispatch = f.model.history.length;
  const messageCount = f.messages.length;
  f.receipt(work, { status: "completed", summary: `${summary} ${sensitive}`, artifacts: [artifact] });
  assert.deepEqual((await f.executor.pollActive()).map(item => item.state), ["idle_warm"]);
  assert.equal(f.model.history.length, afterDispatch, "the worker receipt did not invoke the model");
  const notices = f.messages.slice(messageCount);
  assert.equal(notices.length, 1);
  const card = notices[0]!;
  assert.equal(card.channelId, combatChannel);
  assert.equal(card.options?.replyTo, undefined);
  for (const field of [workId, "第 1 步", "热待命", summary, artifact]) assert.ok(card.content.includes(field), field);
  const original = f.store.getWork(workId)?.lastCardMessageId;
  assert.equal(original, String(messageCount + 1));
  assert.deepEqual(card.buttons?.map(button => button.label), ["关闭并回收", "移交人工", "查看完整摘要", "展开到子区"]);
  assert.doesNotMatch(card.content, /ghp_onlyForVerticalFixture|private-file/);
  assert.equal(f.launches.length, 1);

  f.advance(21 * 60_000);
  await f.tick();
  const asleep = f.store.getWork(workId)!;
  assert.equal(asleep.status, "hibernated");
  assert.equal(f.messages.length, messageCount + 1);
  assert.equal(f.edits.length, 1);
  assert.equal(f.edits[0].messageId, original);
  assert.match(f.edits[0].message.previewText!, /已休眠.*Initial damage rule.*combat-result.md/s);
  assert.doesNotMatch(JSON.stringify(f.edits[0].message), /"disabled":true/);
  assert.equal(asleep.herdrAddress, null);
  assert.equal(asleep.piSessionId, session.id);
  assert.deepEqual(f.terminalCleanup, [["kill", work.herdrAddress], ["rm", work.herdrAddress]]);
  assert.equal(f.terminals.has(work.herdrAddress), false);

  f.setTime(local(11, 4));
  assert.equal(f.store.getActiveBucket(combatChannel)?.bucketId, dayOne.bucketId);
  const afterCutoff = "Continue the damage discussion after cutoff";
  const firstDayTwoCall = f.model.history.length;
  await discordMessage(combatChannel, afterCutoff);
  const dayTwo = f.store.getActiveBucket(combatChannel)!;
  assert.match(dayTwo.bucketId, /^bkt_.*_2026-06-11$/);
  const closed = f.store.getBucket(dayOne.bucketId)!;
  assert.equal(closed.status, "closed");
  assert.ok(closed.closingSummary?.includes(codePrompt));
  assert.equal(dayTwo.carryoverSummary, closed.closingSummary);
  const modelUsers: { content: string }[] = JSON.parse(f.model.history[firstDayTwoCall]!);
  const seed = modelUsers.find(message => message.content.startsWith("前一日摘要\n"));
  assert.ok(seed);
  assert.ok(seed.content.includes(`前一日摘要\n${closed.closingSummary}`));
  const leaseList = seed.content.split("当前未结租约\n")[1];
  assert.ok(leaseList?.includes(`- ${workId}`));
  assert.ok(leaseList.includes("Step 1"));
  assert.ok(leaseList.includes(summary));
  assert.ok(leaseList.includes(work.branchName), "the carryover lease list identifies the original coding branch");
  assert.equal(modelUsers.filter(message => message.content.startsWith("[控制面观察]") &&
    message.content.includes(summary) && message.content.includes(artifact)).length, 1);
  assert.equal(f.launches.length, 1);

  // A comment on the original branch reaches the topic while its lease is still asleep.
  const lateNote = "Late review of the damage branch";
  const beforeComment = f.messages.length;
  const handoffSeq = f.store.getLatestHandoffSeq(combatChannel);
  f.comment(bucketRepoA, 134, lateNote, "fixture-pr-comment", work.branchName);
  await f.consume();
  await eventually(() => f.messages.slice(beforeComment).some(message => message.content.includes(lateNote)));
  assert.deepEqual(f.messages.slice(beforeComment).filter(message => message.content.includes(lateNote)).map(message => message.channelId), [combatChannel]);
  const lateEvents = f.store.listHandoffEventsAfter(combatChannel, handoffSeq).filter(event => event.kind === "github_digest");
  assert.equal(lateEvents.length, 1);
  assert.equal(lateEvents[0]!.workId, workId);
  assert.equal(lateEvents[0]!.repo, bucketRepoA);
  assert.equal(JSON.parse(lateEvents[0]!.payloadRedacted).bucketId, dayTwo.bucketId);
  assert.match(lateEvents[0]!.payloadRedacted, /Late review of the damage branch/);
  assert.equal(f.store.getWork(workId)?.status, "hibernated");
  assert.equal(f.launches.length, 1);

  const secondIntent = "Refine the damage rule after review";
  const second = await tool(combatChannel, secondIntent, { name: "dispatch_work_step", arguments: { intent: secondIntent } });
  assert.equal(second.result.workId, workId);
  assert.equal(second.result.reusedLease, true);
  assert.equal(second.result.stepSeq, 2);
  assert.equal(second.result.outcome, "sent");
  const awake = f.store.getWork(workId)!;
  assert.equal(awake.status, "running");
  assert.equal(awake.piSessionId, session.id);
  assert.ok(awake.herdrAddress);
  assert.notEqual(awake.herdrAddress, work.herdrAddress);
  assert.equal(awake.worktreePath, work.worktreePath);
  assert.equal(f.launches.length, 2);
  const wake = f.launches[1]!;
  assert.ok(wake.includes("--session"));
  assert.equal(wake[wake.indexOf("--session") + 1], work.sessionPath);
  assert.equal(readFileSync(work.sessionPath, "utf8"), `${JSON.stringify(session)}\n`);
  const stepTwo = f.store.getWorkStep(workId, 2)!;
  assert.match(stepTwo.contextPath!, /\/steps\/step-2-context\.md$/);
  const markdown = readFileSync(stepTwo.contextPath!, "utf8");
  const expectedTurns = f.store.listChannelTurnsAfter(combatChannel, firstWatermark);
  assert.deepEqual(expectedTurns.map(turn => turn.promptRedacted), [afterCutoff, secondIntent]);
  assert.deepEqual([...markdown.matchAll(/^- #(\d+) 问：/gm)].map(match => Number(match[1])), expectedTurns.map(turn => turn.turnSeq));
  for (const turn of expectedTurns) assert.ok(markdown.includes(`问：${turn.promptRedacted}`));
  assert.ok(!markdown.includes(codePrompt));
  assert.ok(!markdown.includes(`问：${firstIntent}`));
  assert.match(markdown, /Step 1 \(completed\).*Initial damage rule is implemented.*docs\/combat-result\.md/);
  assert.doesNotMatch(markdown, /ghp_onlyForVerticalFixture|private-file/);
  assert.equal(awake.lastProjectedTurnSeq, expectedTurns.at(-1)!.turnSeq);

  const search: ToolRequest = { name: "search_past_buckets", arguments: { query: keyword, scope: "repo" } };
  const sameRepo = await tool(channel, "Search our repository history", search);
  assert.equal(sameRepo.result.length, 1);
  assert.equal(sameRepo.result[0].bucketId, dayOne.bucketId);
  assert.equal(sameRepo.result[0].channelId, combatChannel);
  assert.equal(sameRepo.result[0].promptRedacted, codePrompt);
  await discordMessage(channel, `/buckets ${keyword}`);
  assert.ok(f.messages.at(-1)!.content.includes(`2026-06-10 · <#${combatChannel}> · ${codePrompt}`));
  const otherRepo = await tool(designChannel, "Search the second repository history", search);
  assert.deepEqual(otherRepo.result, []);
  await discordMessage(designChannel, `/buckets ${keyword}`);
  assert.equal(f.messages.at(-1)!.content, "没有匹配的分桶记录。");
  assert.equal(f.launches.length, 2);

  const otherWork = await tool(designChannel, "Implement the second repository change", {
    name: "dispatch_work_step", arguments: { intent: "Implement the second repository change" },
  });
  assert.equal(otherWork.result.outcome, "sent");
  const fleet = await tool(opsChannel, "Inspect fleet health", { name: "inspect_fleet", arguments: {} });
  assert.deepEqual(fleet.result.works.map((item: WorkRecord) => [item.repo, item.workId]).sort(),
    [[bucketRepoA, workId], [bucketRepoB, otherWork.result.workId]]);
  assert.equal(fleet.result.health.ok, true);
  assert.equal(fleet.result.health.ready, true);
  const denied = await tool(opsChannel, "Attempt an operations-channel write", {
    name: "dispatch_work_step", arguments: { intent: "Change a repository from operations" },
  });
  assert.deepEqual(denied.result, { ok: false, error: "请在绑定目标仓库的频道里派发工作。" });
  assert.equal(f.launches.length, 3);
  assert.equal(f.store.listWorks().length, 2);

  const source = { kind: "button" as const, channelId: combatChannel, userId: actor, stillCurrent: () => true };
  const stale = { ...source, messageId: original!, customId: card.buttons![0].custom_id };
  for (const status of ["running", "idle_warm"]) {
    const old = f.plane.planInteraction(stale);
    assert.equal(old?.mode, "defer_update");
    const denied = await old.run();
    assert.ok(denied.action === "reply" && denied.ephemeral && denied.message.kind === "text");
    assert.equal(f.store.getWork(workId)?.status, status);
    if (status === "running") {
      f.receipt(awake, { status: "completed", summary: "Second rule verified" });
      assert.equal((await f.executor.inspectOne(workId)).state, "idle_warm");
    }
  }
  assert.equal(f.edits[1].messageId, original);
  assert.match(f.edits[1].message.previewText!, /已有更新步骤.*Initial damage rule/s);
  assert.equal(JSON.stringify(f.edits[1].message.components).match(/"disabled":true/g)?.length, 2);
  assert.equal(JSON.stringify(f.edits[1].message.components).match(/"disabled":false/g)?.length, 2);
  const latest = f.store.getWork(workId)!;
  const handoff = f.plane.planInteraction({ ...source, messageId: latest.lastCardMessageId!, customId: f.messages.at(-1)!.buttons![1].custom_id });
  assert.equal(handoff?.mode, "defer_update");
  const updated = await handoff.run();
  assert.ok(updated.action === "update" && updated.message.kind === "v2");
  assertValidV2Message(updated.message);
  assert.match(updated.message.previewText!, /第 2 步 · 已移交人工.*Second rule verified/s);
  assert.equal(f.store.getWork(workId)?.status, "handed_off");
});

test("vertical: watchdog relay_stalled stays quiet on an idle relay and fires only on genuine stalls", { timeout: 15_000 }, async context => {
  const f = await fixture(context);
  const relayStalled = () => f.store.listFrictions({ kind: "relay_stalled" });

  // Idle relay: events were consumed and fully acknowledged, then hours pass with no new GitHub events.
  f.comment(repoName, 1, "idle fixture comment");
  await f.consume();
  assert.deepEqual(JSON.parse(f.store.getLatestCursor("fixture")!.cursorValue), { persisted: 1, acknowledged: 1 });
  // Hours pass, but the production loop keeps polling Relay even when idle; each successful pull refreshes contact.
  for (let step = 0; step < 24; step++) {
    f.advance(15 * 60_000);
    await f.consume();
    await f.tick();
  }
  assert.equal(relayStalled().length, 0, "an acknowledged cursor idling past relayStallMs is not a stall");

  // Genuine stall: Relay stops responding entirely.
  f.faults.relayDown = true;
  f.advance(30 * 60_000);
  await f.consume().catch(() => undefined);
  await f.tick();
  f.faults.relayDown = false;
  assert.equal(relayStalled().length, 1);
  assert.match(relayStalled()[0]!.summary, /Relay 长时间无成功通信|Relay 游标长时间未确认/);
  // Relay recovers; a successful poll refreshes contact and clears the previous anomaly.
  await f.consume();
  await f.tick();

  // Genuine stall: persist a real event while the ACK endpoint fails, then retry it successfully.
  f.faults.ackDown = true;
  f.comment(repoName, 2, "acked-later fixture comment");
  await assert.rejects(f.consume(), /relay_http_503/);
  assert.deepEqual(JSON.parse(f.store.getRelayCursor("fixture")!.cursorValue), { persisted: 2, acknowledged: 1 });
  f.advance(16 * 60_000);
  await f.tick();
  const backlog = relayStalled().find(row => row.summary === "Relay 游标长时间未确认");
  assert.ok(backlog);
  const details = JSON.parse(backlog.detailsJson!) as { persisted: number; acknowledged: number };
  assert.equal(details.persisted, 2);
  assert.equal(details.acknowledged, 1);
  f.faults.ackDown = false;
  await f.consume();
  assert.deepEqual(JSON.parse(f.store.getRelayCursor("fixture")!.cursorValue), { persisted: 2, acknowledged: 2 });
  assert.equal((await f.tick()).filter(a => a.kind === "relay_stalled").length, 0);
});
