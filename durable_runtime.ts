import type { PresentationSlot } from "./durable_notice.ts";
import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { SecretRedactionConfig } from "./text_redact.ts";
import type { EventBus } from "./event_bus.ts";
import { GitHubObjectUnavailable, retryDelayMs, type ReadApprovalLifecycle, type ReadApprovalReviews, type ReadGitHubReview } from "./event_github.ts";
import { isStale, stableKey, type ObjectRef, type ObjectState, type ReadObject, type Workflow } from "./event_router.ts";
import { type NativeConfig } from "./native_config.ts";
import { gitWorktrees, worktreeCleanupBlockReasons, type WorktreeCleanupResult, type WorktreeProvider } from "./durable_worktree.ts";
import type { EventPointer } from "./relay/pointer.ts";
import { piSessionUnrecoverableExit, runnerName, type DurableRunner, type RunnerInventory } from "./durable_runner.ts";
import { evaluateRunnerLifecycle, planAdmitQueue, type QueueCandidate, type RunnerObservation } from "./durable_lifecycle.ts";
import { approvalFingerprint, DurableError, DurableStore, terminalStatus, type Approval, type ApprovalReply, type Effect, type Transaction } from "./durable_store.ts";

export type DurablePresentation = {
  approval(tx: Transaction, approval: Approval, signal?: AbortSignal): Promise<void>;
  blocker(tx: Transaction, signal?: AbortSignal): Promise<void>;
  syncRetiredSlot?(slot: PresentationSlot, signal?: AbortSignal): Promise<void>;
  resolveBlocker?(slot: PresentationSlot, signal?: AbortSignal): Promise<void>;
};

export class DurableRuntime {
  readonly store: DurableStore;
  readonly bus: EventBus;
  readonly config: NativeConfig;
  private readonly owner: string;
  private readonly runner: DurableRunner;
  private readonly worktrees: WorktreeProvider;
  private readonly readObject: ReadObject;
  private readonly readReview: ReadGitHubReview;
  private readonly readApprovalReviews?: ReadApprovalReviews;
  private readonly readLifecycle: ReadApprovalLifecycle;
  private readonly presentation: DurablePresentation;
  private readonly secrets: SecretRedactionConfig;
  private tick?: Promise<void>;
  private cleanupTick?: Promise<void>;
  private wake?: AbortController;
  private wakeRequested = false;
  private readonly terminatingTerminals = new Set<string>();
  private readonly pendingReviewAdmissions = new Map<string, Set<{ invalidated: boolean }>>();
  private readonly retryAfter = new Map<string, number>();
  private readonly launchAbsence = new Map<string, { key: string; since: number }>();
  private readonly approvalReconcileAfter = new Map<string, number>();
  private readonly stepping = new Set<string>();

  constructor({ bus, config, runner, readObject, readReview, readApprovalReviews, readLifecycle, presentation, store, owner, worktrees, secrets = () => undefined }: {
    bus: EventBus; config: NativeConfig; runner: DurableRunner; readObject: ReadObject; readReview: ReadGitHubReview;
    readApprovalReviews?: ReadApprovalReviews;
    readLifecycle: ReadApprovalLifecycle;
    presentation: DurablePresentation;
    store?: DurableStore; owner?: string; worktrees?: WorktreeProvider; secrets?: SecretRedactionConfig;
  }) {
    this.owner = owner ?? randomUUID();
    this.bus = bus;
    this.config = config;
    this.runner = runner;
    this.worktrees = worktrees ?? gitWorktrees(config.trustedRoots);
    this.readObject = readObject;
    this.readReview = readReview;
    this.readApprovalReviews = readApprovalReviews;
    this.readLifecycle = readLifecycle;
    this.presentation = presentation;
    this.secrets = secrets;
    this.store = store ?? new DurableStore(bus.store, { leaseMs: config.global.transaction.leaseSeconds * 1000,
      maxConcurrent: config.global.transaction.maxConcurrentTransactions });
  }

  workflow(tx: Transaction) { return this.config.workflows.get(tx.ref.repository.fullName); }

  async approvalState(tx: Transaction, signal?: AbortSignal) {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) throw new DurableError(409, "workflow_binding_changed");
    if (tx.envelope.object.kind === "discord_request") return tx.observed;
    const live = await this.readObject(tx.ref, workflow, signal);
    if (live.state !== "open" || live.kind !== tx.ref.object.kind || approvalFingerprint(live) !== approvalFingerprint(tx.observed)) {
      throw new DurableError(409, "github_object_changed");
    }
    return live;
  }

  scheduleSoon() {
    this.wakeRequested = true;
    this.wake?.abort();
  }

  async run(signal: AbortSignal) {
    try {
      while (!signal.aborted) {
        this.wakeRequested = false;
        await this.processOnce(signal);
        if (this.wakeRequested || signal.aborted) continue;
        this.wake = new AbortController();
        await delay(1_000, undefined, { signal: AbortSignal.any([signal, this.wake.signal]) }).catch(() => {});
        this.wake = undefined;
      }
    } finally { await this.cleanupTick; }
  }

  processOnce(signal?: AbortSignal): Promise<void> {
    this.tick ??= this.process(signal).finally(() => {
      this.tick = undefined;
      void this.sweepOrphanTerminals(signal);
    });
    return this.tick;
  }

  sweepOrphanTerminals(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    this.cleanupTick ??= this.drainRunnerCleanup(signal).catch(() => {
        if (!signal?.aborted) console.warn("durable_runner_cleanup_queue_failed");
      }).then(() => this.drainWorktreeCleanup(signal)).catch(() => {
        if (!signal?.aborted) console.warn("durable_worktree_cleanup_queue_failed");
    }).finally(() => { this.cleanupTick = undefined; });
    return this.cleanupTick;
  }

  private async drainRunnerCleanup(signal?: AbortSignal) {
    if (!this.runner.cleanup) return;
    for (const queued of this.store.dueRunnerCleanups(16)) {
      if (signal?.aborted) return;
      let entry = queued;
      if (entry.terminal === entry.terminalName) {
        const found = await this.runner.find(entry.terminalName, signal, entry.workspace).catch(() => "unavailable" as const);
        if (signal?.aborted) return;
        const bound = typeof found === "object" && this.store.bindRunnerCleanup(entry, found.terminal, found.createdMs);
        if (!bound) {
          // A timed-out launch may become visible after the first successful inventory read.
          const delayMs = found === "absent" && entry.attempts > 0 ? undefined : this.cleanupDelay(entry.attempts);
          this.store.finishRunnerCleanup(entry, delayMs);
          if (delayMs === undefined) this.runner.retireLaunchReceipt?.(entry.terminalName);
          continue;
        }
        entry = bound;
      }
      const { terminal, terminalName, terminalCreatedMs, workspace, mode, attempts } = entry;
      let result;
      try {
        result = await this.runner.cleanup!({ terminal, terminalName, terminalCreatedMs, workspace }, mode, {
          signal,
          authorize: (observed) => {
            if (this.store.runnerCleanupConflicts(entry, observed)) return false;
            const verified = this.store.rememberRunnerCleanupIdentity(entry, observed);
            if (!verified) return false;
            entry = verified;
            this.terminatingTerminals.add(terminal);
            for (const admission of this.pendingReviewAdmissions.get(terminal) ?? []) admission.invalidated = true;
            return true;
          },
        });
      } catch { result = { status: "unavailable" } as const; }
      finally { this.terminatingTerminals.delete(terminal); }
      if (signal?.aborted && result.status === "unavailable") return;
      if (result.status === "removed" || result.status === "skipped") {
        this.store.finishRunnerCleanup(entry);
        if (entry.mode === "close") this.scheduleSoon();
      }
      else if (result.status === "killed") this.store.finishRunnerCleanup(entry, 2_000);
      else {
        const delayMs = this.cleanupDelay(attempts);
        this.store.finishRunnerCleanup(entry, delayMs);
        console.warn("durable_runner_cleanup_unavailable", { mode, attempt: attempts + 1, delayMs });
      }
    }
  }

  private cleanupDelay(attempts: number) {
    return Math.min(300_000, 2_000 * 2 ** Math.min(attempts, 8));
  }

  private async drainWorktreeCleanup(signal?: AbortSignal) {
    if (!this.worktrees.cleanup || signal?.aborted) return;
    for (const entry of this.store.dueWorktreeCleanups(16)) {
      if (signal?.aborted) return;
      if (!this.store.worktreeCleanupReady(entry)) continue;
      const { transactionId, workspace, attempts } = entry;
      let result: WorktreeCleanupResult = { status: "unavailable" };
      let unavailableReason = "terminal_inventory_unavailable";
      try {
        const occupancy = await this.runner.hasTerminalAtWorkspace?.(workspace, signal);
        if (signal?.aborted) return;
        if (!this.store.worktreeCleanupReady(entry)) continue;
        if (occupancy === "occupied") unavailableReason = "terminal_occupied";
        if (occupancy === "clear") {
          const tx = this.store.transaction(transactionId);
          const workflow = tx && this.workflow(tx);
          unavailableReason = "worktree_provider_unavailable";
          result = workflow
            ? await this.worktrees.cleanup(workflow, transactionId, workspace, signal)
            : { status: "blocked", reason: "workflow_missing" };
        }
      } catch { /* Retry without forwarding command or provider errors to the log. */ }
      if (signal?.aborted && result.status === "unavailable") return;
      if (result.status === "unavailable") {
        const delayMs = this.cleanupDelay(attempts);
        this.store.finishWorktreeCleanup(entry, { status: "retry", delayMs });
        console.warn("durable_worktree_cleanup_unavailable", { reason: unavailableReason, attempt: attempts + 1, delayMs });
      } else {
        this.store.finishWorktreeCleanup(entry, result);
        if (result.status === "blocked") {
          const reason = worktreeCleanupBlockReasons.has(result.reason) ? result.reason : "unknown_reason";
          console.warn("durable_worktree_cleanup_blocked", { reason });
        }
      }
    }
  }

  private async process(signal?: AbortSignal) {
    if (signal?.aborted) return;
    for (const [key, time] of this.retryAfter) if (time <= this.store.now()) this.retryAfter.delete(key);
    await this.reconcileNativeActions(signal);
    await this.reconcileOpenApprovals(signal);
    for (const approval of this.store.presentationApprovals()) {
      if (signal?.aborted) return;
      const tx = this.store.transaction(approval.transactionId)!;
      await this.presentation.approval(tx, approval, signal).catch(() => {});
    }
    this.store.expireExecutionSlots();
    const active = this.store.active();
    const activeIds = new Set(active.map(tx => tx.transactionId));
    for (const id of this.launchAbsence.keys()) if (!activeIds.has(id)) this.launchAbsence.delete(id);
    const inventory = active.some(tx => tx.status === "running") && this.runner.listInventory
      ? await this.runner.listInventory(signal).catch(() => "offline" as const) : undefined;
    for (const tx of active) {
      if (signal?.aborted) return;
      await this.stepSafely(tx, () => this.reconcile(tx, inventory, signal), signal);
    }
    // Keep identity-checked physical cleanup independent of slot release and admission.
    void this.sweepOrphanTerminals(signal);
    const now = this.store.now();
    const plan = (time: number) => planAdmitQueue(this.store.active().filter(tx => tx.status === "queued")
      .map(tx => this.queueCandidate(tx, time)), this.store.executionCapacity(), time, this.config.global.transaction);
    for (const { id } of plan(now)) {
      if (signal?.aborted) return;
      const tx = this.store.transaction(id);
      if (tx?.status === "queued" && !this.queueCandidate(tx, now).blocked && this.store.executionSlotAvailable(id)) {
        await this.stepSafely(tx, () => this.admit(tx, signal), signal);
      }
    }
    for (const { id, queuePosition, queueBlockReason } of plan(this.store.now())) {
      this.store.recordQueuePlacement(id, queuePosition, queueBlockReason);
    }
    if (this.presentation.resolveBlocker) {
      for (const slot of this.store.recoveredBlockerSlots()) {
        if (signal?.aborted) return;
        await this.presentation.resolveBlocker(slot, signal).catch(() => {}); // Leave the open slot for the next tick.
      }
    }
    if (this.presentation.syncRetiredSlot) {
      for (const slot of this.store.pendingPresentationSlotSyncs()) {
        if (signal?.aborted) return;
        await this.presentation.syncRetiredSlot(slot, signal).catch(() => {}); // Keep pending until Discord acknowledges the edit.
      }
    }
  }

  private halt(tx: Transaction, reason: string, exitCode?: number, diagnostic?: string) {
    this.store.halt(tx, this.owner, reason, exitCode, diagnostic);
    this.scheduleSoon();
  }

  private async checkWorktree(tx: Transaction, workflow: Workflow, create: boolean, signal?: AbortSignal) {
    try {
      await this.worktrees.ensure(workflow, tx.transactionId, tx.workspace, create, signal);
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.halt(tx, "worktree_unavailable");
      return false;
    }
  }

  private async stepSafely(tx: Transaction, step: () => unknown, signal?: AbortSignal) {
    const id = tx.transactionId;
    const retryKey = stableKey("transaction-step", id);
    if (this.stepping.has(id) || this.retryAfter.has(retryKey)) return;
    this.stepping.add(id);
    try { await step(); }
    catch (error) {
      if (signal?.aborted || error instanceof DurableError && error.status === 409) return;
      this.retryAfter.set(retryKey, this.store.now() + 15_000);
    } finally { this.stepping.delete(id); }
  }

  private queueCandidate(tx: Transaction, now: number): QueueCandidate {
    const id = tx.transactionId;
    const lease = this.store.lease(tx);
    const workflow = this.workflow(tx);
    const blocked = tx.nextProbe > now || this.retryAfter.has(stableKey("transaction-step", id)) ? "retry_backoff" :
      lease?.counts_slot && lease.lease_until > now && lease.owner !== this.owner || this.stepping.has(id) ? "lease_held" :
      this.runner.cleanup && this.store.runnerClosePending(id) ? "runner_cleanup_pending" :
      this.store.unresolvedEffects(id).some(({ kind }) => !["approval-delivery", "approval-revocation"].includes(kind)) ? "unresolved_effects" :
      !workflow || workflow.configRevision !== tx.envelope.route.configRevision ? "workflow_unavailable" : undefined;
    return { id, readyAt: tx.readyAt, order: tx.queueOrder, consult: tx.envelope.action === "CONSULT", blocked,
      priority: tx.resuming ? "resuming" : tx.envelope.object.kind === "discord_request" ? "discord_request" : "queued" };
  }

  private async reconcile(tx: Transaction, inventory: RunnerInventory | undefined, signal?: AbortSignal) {
    const id = tx.transactionId;
    tx = this.store.transaction(id)!;
    if (tx.status === "waiting-human") {
      if (tx.envelope.action === "CONSULT") return this.store.completeParkedConsult(tx);
      return this.presentation.blocker(tx, signal);
    }
    if (tx.status === "waiting-approval" && !this.store.pendingApproval(id)) {
      this.store.events.atomic(() => this.store.markQueued(id));
      return;
    }
    if (tx.status !== "running" && tx.status !== "queued") return;
    const now = this.store.now();
    const lease = this.store.lease(tx);
    if (tx.nextProbe > now || lease && lease.lease_until > now && lease.owner !== this.owner) return;
    const pendingLaunch = this.store.unresolvedEffects(id).find(({ kind }) => kind === "runner-launch");
    if (pendingLaunch) {
      const found = inventory !== undefined && this.runner.findFromInventory
        ? this.runner.findFromInventory(pendingLaunch.target, inventory, tx.workspace)
        : await this.runner.find(pendingLaunch.target, signal, tx.workspace).catch(() => "unavailable" as const);
      signal?.throwIfAborted();
      if (found !== "absent") {
        this.launchAbsence.delete(id);
        if (typeof found !== "object" || this.terminatingTerminals.has(found.terminal)) return;
        return this.store.events.atomic(() => {
          if (!this.store.claim(tx, this.owner)) return;
          this.store.recordLaunch(tx, this.owner, pendingLaunch.key, pendingLaunch.target, found.terminal,
            { reconciling: true, createdMs: found.createdMs });
        });
      }
      // Start the absence grace period only after Herdr returns a complete inventory.
      const previous = this.launchAbsence.get(id);
      if (previous?.key !== pendingLaunch.key) {
        this.launchAbsence.set(id, { key: pendingLaunch.key, since: this.store.now() });
        return;
      }
      if (this.store.now() - previous.since < this.cleanupDelay(0)) return;
      this.launchAbsence.delete(id);
      this.halt(tx, `runner_launch_unknown:${pendingLaunch.key}`);
      if (tx.envelope.action !== "CONSULT") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    this.launchAbsence.delete(id);
    if (tx.status === "queued") {
      if (tx.envelope.action === "CONSULT") {
        const workflow = this.workflow(tx);
        if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) return this.halt(tx, "workflow_binding_changed");
      }
      return;
    }
    if (this.store.recordedRunnerExit(tx)) {
      this.store.events.atomic(() => this.store.markQueued(id, tx.nextProbe));
      return;
    }
    if (!tx.terminal) return;
    const obs = inventory === "unavailable" ? { state: "unavailable" } as const :
      inventory !== undefined && this.runner.inspectFromInventory
        ? this.runner.inspectFromInventory(tx, inventory) : await this.observeLegacyRunner(tx, signal);
    signal?.throwIfAborted();
    const current = this.store.recordRunnerObservation(tx, obs);
    if (current.version !== tx.version || current.generation !== tx.generation || current.status !== "running") return;
    tx = current;
    // A complete inventory can temporarily omit a newly bound terminal.
    if (obs.state === "missing" && obs.inventoryComplete && now - (tx.hcObservedAt ?? now) < this.cleanupDelay(0)) return;
    if (obs.state === "mismatch" || obs.state === "unavailable" && inventory === undefined) {
      this.halt(tx, obs.state === "unavailable" ? "hc_unavailable" : `runner_status_unknown:${tx.terminal}`);
      if (tx.envelope.action !== "CONSULT") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    const decision = evaluateRunnerLifecycle(tx, obs, now, this.config.global.transaction);
    if (decision.action === "stall") {
      this.store.recordStall(tx, decision.reason, decision.since);
      return;
    }
    if (decision.action === "halt") {
      const tail = decision.captureTail && tx.terminal && await this.runner.readTail?.(tx.terminalName ?? tx.terminal, signal, this.secrets());
      signal?.throwIfAborted();
      this.halt(tx, decision.reason, undefined, tail || undefined);
      if (tx.envelope.action !== "CONSULT") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    if (decision.action === "recover-exit") {
      const unresolved = this.store.unresolvedEffects(id).find(({ kind }) => !["approval-delivery", "approval-revocation"].includes(kind));
      const result = this.store.recordRunnerExit(tx, this.owner, decision.exitCode,
        unresolved && `side_effect_unknown:${unresolved.key}`, decision.closeTerminal);
      if (result === "blocked") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    if (decision.action !== "healthy") return;
    this.store.recordStall(tx, null, null);
    const workflow = this.boundWorkflow(tx);
    if (!workflow) return this.halt(tx, "workflow_binding_changed");
    if (!this.store.executionSlotAvailable(id) || !await this.checkWorktree(tx, workflow, false, signal) || !this.store.claim(tx, this.owner)) return;
    return this.flushDecisions(tx, signal);
  }

  private async observeLegacyRunner(tx: Transaction, signal?: AbortSignal): Promise<RunnerObservation> {
    const probe = await this.runner.inspect(tx, signal);
    if (probe === "live") return { state: "live", hcStatus: "working", activeChildren: 0, recentFinishedChildren: [] };
    if (probe === "unavailable") return { state: "unavailable" };
    if (probe === "unknown") return { state: "mismatch" };
    if (probe === "offline") return { state: "missing", inventoryComplete: false };
    return { state: "finished", exitCode: typeof probe === "object" ? probe.exitCode :
      probe === "session-unrecoverable" ? piSessionUnrecoverableExit : undefined };
  }

  private boundWorkflow(tx: Transaction): Workflow | undefined {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) return;
    try {
      if (realpathSync(workflow.entrySkill) !== workflow.entrySkill) return;
      if (tx.envelope.action === "CONSULT") {
        accessSync(workflow.entrySkill, constants.R_OK);
        if (!statSync(workflow.entrySkill).isFile()) return;
      }
      return workflow;
    } catch { return undefined; }
  }

  private async admit(tx: Transaction, signal?: AbortSignal) {
    const workflow = this.boundWorkflow(tx);
    if (!workflow) return this.halt(tx, "workflow_binding_changed");
    if (!await this.checkWorktree(tx, workflow, !tx.terminal && tx.generation === 1, signal)) return;
    if (!tx.terminal && tx.generation === 1 && tx.envelope.object.kind !== "discord_request") {
      try {
        const live = await this.readObject(tx.ref, workflow, signal);
        if (approvalFingerprint(live) !== approvalFingerprint(tx.observed)) return this.halt(tx, "dispatch_object_changed");
      } catch (error) {
        if (error instanceof GitHubObjectUnavailable) return this.halt(tx, "dispatch_object_unavailable");
        throw error;
      }
    }
    const exitCode = this.store.recordedRunnerExit(tx)?.exitCode;
    const resume = !!tx.terminal && exitCode !== piSessionUnrecoverableExit && await this.runner.sessionExists(tx);
    if (tx.terminal && !resume && !tx.checkpoint && this.store.hasWorkEvidence(tx.transactionId)) return this.halt(tx, "missing_checkpoint");
    await this.launch(tx, workflow, resume, signal);
    const current = this.store.transaction(tx.transactionId);
    if (current?.status === "running" && current.terminal && !this.store.recordedRunnerExit(current)) await this.flushDecisions(current, signal);
  }

  private async launch(tx: Transaction, workflow: Workflow, resume: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const intent = this.store.events.atomic(() => {
      if (this.store.unresolvedEffects(tx.transactionId).some(({ kind }) => !["approval-delivery", "approval-revocation"].includes(kind)) ||
        !this.store.claim(tx, this.owner)) return;
      tx = this.store.transaction(tx.transactionId)!;
      const launchTx = tx.terminal && !resume ? this.store.handoff(tx) : tx;
      const key = stableKey("launch", launchTx.transactionId, launchTx.generation, resume ? launchTx.terminal : null, launchTx.version);
      const name = runnerName(key);
      if (!this.store.beginEffect(key, launchTx.transactionId, "runner-launch", name)) throw new DurableError(409, "transaction_changed");
      return { tx: launchTx, key, name };
    });
    if (!intent) return;
    tx = intent.tx;
    const { key, name } = intent;
    const { discord, magpie, relay, web, githubApps } = this.config.instance;
    const secretNames = [discord.secretRef, magpie.secretRef, relay.secretRef, web.secretRef, web.operatorSecretRef]
      .flatMap((ref) => ref?.startsWith("env:") ? [ref.slice(4)] : []);
    let result;
    try {
      result = await this.runner.start({ tx, workflow, resume, name,
        ghProfile: githubApps[workflow.identityProfiles[tx.role]].ghProfile, secretNames,
        model: this.config.global.transaction.runnerModel }, signal);
    } catch (error) {
      if (signal?.aborted || tx.envelope.action !== "CONSULT") throw error;
      result = "unknown" as const;
    }
    if (typeof result === "object") {
      if (this.terminatingTerminals.has(result.terminal)) return;
      return this.store.recordLaunch(tx, this.owner, key, name, result.terminal, { createdMs: result.createdMs });
    }
    this.store.events.atomic(() => {
      if (result === "unavailable") this.store.finishEffect(key, JSON.stringify({ started: false, reason: "hc_unavailable" }));
      this.halt(tx, result === "unavailable" ? "hc_unavailable" : `runner_launch_unknown:${key}`);
    });
    if (tx.envelope.action !== "CONSULT") await this.presentation.blocker(this.store.transaction(tx.transactionId)!, signal);
  }

  private async flushDecisions(tx: Transaction, signal?: AbortSignal) {
    if (tx.status !== "running") return;
    for (const approval of this.store.readyApprovals(tx.transactionId)) {
      const invalidation = approval.invalidated ?? await this.approvalInvalidation(tx, approval, signal);
      const consumed = this.store.events.atomic(() => {
        const lease = this.store.lease(tx);
        if (lease?.owner !== this.owner || lease.lease_until <= this.store.now() || !lease.counts_slot ||
          !this.store.claim(tx, this.owner)) return false;
        if (invalidation) this.store.invalidate(approval, invalidation);
        this.store.consume(tx, approval);
        return true;
      });
      if (!consumed) break;
      tx = this.store.transaction(tx.transactionId)!;
    }
    // Decisions are settled in the store. The retired model HTTP callback no longer receives them.
    for (const effect of this.store.unresolvedEffects(tx.transactionId)) {
      if (effect.kind === "approval-delivery" || effect.kind === "approval-revocation") this.store.finishEffect(effect.key, JSON.stringify({ settled: true }));
    }
  }

  private async approvalInvalidation(tx: Transaction, approval: Approval, signal?: AbortSignal) {
    const receipt = approval.receipt!;
    if (!this.authorized(tx, approval, receipt.channel, receipt.actor)) return "approval_policy_changed";
    const { live: current, reason } = await this.liveApprovalObject(tx, approval, signal);
    if (!current) return reason ?? "approval_changed";
    if (receipt.channel === "github") {
      const evidence = receipt.review;
      const live = evidence && await this.readReview(tx.ref, this.workflow(tx)!, evidence.reviewId, signal);
      if (!live || live.actor !== evidence?.author || live.headSha !== evidence.headSha || live.decision !== receipt.decision ||
        evidence.state !== (live.decision === "approve" ? "APPROVED" : "CHANGES_REQUESTED")) return "github_review_invalidated";
    }
  }

  async discordReply(id: string, version: number | undefined, actor: { id: string; guildId: string | null; bot: boolean },
    action: Pick<ApprovalReply, "decision" | "evidence" | "reason" | "choice">, signal?: AbortSignal) {
    if (actor.bot || actor.guildId !== this.config.instance.discord.guildId) throw new DurableError(403, "invalid_approver");
    const approval = this.store.approval(this.store.resolveApprovalId(id));
    if (!approval) throw new DurableError(404, "approval_not_found");
    if (version !== undefined && (approval.receipt ? version !== approval.version - 1 : version !== approval.version)) {
      throw new DurableError(409, "approval_version_changed");
    }
    return this.resolve(approval, { ...action, actor: actor.id, channel: "discord" }, signal);
  }

  private authorized(tx: Transaction, approval: Approval, channel: ApprovalReply["channel"], actor: string) {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision || workflow.approval.approverGroup !== approval.approverGroup) return false;
    const group = this.config.instance.approverGroups[approval.approverGroup];
    return (channel === "discord" ? group?.discordUserIds : group?.githubUserIds)?.includes(actor) === true;
  }

  private approvalObjectChange(tx: Transaction, approval: Approval, live: ObjectState) {
    if (live.kind === "pull_request" && live.state === "closed" && live.merged) return "pr_merged";
    if (live.kind !== tx.ref.object.kind || live.state !== "open" || approvalFingerprint(live) !== approval.fingerprint) {
      return "github_object_changed";
    }
  }

  private async readApprovalObject(tx: Transaction, approval: Approval, workflow: Workflow, signal?: AbortSignal) {
    if (tx.ref.object.number === 0) return { reason: "approval_changed" };
    try {
      const live = await this.readObject(tx.ref, workflow, signal);
      const reason = this.approvalObjectChange(tx, approval, live);
      return reason ? { reason } : { live };
    } catch (error) {
      if (!(error instanceof GitHubObjectUnavailable)) throw error;
      return { reason: "github_object_changed" };
    }
  }

  private async liveApprovalObject(tx: Transaction, approval: Approval, signal?: AbortSignal, recheckUnchanged = true) {
    const workflow = this.workflow(tx)!;
    if (approval.binding && (approval.generation !== tx.generation || (tx.version !== approval.binding.transactionVersion &&
      !(approval.receipt && tx.status === "running" &&
        (tx.version === approval.binding.transactionVersion + 1 || tx.resuming && tx.version === approval.binding.transactionVersion + 2))))) return { reason: "approval_changed" };
    if (tx.ref.object.number === 0) {
      return approval.fingerprint === approvalFingerprint(tx.observed) ? { live: tx.observed } : { reason: "approval_changed" };
    }
    const first = await this.readApprovalObject(tx, approval, workflow, signal);
    if (!first.live) return first;
    const sameRound = await this.readLifecycle(tx.ref, workflow, approval.requestedAt, signal);
    if (sameRound === true) return recheckUnchanged ? this.readApprovalObject(tx, approval, workflow, signal) : first;
    if (sameRound === undefined || first.live.kind === "pull_request") {
      const current = await this.readApprovalObject(tx, approval, workflow, signal);
      if (current.reason) return current;
    }
    if (sameRound === undefined) throw new Error("github_lifecycle_unavailable");
    return { reason: "github_object_changed" };
  }

  private recordedDiscordDecision(approval: Approval, reply: ApprovalReply, eventTime?: string) {
    if (reply.channel !== "discord") return;
    const latest = this.store.approval(approval.approvalId);
    if (latest?.receipt) return this.store.recordDecision(latest, reply, eventTime);
  }

  private decisionReceipt(result: ReturnType<DurableStore["recordDecision"]>) {
    if (result.conflict) throw new DurableError(409, "approval_decision_conflict");
    return result.receipt;
  }

  private async resolve(approval: Approval, reply: ApprovalReply, signal?: AbortSignal, eventTime?: string) {
    const tx = this.store.transaction(approval.transactionId)!;
    if (!this.authorized(tx, approval, reply.channel, reply.actor)) throw new DurableError(403, "invalid_approver");
    signal?.throwIfAborted();
    const recorded = this.recordedDiscordDecision(approval, reply, eventTime);
    if (recorded) return this.decisionReceipt(recorded);
    const { live, reason } = await this.liveApprovalObject(tx, approval, signal);
    signal?.throwIfAborted();
    const staleReview = live && reply.review && (live.kind !== "pull_request" || live.headSha !== reply.review.headSha || live.draft);
    const result = this.store.events.atomic(() => {
      const recorded = this.recordedDiscordDecision(approval, reply, eventTime);
      if (recorded) return recorded;
      const current = this.store.transaction(tx.transactionId)!;
      if (current.generation !== tx.generation || approval.generation !== current.generation || approval.invalidated ||
        (approval.binding && current.version !== tx.version)) {
        throw new DurableError(409, "approval_changed");
      }
      if (!live) {
        this.store.invalidate(approval, reason, eventTime);
        return;
      }
      if (staleReview) throw new DurableError(409, "github_review_stale");
      if (current.status !== "waiting-approval" && !this.store.approval(approval.approvalId)?.receipt) {
        throw new DurableError(409, "transaction_not_waiting_approval");
      }
      return this.store.recordDecision(approval, reply, eventTime);
    });
    if (!result) throw new DurableError(409, "github_object_changed");
    this.scheduleSoon();
    return this.decisionReceipt(result);
  }

  queueGitHubEvent(pointer: EventPointer, ref: ObjectRef, title?: string | null, state?: ObjectState["state"]) {
    if (state) this.store.observePresentationObject(ref, state);
    if (title != null) this.store.updateObjectTitle(ref, title);
    if (!this.store.objectApprovals(ref).length) return;
    const review = pointer.event === "pull_request_review" && ["submitted", "dismissed"].includes(pointer.action ?? "");
    if (review || this.isLifecycleEvent(pointer)) {
      this.store.queueNativeAction(pointer.deliveryId, pointer);
      this.scheduleSoon();
    }
  }

  private async reconcileNativeActions(signal?: AbortSignal) {
    for (const { deliveryId, pointer, retryCount } of this.store.dueNativeActions<EventPointer>()) {
      if (signal?.aborted) return;
      if (pointer.object.kind === "repository") continue;
      const ref = { repository: pointer.repository, object: pointer.object };
      const workflow = this.config.workflows.get(ref.repository.fullName.toLowerCase());
      try {
        if (workflow) {
          const state = await this.readObject(ref, workflow, signal);
          if (!isStale(pointer, state)) await this.githubEvent(pointer, ref, state, workflow, signal);
        }
        this.store.finishNativeAction(deliveryId);
      } catch (error) {
        if (signal?.aborted) return;
        if (!(error instanceof GitHubObjectUnavailable)) {
          const failedAt = this.store.now();
          this.store.deferNativeAction(deliveryId, failedAt + retryDelayMs(retryCount, error, failedAt));
          continue;
        }
        this.store.events.atomic(() => {
          for (const approval of this.store.objectApprovals(ref)) {
            this.store.invalidate(approval, "github_object_changed", pointer.receivedAt);
          }
          this.store.finishNativeAction(deliveryId);
        });
      }
    }
  }

  private async reconcileOpenApprovals(signal?: AbortSignal) {
    const approvals = this.store.openApprovals();
    const openIds = new Set(approvals.map(({ approvalId }) => approvalId));
    for (const id of this.approvalReconcileAfter.keys()) if (!openIds.has(id)) this.approvalReconcileAfter.delete(id);
    for (const approval of approvals) {
      if (signal?.aborted) return;
      const tx = this.store.transaction(approval.transactionId);
      if (!tx || tx.generation !== approval.generation || tx.status !== "waiting-approval") continue;
      const workflow = this.workflow(tx);
      if (!workflow) continue;
      const interval = workflow.issue.stageSource.reconcileSeconds * 1000;
      const now = this.store.now();
      const persistedDue = approval.reconcile_next_attempt_at ?? 0;
      const due = Math.max(persistedDue, this.approvalReconcileAfter.get(approval.approvalId) ?? approval.requestedAt + interval);
      if (now < due) continue;
      this.approvalReconcileAfter.set(approval.approvalId, now + interval);
      this.store.scheduleApprovalReconcile(approval.approvalId, now + interval, "defer");
      try {
        await this.reconcileApproval(tx, approval, workflow, signal);
        const settledAt = this.store.now();
        this.approvalReconcileAfter.set(approval.approvalId, settledAt + interval);
        this.store.scheduleApprovalReconcile(approval.approvalId, settledAt + interval, "reset");
      } catch (error) {
        if (signal?.aborted) return;
        const failedAt = this.store.now();
        const delayMs = Math.max(interval, retryDelayMs(approval.reconcile_retry_count ?? 0, error, failedAt));
        this.approvalReconcileAfter.set(approval.approvalId, failedAt + delayMs);
        this.store.scheduleApprovalReconcile(approval.approvalId, failedAt + delayMs, "fail");
      }
    }
  }

  private pendingApprovalSnapshot(approval: Approval) {
    const current = this.store.approval(approval.approvalId);
    const tx = this.store.transaction(approval.transactionId);
    if (current && tx && current.receipt === null && current.invalidated === null && current.version === approval.version &&
      current.generation === approval.generation && tx.generation === approval.generation && tx.status === "waiting-approval") return current;
  }

  private async reconcileApproval(tx: Transaction, approval: Approval, workflow: Workflow, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const ref = tx.ref;
    if (!this.pendingApprovalSnapshot(approval) || ref.object.number === 0) return;
    const { live, reason } = await this.liveApprovalObject(tx, approval, signal, false);
    signal?.throwIfAborted();
    if (!this.pendingApprovalSnapshot(approval)) return;
    if (!live) return this.invalidatePendingApproval(approval, reason, signal);
    if (live.kind !== "pull_request" || live.draft || approval.scope !== "pr-review" || !this.readApprovalReviews) return;
    const reviews = await this.readApprovalReviews(ref, workflow, signal);
    signal?.throwIfAborted();
    if (!this.pendingApprovalSnapshot(approval)) return;
    if (!reviews) {
      const current = await this.readApprovalObject(tx, approval, workflow, signal);
      signal?.throwIfAborted();
      if (current.reason) this.invalidatePendingApproval(approval, current.reason, signal);
      return;
    }
    const candidates = reviews.filter((candidate) => candidate.headSha === live.headSha &&
      candidate.submittedAt >= approval.requestedAt && this.authorized(tx, approval, "github", candidate.actor))
      .sort((a, b) => a.submittedAt - b.submittedAt || a.reviewId - b.reviewId);
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      if (!this.pendingApprovalSnapshot(approval)) return;
      const currentObject = await this.liveApprovalObject(tx, approval, signal);
      signal?.throwIfAborted();
      if (!this.pendingApprovalSnapshot(approval)) return;
      if (!currentObject.live) return this.invalidatePendingApproval(approval, currentObject.reason, signal);
      if (currentObject.live.kind !== "pull_request" || currentObject.live.draft || currentObject.live.headSha !== candidate.headSha) return;

      // Keep review detail as the last remote read before committing the pending snapshot.
      const verified = await this.readReview(ref, workflow, candidate.reviewId, signal);
      signal?.throwIfAborted();
      if (!verified || verified.actor !== candidate.actor || verified.headSha !== candidate.headSha ||
        verified.submittedAt !== candidate.submittedAt || verified.decision !== candidate.decision) {
        if (!this.pendingApprovalSnapshot(approval)) return;
        continue;
      }
      this.store.events.atomic(() => {
        const current = this.pendingApprovalSnapshot(approval);
        if (!current) return;
        this.store.recordDecision(current, this.githubReviewReply(ref, candidate.reviewId, verified), new Date(verified.submittedAt).toISOString());
      });
      return;
    }
  }

  private invalidatePendingApproval(approval: Approval, reason: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.store.events.atomic(() => {
      const current = this.pendingApprovalSnapshot(approval);
      if (current) this.store.invalidate(current, reason);
    });
  }

  private githubReviewReply(ref: ObjectRef, reviewId: number,
    review: NonNullable<Awaited<ReturnType<ReadGitHubReview>>>): ApprovalReply {
    return { channel: "github", actor: review.actor, decision: review.decision,
      evidence: `github-review:${ref.repository.id}:${ref.object.number}:${reviewId}`,
      review: { reviewId, author: review.actor, headSha: review.headSha,
        state: review.decision === "approve" ? "APPROVED" : "CHANGES_REQUESTED" } };
  }

  private isLifecycleEvent(pointer: EventPointer) {
    return (pointer.event === "pull_request" && ["closed", "synchronize", "reopened", "converted_to_draft"].includes(pointer.action ?? "")) ||
      pointer.event === "issue_snapshot" || (pointer.event === "issues" &&
        ["closed", "reopened", "edited", "labeled", "unlabeled", "typed", "untyped", "status_changed",
          "field_added", "field_updated", "field_removed"].includes(pointer.action ?? ""));
  }

  private async githubEvent(pointer: EventPointer, ref: ObjectRef, state: ObjectState, workflow: Workflow, signal?: AbortSignal) {
    const candidates = this.store.objectApprovals(ref);
    if (!candidates.length) return;
    if (this.isLifecycleEvent(pointer)) {
      this.store.events.atomic(() => {
        for (const approval of candidates) {
          const reopened = pointer.action === "reopened" && !!pointer.updatedAt && Date.parse(pointer.updatedAt) >= approval.requestedAt;
          if (approval.receipt || !reopened && approvalFingerprint(state) === approval.fingerprint) continue;
          this.store.invalidate(approval, state.state === "closed" && state.kind === "pull_request" && state.merged ? "pr_merged" : "github_object_changed", pointer.receivedAt);
        }
      });
      return;
    }
    if (pointer.event === "pull_request_review" && pointer.action === "dismissed" && pointer.reviewId) {
      const claimed = candidates.filter(({ receipt }) => receipt?.review?.reviewId === pointer.reviewId);
      if (claimed.length && !await this.readReview(ref, workflow, pointer.reviewId, signal)) {
        this.store.events.atomic(() => {
          for (const approval of claimed) this.store.invalidate(approval, "github_review_invalidated", pointer.receivedAt);
        });
      }
      return;
    }
    if (pointer.event !== "pull_request_review" || pointer.action !== "submitted" || !pointer.reviewId ||
      state.kind !== "pull_request" || state.state !== "open" || state.draft || pointer.headSha !== state.headSha ||
      !candidates.some(({ scope }) => scope === "pr-review")) return;
    const review = await this.readReview(ref, workflow, pointer.reviewId, signal);
    if (!review || review.headSha !== state.headSha || !pointer.updatedAt || Date.parse(pointer.updatedAt) !== review.submittedAt) return;
    for (const approval of candidates) {
      if (approval.scope !== "pr-review" || review.submittedAt < approval.requestedAt) continue;
      try {
        await this.resolve(approval, this.githubReviewReply(ref, pointer.reviewId, review), signal, new Date(review.submittedAt).toISOString());
      } catch (error) { if (!(error instanceof DurableError)) throw error; }
    }
  }
}
