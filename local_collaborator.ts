import { isAbsolute, resolve } from "node:path";
import type { DurableStore } from "./durable_store.ts";
import type { WorkTerminalDisposition } from "./durable_v2_types.ts";
import { stableKey } from "./event_router.ts";
import {
  isLocalTerminalAddress,
  isRemoteTerminalAddress,
  listLocalHerdrInventory,
  type LocalInventoryResult,
  type LocalTerminal,
  type LocalTerminalAddress,
} from "./herdr_inventory.ts";
import {
  canonicalPayloadSummary,
  createWorkLockManager,
  findWorkIndexByTarget,
  type WorkLockManager,
} from "./work_control.ts";

export const LOCAL_COLLABORATION_BOUNDARY = {
  inheritsDurableCheckpoint: false,
  externalProcessBoundary: "non_durable_local_process",
} as const;

export interface LocalCollaborationBoundary {
  readonly inheritsDurableCheckpoint: false;
  readonly externalProcessBoundary: "non_durable_local_process";
}

export interface LocalCollaborationTarget {
  targetId: string;
  repository: string;
  localPath: string;
  sessionKind?: "pi" | "herdr";
  terminalName?: string;
  description?: string;
}

export type LocalCollaborateListResult =
  | ({
    ok: true;
    action: "list";
    registeredTargets: readonly LocalCollaborationTarget[];
    inventory: LocalInventoryResult;
  } & LocalCollaborationBoundary)
  | ({
    ok: false;
    action: "list";
    error: string;
  } & LocalCollaborationBoundary);

export type LocalCollaborateStartResult =
  | ({
    ok: true;
    action: "start";
    status: "started" | "already_started" | "reconciled";
    workId: string;
    effectId: string;
    targetId: string;
    repository: string;
    address: LocalTerminalAddress;
    terminal?: LocalTerminal;
  } & LocalCollaborationBoundary)
  | ({
    ok: true;
    action: "start";
    outcome: "ignored_terminal";
    disposition: WorkTerminalDisposition;
    workId: string;
    localHandlesReaped: false;
  } & LocalCollaborationBoundary)
  | ({
    ok: false;
    action: "start";
    error: string;
    status?: "unknown";
    workId?: string;
    effectId?: string;
  } & LocalCollaborationBoundary);

export type LocalCollaborateNotifyResult =
  | ({
    ok: true;
    action: "notify";
    status: "notified";
    targetId: string;
    address: LocalTerminalAddress;
  } & LocalCollaborationBoundary)
  | ({
    ok: true;
    action: "notify";
    outcome: "ignored_terminal";
    disposition: WorkTerminalDisposition;
    workId: string;
    localHandlesReaped: false;
  } & LocalCollaborationBoundary)
  | ({
    ok: false;
    action: "notify";
    error: string;
  } & LocalCollaborationBoundary);

export type LocalCollaborateStopResult =
  | ({
    ok: true;
    action: "stop";
    status: "stopped";
    targetId: string;
    address: LocalTerminalAddress;
    localHandlesReaped: true;
  } & LocalCollaborationBoundary)
  | ({
    ok: true;
    action: "stop";
    outcome: "already_terminal";
    disposition: WorkTerminalDisposition;
    workId: string;
    localHandlesReaped: false;
  } & LocalCollaborationBoundary)
  | ({
    ok: false;
    action: "stop";
    error: string;
    localHandlesReaped: false;
  } & LocalCollaborationBoundary);

export interface LocalCollaboratorPort {
  list(input: {
    discordScopeId?: string;
    targetId?: string;
    repository?: string;
  }): Promise<LocalCollaborateListResult>;
  start(input: {
    discordScopeId: string;
    targetId: string;
    repository?: string;
    workId?: string;
    sessionKey?: string;
    objective?: string;
    anchorTaskId?: string;
  }): Promise<LocalCollaborateStartResult>;
  notify(input: {
    discordScopeId?: string;
    targetId: string;
    repository?: string;
    workId?: string;
    address?: string;
    message: string;
  }): Promise<LocalCollaborateNotifyResult>;
  stop(input: {
    discordScopeId?: string;
    targetId: string;
    repository?: string;
    workId?: string;
    address?: string;
    reason?: string;
  }): Promise<LocalCollaborateStopResult>;
}

export interface LocalCollaboratorDeps {
  store: DurableStore;
  locks?: WorkLockManager;
  registeredTargets:
    | readonly LocalCollaborationTarget[]
    | (() => Promise<readonly LocalCollaborationTarget[]> | readonly LocalCollaborationTarget[]);
  hcExec?: (args: string[]) => Promise<string>;
  inventory?: () => Promise<LocalInventoryResult> | LocalInventoryResult;
  startExternalSession?: (input: {
    target: LocalCollaborationTarget;
    workId: string;
    effectId: string;
    objective: string;
  }) => Promise<{ address: string; terminalName?: string }>;
  notifyExternalSession?: (input: {
    target: LocalCollaborationTarget;
    address: LocalTerminalAddress;
    message: string;
  }) => Promise<void>;
  stopExternalSession?: (input: {
    target: LocalCollaborationTarget;
    address: LocalTerminalAddress;
    reason: string;
  }) => Promise<void>;
  now?: () => number;
}

function boundary(): LocalCollaborationBoundary {
  return { ...LOCAL_COLLABORATION_BOUNDARY };
}

function normalizePath(p: string): string {
  return resolve(p);
}

function findMatchingLocalTerminals(
  terminals: readonly LocalTerminal[],
  target: LocalCollaborationTarget,
): LocalTerminal[] {
  const targetPath = normalizePath(target.localPath);
  return terminals.filter((term) => {
    if (term.state !== "live") return false;
    if (target.terminalName && term.name === target.terminalName) return true;
    if (term.cwd && isAbsolute(term.cwd) && normalizePath(term.cwd) === targetPath) {
      return !target.terminalName || term.name === target.terminalName;
    }
    return false;
  });
}

function validateAddress(address: string): { ok: true; address: LocalTerminalAddress } | { ok: false; error: string } {
  if (isRemoteTerminalAddress(address)) {
    return { ok: false, error: "cross_machine_address_rejected" };
  }
  if (!isLocalTerminalAddress(address)) {
    return { ok: false, error: "invalid_local_address" };
  }
  return { ok: true, address };
}

export function createLocalCollaborator(deps: LocalCollaboratorDeps): LocalCollaboratorPort {
  const locks = deps.locks ?? createWorkLockManager();

  async function loadTargets(): Promise<readonly LocalCollaborationTarget[]> {
    return typeof deps.registeredTargets === "function"
      ? await deps.registeredTargets()
      : deps.registeredTargets;
  }

  async function readInventory(): Promise<LocalInventoryResult> {
    if (deps.inventory) {
      return await deps.inventory();
    }
    if (deps.hcExec) {
      try {
        return await listLocalHerdrInventory(deps.hcExec);
      } catch {
        return "unknown";
      }
    }
    return "unknown";
  }

  async function validateRegisteredTarget(
    targetId: string,
    repository?: string,
  ): Promise<{ ok: true; target: LocalCollaborationTarget } | { ok: false; error: string }> {
    const targets = await loadTargets();
    const target = targets.find((t) => t.targetId === targetId);
    if (!target) {
      return { ok: false, error: "unregistered_local_target" };
    }
    if (!target.repository || !target.repository.trim()) {
      return { ok: false, error: "unknown_repository" };
    }
    if (repository !== undefined && repository.toLowerCase() !== target.repository.toLowerCase()) {
      return { ok: false, error: "unknown_repository" };
    }
    if (!target.localPath || !isAbsolute(target.localPath)) {
      return { ok: false, error: "invalid_local_target_path" };
    }
    return { ok: true, target };
  }

  async function resolveLiveAddress(input: {
    target: LocalCollaborationTarget;
    explicitAddress?: string;
    workId?: string;
  }): Promise<{ ok: true; address: LocalTerminalAddress; terminal: LocalTerminal } | { ok: false; error: string }> {
    let candidateAddress = input.explicitAddress;
    if (candidateAddress !== undefined) {
      const valid = validateAddress(candidateAddress);
      if (!valid.ok) return valid;
      candidateAddress = valid.address;
    } else if (input.workId) {
      const effects = deps.store.listWorkEffects(input.workId);
      const startEffect = effects.find(
        (e) => e.intent === "local_collaborate_start" && e.settlement === "receipt" && e.remoteReceipt,
      );
      if (startEffect?.remoteReceipt) {
        const valid = validateAddress(startEffect.remoteReceipt);
        if (!valid.ok) return valid;
        candidateAddress = valid.address;
      }
    }

    const inv = await readInventory();
    if (inv === "unknown") {
      return { ok: false, error: "inventory_unavailable" };
    }

    if (candidateAddress) {
      const terminal = inv.terminals.find((t) => t.address === candidateAddress && t.state === "live");
      if (!terminal) {
        return { ok: false, error: "local_terminal_not_found" };
      }
      return { ok: true, address: terminal.address, terminal };
    }

    const matches = findMatchingLocalTerminals(inv.terminals, input.target);
    if (matches.length === 0) {
      return { ok: false, error: "local_terminal_not_found" };
    }
    if (matches.length > 1) {
      return { ok: false, error: "ambiguous_local_terminal" };
    }
    return { ok: true, address: matches[0].address, terminal: matches[0] };
  }

  return {
    async list(input) {
      const targets = await loadTargets();
      if (input.targetId) {
        const targetCheck = await validateRegisteredTarget(input.targetId, input.repository);
        if (!targetCheck.ok) {
          return { ok: false, action: "list", error: targetCheck.error, ...boundary() };
        }
        const inv = await readInventory();
        const filteredInventory: LocalInventoryResult = inv === "unknown"
          ? "unknown"
          : {
            ...inv,
            terminals: findMatchingLocalTerminals(inv.terminals, targetCheck.target),
          };
        return {
          ok: true,
          action: "list",
          registeredTargets: [targetCheck.target],
          inventory: filteredInventory,
          ...boundary(),
        };
      }

      const filteredTargets = input.repository
        ? targets.filter((t) => t.repository.toLowerCase() === input.repository!.toLowerCase())
        : targets;
      const inv = await readInventory();
      return {
        ok: true,
        action: "list",
        registeredTargets: filteredTargets,
        inventory: inv,
        ...boundary(),
      };
    },

    async start(input) {
      const targetCheck = await validateRegisteredTarget(input.targetId, input.repository);
      if (!targetCheck.ok) {
        return { ok: false, action: "start", error: targetCheck.error, ...boundary() };
      }
      const target = targetCheck.target;
      const repository = target.repository.toLowerCase();
      const workId = input.workId ?? stableKey(
        "local_collab",
        input.discordScopeId,
        repository,
        target.targetId,
        input.sessionKey ?? "default",
      );

      return locks.withWorkLock(workId, async () => {
        const existingWork = deps.store.getWorkIndex(workId);
        if (existingWork) {
          if (existingWork.discordScopeId !== input.discordScopeId) {
            return { ok: false, action: "start", error: "scope_isolation_violation", ...boundary() };
          }
          if (existingWork.disposition !== null) {
            return {
              ok: true,
              action: "start",
              outcome: "ignored_terminal",
              disposition: existingWork.disposition,
              workId: existingWork.workId,
              localHandlesReaped: false,
              ...boundary(),
            };
          }
        } else {
          deps.store.registerWorkIndex({
            workId,
            repository,
            target: target.targetId,
            anchorTaskId: input.anchorTaskId ?? `local:${target.targetId}`,
            childConversationId: `local:${target.targetId}:${workId}`,
            discordScopeId: input.discordScopeId,
          });
        }

        const effectId = stableKey(
          "local_start",
          workId,
          target.targetId,
          input.sessionKey ?? input.objective ?? "default",
        );

        deps.store.beginWorkEffect({
          effectId,
          workId,
          intent: "local_collaborate_start",
          canonicalPayloadSummary: canonicalPayloadSummary("local_collaborate_start", {
            targetId: target.targetId,
            repository,
            localPath: target.localPath,
            objective: input.objective ?? "",
          }),
        });

        const { claimed, effect } = deps.store.markWorkEffectUnknown(effectId);
        if (effect.settlement === "receipt" && effect.remoteReceipt) {
          const valid = validateAddress(effect.remoteReceipt);
          if (!valid.ok) {
            return { ok: false, action: "start", error: valid.error, workId, effectId, ...boundary() };
          }
          return {
            ok: true,
            action: "start",
            status: "already_started",
            workId,
            effectId,
            targetId: target.targetId,
            repository,
            address: valid.address,
            ...boundary(),
          };
        }

        if (!claimed && effect.settlement === "unknown") {
          const inv = await readInventory();
          if (inv === "unknown") {
            return {
              ok: false,
              action: "start",
              status: "unknown",
              workId,
              effectId,
              error: "inventory_unavailable",
              ...boundary(),
            };
          }
          const matches = findMatchingLocalTerminals(inv.terminals, target);
          if (matches.length === 1) {
            const matched = matches[0];
            deps.store.recordWorkEffectReceipt(effectId, matched.address);
            return {
              ok: true,
              action: "start",
              status: "reconciled",
              workId,
              effectId,
              targetId: target.targetId,
              repository,
              address: matched.address,
              terminal: matched,
              ...boundary(),
            };
          }
          return {
            ok: false,
            action: "start",
            status: "unknown",
            workId,
            effectId,
            error: "reconcile_pending",
            ...boundary(),
          };
        }

        if (!deps.startExternalSession && !deps.hcExec) {
          return {
            ok: false,
            action: "start",
            error: "local_collaborator_exec_unavailable",
            workId,
            effectId,
            ...boundary(),
          };
        }

        const started = deps.startExternalSession
          ? await deps.startExternalSession({
            target,
            workId,
            effectId,
            objective: input.objective ?? "",
          })
          : await (async () => {
            const args = ["run", "--cwd", target.localPath];
            if (target.terminalName) args.push("--name", target.terminalName);
            const raw = await deps.hcExec!(args);
            const parsed = JSON.parse(raw) as { address?: string; terminalName?: string };
            return { address: String(parsed.address ?? ""), terminalName: parsed.terminalName };
          })();

        const valid = validateAddress(started.address);
        if (!valid.ok) {
          return {
            ok: false,
            action: "start",
            error: valid.error,
            workId,
            effectId,
            ...boundary(),
          };
        }

        deps.store.recordWorkEffectReceipt(effectId, valid.address);
        return {
          ok: true,
          action: "start",
          status: "started",
          workId,
          effectId,
          targetId: target.targetId,
          repository,
          address: valid.address,
          ...boundary(),
        };
      });
    },

    async notify(input) {
      const targetCheck = await validateRegisteredTarget(input.targetId, input.repository);
      if (!targetCheck.ok) {
        return { ok: false, action: "notify", error: targetCheck.error, ...boundary() };
      }
      const target = targetCheck.target;
      if (input.address !== undefined) {
        const valid = validateAddress(input.address);
        if (!valid.ok) {
          return { ok: false, action: "notify", error: valid.error, ...boundary() };
        }
      }

      const associatedWork = input.workId
        ? deps.store.getWorkIndex(input.workId)
        : findWorkIndexByTarget(deps.store, target.repository, target.targetId, input.discordScopeId);
      const lockKey = associatedWork?.workId ?? input.workId ?? stableKey("local_target", target.repository.toLowerCase(), target.targetId);

      return locks.withWorkLock(lockKey, async () => {
        const work = input.workId
          ? deps.store.getWorkIndex(input.workId)
          : findWorkIndexByTarget(deps.store, target.repository, target.targetId, input.discordScopeId);
        if (work) {
          if (input.discordScopeId && work.discordScopeId !== input.discordScopeId) {
            return { ok: false, action: "notify", error: "scope_isolation_violation", ...boundary() };
          }
          if (work.disposition !== null) {
            return {
              ok: true,
              action: "notify",
              outcome: "ignored_terminal",
              disposition: work.disposition,
              workId: work.workId,
              localHandlesReaped: false,
              ...boundary(),
            };
          }
        }

        const resolved = await resolveLiveAddress({
          target,
          explicitAddress: input.address,
          workId: work?.workId ?? input.workId,
        });
        if (!resolved.ok) {
          return { ok: false, action: "notify", error: resolved.error, ...boundary() };
        }

        if (!deps.notifyExternalSession && !deps.hcExec) {
          return { ok: false, action: "notify", error: "local_collaborator_exec_unavailable", ...boundary() };
        }

        if (deps.notifyExternalSession) {
          await deps.notifyExternalSession({
            target,
            address: resolved.address,
            message: input.message,
          });
        } else {
          await deps.hcExec!(["send", resolved.address, input.message]);
        }

        return {
          ok: true,
          action: "notify",
          status: "notified",
          targetId: target.targetId,
          address: resolved.address,
          ...boundary(),
        };
      });
    },

    async stop(input) {
      const targetCheck = await validateRegisteredTarget(input.targetId, input.repository);
      if (!targetCheck.ok) {
        return { ok: false, action: "stop", error: targetCheck.error, localHandlesReaped: false, ...boundary() };
      }
      const target = targetCheck.target;
      if (input.address !== undefined) {
        const valid = validateAddress(input.address);
        if (!valid.ok) {
          return { ok: false, action: "stop", error: valid.error, localHandlesReaped: false, ...boundary() };
        }
      }

      const associatedWork = input.workId
        ? deps.store.getWorkIndex(input.workId)
        : findWorkIndexByTarget(deps.store, target.repository, target.targetId, input.discordScopeId);
      const lockKey = associatedWork?.workId ?? input.workId ?? stableKey("local_target", target.repository.toLowerCase(), target.targetId);

      return locks.withWorkLock(lockKey, async () => {
        const work = input.workId
          ? deps.store.getWorkIndex(input.workId)
          : findWorkIndexByTarget(deps.store, target.repository, target.targetId, input.discordScopeId);

        if (work) {
          if (input.discordScopeId && work.discordScopeId !== input.discordScopeId) {
            return {
              ok: false,
              action: "stop",
              error: "scope_isolation_violation",
              localHandlesReaped: false,
              ...boundary(),
            };
          }
          if (work.disposition === "handed_off" || work.disposition === "stopped") {
            return {
              ok: true,
              action: "stop",
              outcome: "already_terminal",
              disposition: work.disposition,
              workId: work.workId,
              localHandlesReaped: false,
              ...boundary(),
            };
          }
        }

        const resolved = await resolveLiveAddress({
          target,
          explicitAddress: input.address,
          workId: work?.workId ?? input.workId,
        });
        if (!resolved.ok) {
          return { ok: false, action: "stop", error: resolved.error, localHandlesReaped: false, ...boundary() };
        }

        if (!deps.stopExternalSession && !deps.hcExec) {
          return {
            ok: false,
            action: "stop",
            error: "local_collaborator_exec_unavailable",
            localHandlesReaped: false,
            ...boundary(),
          };
        }

        const reason = input.reason ?? "operator_requested_stop";
        if (deps.stopExternalSession) {
          await deps.stopExternalSession({
            target,
            address: resolved.address,
            reason,
          });
        } else {
          await deps.hcExec!(["stop", resolved.address]);
        }

        return {
          ok: true,
          action: "stop",
          status: "stopped",
          targetId: target.targetId,
          address: resolved.address,
          localHandlesReaped: true,
          ...boundary(),
        };
      });
    },
  };
}
