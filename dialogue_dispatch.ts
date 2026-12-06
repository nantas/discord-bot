import { defineTool } from "@earendil-works/pi-durable";
import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";
import type { ExtendDialogueTools } from "./dialogue_bucket.ts";
import type { DurableRuntime } from "./durable_runtime.ts";
import { resolveReplyTargetContext } from "./durable_discord.ts";
import { DurableError, type DiscordDispatchScope } from "./durable_store.ts";
import { stableKey, type DiscordDispatchAction, type DiscordDispatchEnvelope } from "./event_router.ts";
import { isRepositoryName } from "./native_config.ts";

type ProtocolResolver = (repository: string) => Promise<{ protocolRevision: string } | undefined>;
type Turn = Pick<DiscordDispatchScope, "guildId" | "parentChannelId" | "channelId" | "messageId"> & {
  authorId: string; allowedRepos: readonly string[]; referenceMessageId?: string;
};
const actions: readonly DiscordDispatchAction[] = ["CONSULT", "REVIEW", "EXEC", "ISSUE_CREATE"];

export function dialogueDispatch(runtime: DurableRuntime, resolveProtocol: ProtocolResolver, secrets: BucketSecrets) {
  const { config } = runtime;
  function repository(value: unknown) {
    if (typeof value !== "string" || !isRepositoryName(value)) throw new DurableError(400, "invalid_repository");
    return value.toLowerCase();
  }
  function requestText(value: unknown, field: "summary" | "title" = "summary") {
    const credentials = secrets();
    if (!credentials || typeof value !== "string" || (!value.trim() && field === "summary") ||
        (field === "title" ? Array.from(value).length > 120 : value.length > 1000) || value.includes("\0")) {
      throw new DurableError(400, `invalid_request_${field}`);
    }
    return redactBucketText(value.trim(), credentials);
  }
  function verifyTurn(turn: Turn) {
    if (turn.guildId !== config.instance.discord.guildId ||
      ![turn.guildId, turn.parentChannelId, turn.channelId, turn.messageId, turn.authorId].every(id => /^[1-9][0-9]*$/.test(id))) {
      throw new DurableError(403, "invalid_discord_requester");
    }
  }
  return {
    async dispatch(turn: Turn, { repository: originName, targetRepository, action, title, summary, pullRequestNumber, issueNumber,
      parentTransactionId }: Record<string, unknown>) {
      verifyTurn(turn);
      const origin = config.workflows.get(repository(originName));
      if (!origin || !turn.allowedRepos.includes(origin.repository)) throw new DurableError(403, "repository_out_of_scope");
      if (!actions.includes(action as DiscordDispatchAction)) throw new DurableError(400, "invalid_dispatch_action");
      const selected = action as DiscordDispatchAction;
      if (pullRequestNumber !== undefined && (selected !== "REVIEW" && selected !== "CONSULT" || typeof pullRequestNumber !== "number" ||
        !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)) throw new DurableError(400, "invalid_review_target");
      if (issueNumber !== undefined && (selected !== "EXEC" && selected !== "CONSULT" || typeof issueNumber !== "number" ||
        !Number.isSafeInteger(issueNumber) || issueNumber < 1)) throw new DurableError(400, "invalid_exec_target");
      if (issueNumber !== undefined && pullRequestNumber !== undefined) throw new DurableError(400, "ambiguous_consult_target");
      if (parentTransactionId !== undefined) {
        if (typeof parentTransactionId !== "string" || !/^[a-f0-9]{64}$/.test(parentTransactionId)) {
          throw new DurableError(400, "invalid_parent_transaction");
        }
        const parent = runtime.store.transaction(parentTransactionId);
        if (!parent || !turn.allowedRepos.includes(parent.ref.repository.fullName)) throw new DurableError(404, "parent_transaction_not_found");
        if (!parent.summary.trim() && !runtime.store.phaseHandoff(parentTransactionId)) {
          throw new DurableError(409, "parent_transaction_has_no_context");
        }
      }
      const repliedIssue = selected === "EXEC" && turn.referenceMessageId
        ? resolveReplyTargetContext(runtime.store, turn.channelId, turn.referenceMessageId, turn.allowedRepos)?.createdIssue : undefined;
      if (repliedIssue && (repliedIssue.repository !== origin.repository || issueNumber !== undefined && issueNumber !== repliedIssue.issueNumber)) {
        throw new DurableError(403, "reply_issue_target_mismatch");
      }
      const targetIssue = repliedIssue?.issueNumber ?? issueNumber;
      const scopeSummary = requestText(summary);
      const requestTitle = title === undefined ? undefined : requestText(title, "title");
      let workflow = origin;
      let issueTargetRepository: string | undefined;
      if (selected === "ISSUE_CREATE") {
        issueTargetRepository = targetRepository === undefined ? origin.repository : repository(targetRepository);
        if (!(origin.allowedIssueTargetRepos ?? [origin.repository]).includes(issueTargetRepository)) {
          throw new DurableError(403, "issue_target_not_allowed");
        }
        const sibling = config.workflows.get(issueTargetRepository);
        if (sibling) workflow = sibling;
      } else if (targetRepository !== undefined) throw new DurableError(400, "unexpected_issue_target");
      const { guildId, parentChannelId, channelId, messageId, authorId } = turn;
      const scope: DiscordDispatchScope = { guildId, parentChannelId, channelId, messageId, originatingRepository: origin.repository,
        originatingConfigRevision: origin.configRevision, issueTargetRepository, pullRequestNumber: pullRequestNumber as number | undefined };
      const eventKey = stableKey("discord-request", guildId, parentChannelId, channelId, messageId, authorId,
        origin.repository, workflow.repository, issueTargetRepository ?? null, scope.pullRequestNumber ?? null, selected, scopeSummary,
        ...(targetIssue === undefined ? [] : [targetIssue]),
        ...(parentTransactionId === undefined ? [] : [parentTransactionId]));
      const transactionId = stableKey("transaction", eventKey);
      const needsApproval = selected === "EXEC" && !config.instance.approverGroups[workflow.approval.approverGroup]?.discordUserIds.includes(authorId);
      const existing = runtime.existingDiscordDispatch(transactionId, eventKey);
      if (existing) return existing;
      const protocol = await resolveProtocol(workflow.repository);
      if (!protocol || !/^[a-f0-9]{40}$/.test(protocol.protocolRevision)) throw new DurableError(409, "bot_protocol_unavailable");
      const receipt = stableKey("discord-authorization", eventKey, workflow.configRevision, origin.configRevision, protocol.protocolRevision);
      const data = {
        version: 1 as const, repository: workflow.repository, transactionId, requestId: stableKey("dispatch", transactionId),
        object: { kind: "discord_request" as const, summary: scopeSummary, targetRepository: workflow.repository,
          ...(requestTitle && { title: requestTitle }),
          requester: { discordUserId: authorId, authorizationReceipt: receipt },
          sourceMessageUrl: `https://discord.com/channels/${guildId}/${channelId}/${messageId}`, protocolRevision: protocol.protocolRevision,
          ...(targetIssue !== undefined && { issueNumber: targetIssue }),
          ...(selected === "CONSULT" && pullRequestNumber !== undefined && { pullRequestNumber }),
          ...(parentTransactionId !== undefined && { parentTransactionId }) },
        route: { configRevision: workflow.configRevision },
        event: { deliveryId: messageId, eventKey, name: "discord_request", action: selected },
        authorization: needsApproval ? { source: "approval" as const, evidenceRef: stableKey("discord-exec", transactionId, 1, 1) }
          : { source: "repository-policy" as const, evidenceRef: receipt },
        description: selected === "ISSUE_CREATE" ? `为 ${issueTargetRepository} 起草 Issue 并提交明确的草案审批。\n${scopeSummary}`
          : `${workflow.actions[selected]}\n${scope.pullRequestNumber ? `PR #${scope.pullRequestNumber}\n` : ""}${targetIssue ? `Issue #${targetIssue}\n` : ""}${scopeSummary}`,
      };
      const envelope: DiscordDispatchEnvelope = selected === "REVIEW" ? { ...data, action: selected, role: "review" }
        : { ...data, action: selected, role: "execution" };
      return runtime.dispatchDiscord(envelope, workflow, scope, needsApproval);
    },
    recover(turn: Turn, { transactionId, summary }: Record<string, unknown>) {
      verifyTurn(turn);
      if (typeof transactionId !== "string" || !/^[a-f0-9]{64}$/.test(transactionId)) throw new DurableError(400, "invalid_transaction");
      const approval = runtime.proposeRecovery(transactionId, turn.allowedRepos, requestText(summary));
      return { transactionId, approvalId: approval.approvalId };
    },
  };
}

export function dialogueDispatchTools(service: () => ReturnType<typeof dialogueDispatch> | undefined): ExtendDialogueTools {
  return resolveScope => [
    defineTool({
      name: "dispatch_repo_task", description: "在频道授权范围内派发仓库任务。用只读 CONSULT 委托目标仓专家查阅代码、设计或决策记录，核实冲突并给出推进建议。续派 CONSULT、EXEC 或 ISSUE_CREATE 时用 parentTransactionId 继承已授权交接。ISSUE_CREATE 起草新 Issue，可传 targetRepository，省略已有 Issue 和 PR 编号。每个人类回合最多派发两次。返回事务与可能的前置审批 ID。",
      parameters: { type: "object", additionalProperties: false, required: ["repository", "action", "summary"], properties: {
        repository: { type: "string" }, action: { enum: actions }, summary: { type: "string", maxLength: 1000 }, targetRepository: { type: "string" },
        title: { type: "string", maxLength: 120, description: "面向人类的一句话任务标题。完整执行指令写入 summary。" },
        pullRequestNumber: { type: "integer", minimum: 1, description: "仅在 REVIEW 或 CONSULT 针对已有 PR 时使用。" },
        issueNumber: { type: "integer", minimum: 1, description: "仅在 EXEC 或 CONSULT 针对已有 Issue 时使用。回复建单完成卡时使用该卡 Issue。" },
        parentTransactionId: { type: "string", pattern: "^[a-f0-9]{64}$", description: "续派 CONSULT、EXEC 或 ISSUE_CREATE 时传入可继承交接的已授权前序事务 ID。" },
      } }, replay: "safe", callers: ["model"],
      async execute(args, api, context) {
        try {
          const turn = await resolveScope(api, context, "dispatch_repo_task");
          const dispatcher = service();
          if (turn && dispatcher) {
            if (!turn.reserveDispatch()) return { isError: true, output: [{ type: "text", text: JSON.stringify({
              error: "dispatch_turn_limit", limit: 2, message: "当前人类回合已达到两次派发上限。请在下一条消息中继续。",
            }) }] };
            return { output: [{ type: "text", text: JSON.stringify(await dispatcher.dispatch(turn, args as Record<string, unknown>)) }] };
          }
        } catch (error) {
          if (error instanceof DurableError) return { isError: true, output: [{ type: "text", text: error.message }] };
        }
        return { isError: true, output: [{ type: "text", text: "当前回合无法提交仓库任务。" }] };
      },
    }),
    defineTool({
      name: "propose_tx_recovery", description: "提出当前频道内阻塞事务的恢复请求，由人类核实待对账的外部操作并明确批准。",
      parameters: { type: "object", additionalProperties: false, required: ["transactionId", "summary"], properties: {
        transactionId: { type: "string" }, summary: { type: "string", maxLength: 1000 },
      } }, replay: "safe", callers: ["model"],
      async execute(args, api, context) {
        try {
          const turn = await resolveScope(api, context, "propose_tx_recovery");
          const dispatcher = service();
          if (turn && dispatcher) return { output: [{ type: "text", text: JSON.stringify(dispatcher.recover(turn, args as Record<string, unknown>)) }] };
        } catch (error) {
          if (error instanceof DurableError) return { isError: true, output: [{ type: "text", text: error.message }] };
        }
        return { isError: true, output: [{ type: "text", text: "当前回合无法提交恢复提案。" }] };
      },
    }),
  ];
}
