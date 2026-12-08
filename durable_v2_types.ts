export type WorkTerminalDisposition = "handed_off" | "stopped";

/** 只保存身份与终态处置。不保存 running、parked 或 waiting-human。 */
export interface WorkIndexRecord {
  workId: string;
  repository: string;
  target: string | null;
  anchorTaskId: string;
  childConversationId: string;
  discordScopeId: string;
  disposition: WorkTerminalDisposition | null;
}

export interface EffectRecord {
  effectId: string;
  workId: string;
  intent: string;
  canonicalPayloadSummary: string;
  approvalRef: string | null;
  remoteReceipt: string | null;
  /** 无法判断时保持 unknown，禁止写成第二条外部对象。 */
  settlement: "open" | "receipt" | "unknown";
}

export type HumanGateKind = "decision" | "approval" | "input";
export type HumanGateEntry = "ask_operator" | "apply_change";

export interface HumanGateVerbatim {
  title: string;
  prompt: string;
  options: readonly { id: string; label: string }[];
  diff: string | null;
  draft: string | null;
  pullRequest: string | null;
  sha: string | null;
  command: string | null;
  blastRadius: string | null;
  /** 未识别外部门禁的原始类型。recognized 为 true 时必须是 null。 */
  rawExternalKind: string | null;
  /** 未识别外部门禁脱敏后的全文。recognized 为 true 时必须是 null。 */
  rawRedactedPayload: string | null;
}

export interface HumanGatePayload {
  gateId: string;
  kind: HumanGateKind;
  /** false 时先脱敏，再整段作为 verbatim_required 交付，禁止降级。 */
  recognized: boolean;
  verbatimRequired: HumanGateVerbatim;
  /** 只允许背景摘要和推荐理由，不进入 payloadHash。 */
  botProcessable: { background: string | null; rationale: string | null };
  payloadHash: string;
  targetRef: string | null;
}

export interface HumanGateRequest {
  gateId: string;
  workId: string;
  entry: HumanGateEntry;
  payload: HumanGatePayload;
}

/** 回送是驻留信号。不是模型改写后的自由文本。 */
export interface HumanGateReply {
  gateId: string;
  payloadHash: string;
  actorId: string;
  sha: string | null;
  optionId: string | null;
  inputText: string | null;
}

/** 本地路径来自注册表。能力正文来自目标仓文件，不写回注册表。 */
export interface RepoInstructionContext {
  repository: string;
  localPath: string;
  agentsPath: string;
  promptPaths: readonly string[];
}

export interface SemanticToolHostContract {
  readonly tools: readonly [
    "inspect",
    "start_work",
    "send_work",
    "follow_up",
    "stop_work",
    "apply_change",
    "ask_operator",
    "collaborate_local",
  ];
}
