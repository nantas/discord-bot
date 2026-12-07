import { redactBucketText, truncateUtf8, type BucketSecrets } from "./bucket_entries.ts";
import { truncateStructuredMarkdown } from "./human_text_guard.ts";

export type HandoffOption = { id: string; label: string; description?: string; recommended?: boolean };
export type HandoffEvidence = { label: string; url?: string; detail?: string };
export type Handoff = {
  intent?: "action" | "deferred" | "info";
  headline?: string;
  blockedBy?: string[];
  nextStep?: string;
  gate?: string; summary: string; question?: string; options?: HandoffOption[]; evidence?: HandoffEvidence[]; replyHint?: string;
};

function fields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key));
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0") &&
    (value.length <= limit || [...value].length <= limit);
}

function optionalText(value: unknown, limit: number) {
  return value === undefined || text(value, limit);
}

function option(value: unknown): value is HandoffOption {
  return fields(value, ["id", "label", "description", "recommended"]) &&
    typeof value.id === "string" && /^[A-Za-z0-9_-]{1,32}(?![\s\S])/.test(value.id) && text(value.label, 80) &&
    optionalText(value.description, 300) && (value.recommended === undefined || typeof value.recommended === "boolean");
}

function evidence(value: unknown): value is HandoffEvidence {
  return fields(value, ["label", "url", "detail"]) && text(value.label, 120) && optionalText(value.detail, 400) &&
    (value.url === undefined || typeof value.url === "string" && value.url.startsWith("https://") && !value.url.includes("\0"));
}

export function parseHandoff(value: unknown): Handoff | undefined {
  if (!fields(value, ["gate", "summary", "question", "options", "evidence", "replyHint", "intent", "headline", "blockedBy", "nextStep"]) || !text(value.summary, 2000) ||
    (value.intent !== undefined && value.intent !== "action" && value.intent !== "deferred" && value.intent !== "info") ||
    !optionalText(value.headline, 140) || !optionalText(value.nextStep, 240) ||
    (value.blockedBy !== undefined && (!Array.isArray(value.blockedBy) || value.blockedBy.length > 5 ||
      ![...value.blockedBy].every((item) => text(item, 160)))) ||
    !optionalText(value.gate, 120) || !optionalText(value.question, 1000) || !optionalText(value.replyHint, 300)) return;
  const { options, evidence: links } = value;
  if (options !== undefined && (!Array.isArray(options) || options.length < 1 || options.length > 4 ||
    ![...options].every(option) || new Set(options.map(({ id }) => id)).size !== options.length)) return;
  if (links !== undefined && (!Array.isArray(links) || links.length > 10 || ![...links].every(evidence))) return;
  return value as Handoff;
}

export function safeHandoffEvidenceUrl(url: string | undefined, sanitizeText: (value: string) => string) {
  if (!url || !/^https:\/\/(?!\/)[^\s<>\\\x00-\x1f\x7f]+$/u.test(url) || !URL.canParse(url)) return;
  const parsed = new URL(url);
  if (!parsed.username && !parsed.password && sanitizeText(url) === url) return url;
}

export function projectHandoffContext(handoff: Handoff, secrets: ReturnType<BucketSecrets>): Pick<Handoff, "summary" | "headline" | "nextStep" | "options" | "evidence"> {
  const clean = (value: string | undefined, bytes: number) => value === undefined ? undefined
    : truncateUtf8(redactBucketText(value, secrets), bytes);
  const projected = {
    summary: clean(handoff.summary, 6_000)!,
    ...(handoff.headline !== undefined && { headline: clean(handoff.headline, 420) }),
    ...(handoff.nextStep !== undefined && { nextStep: clean(handoff.nextStep, 720) }),
    ...(handoff.options && { options: handoff.options.map(({ id, label, description, recommended }) => ({
      id: clean(id, 96)!, label: clean(label, 200)!, description: clean(description, 420), recommended,
    })) }),
    ...(handoff.evidence && { evidence: handoff.evidence.map(({ label, detail, url }) => ({
      label: clean(label, 300)!, detail: clean(detail, 1_200),
      // Only complete, unchanged HTTPS URLs may be cited. Omit URLs that contain sensitive text.
      url: url && url.length <= 1_200 ? safeHandoffEvidenceUrl(url, value => redactBucketText(value, secrets)) : undefined,
    })) }),
  };
  const size = () => Buffer.byteLength(JSON.stringify(projected).replaceAll("<", "\\u003c"));
  while (size() > 16 * 1024 && projected.evidence?.length) projected.evidence.pop();
  while (size() > 16 * 1024 && projected.options?.length) projected.options.pop();
  if (size() > 16 * 1024) projected.summary = truncateUtf8(projected.summary, 800);
  return projected;
}

export function truncateHandoffText(value: string, limit: number, suffix = "") {
  return truncateStructuredMarkdown(value, limit, suffix);
}

export function formatHandoffFallback(handoff: Handoff, limit = 1800): string {
  const line = (value: string, max: number) => truncateHandoffText(value.replace(/\s+/g, " ").trim(), max, "…");
  const gate = handoff.gate ? `**交接** ${line(handoff.gate, 70)}\n` : "";
  const question = handoff.question ? `\n**问题** ${line(handoff.question, 220)}` : "";
  const hint = handoff.replyHint ? `\n**回复方式** ${line(handoff.replyHint, 130)}` : "";
  const options = handoff.options?.map(({ label, description, recommended }) =>
    `- ${line(label, 80)}${recommended ? "（推荐）" : ""}${description ? ` · ${line(description, 48)}` : ""}`).join("\n");
  const choices = options ? `\n**选项**\n${options}` : "";
  const fixed = gate.length + question.length + choices.length + hint.length;
  const summary = line(handoff.summary, Math.max(1, Math.min(700, limit - fixed - (handoff.evidence?.length ? 160 : 0))));
  let content = `${gate}${summary}${question}${choices}${hint}`;
  if (handoff.evidence?.length) {
    let sources = "\n**证据**";
    for (const { label, url, detail } of handoff.evidence) {
      const safeLabel = line(label, 85).replace(/[\[\]\\<>*_~`|]/g, "\\$&");
      const link = safeHandoffEvidenceUrl(url, value => value);
      const title = `\n- ${safeLabel}`;
      const folded = link ? `\n- [${safeLabel}](<${link}>)` : title;
      const note = detail ? ` · ${line(detail, 85)}` : "";
      if (content.length + sources.length + title.length > limit) break;
      sources += content.length + sources.length + folded.length <= limit ? folded : title;
      if (content.length + sources.length + note.length <= limit) sources += note;
    }
    if (sources.includes("\n- ")) content += sources;
  }
  return truncateHandoffText(content || "交接", limit, "…");
}
