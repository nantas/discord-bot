import { addAbortListener } from "node:events";

export type HumanSurface = "handoff-card" | "dialogue" | "announce" | "digest" | "release" | "deployment";
export type GuardIssue =
  | "empty_text" | "unallowed_url" | "unclosed_code_fence" | "broken_markdown_link" | "unconfirmed_merged_claim"
  | "unexpected_mention" | "unexpected_event_count"
  | "wall_of_text" | "leading_hash_or_raw_url" | "em_dash" | "ascii_quote_in_cn" | "ai_slop_phrase"
  | "decorative_emoji" | "redundant_escape" | "restated_bold_label" | "raw_long_url" | "prose_colon";
export type GuardOptions = {
  surface: HumanSurface;
  allowedUrls?: Iterable<string>;
  /** Prefixes that cover a whole repository namespace, such as `https://github.com/owner/repo/`. */
  allowedUrlPrefixes?: Iterable<string>;
  forbidMergedClaim?: boolean;
  confirmedMergeUrls?: ReadonlySet<string>;
  confirmedMergedPrNumbers?: ReadonlySet<number>;
  hasUnmergedPrs?: boolean;
  expectedEventCount?: number;
  maxLength?: number;
  sanitizeText?: (value: string) => string;
};
export type GuardResult = { ok: boolean; needsRewrite: boolean; text: string; issues: GuardIssue[] };

const omission = "\n……（其余内容已省略）";
const linkPattern = () => /!?\[(?:\\[^\n]|[^\]\\\n])*\]\([ \t]*(?:<[^<>\s]+>|(?:[^()\s<>]|\([^()\s<>]*\))+)[ \t]*\)/g;
const inlineCodePattern = () => /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;
const blank = (value: string) => value.replace(/[^\n]/g, " ");
const hashPattern = () => /(?<![a-z0-9_])[a-f0-9]{40,64}(?![a-z0-9_])/gi;

const anglePattern = /<(https?:\/\/[^<>\s]+)>/i;
const barePattern = /https?:\/\/[^\s<>"“”`\[\]\\，。！？；：、（）]+/i;

function urlSpans(value: string) {
  const pattern = new RegExp(`(${linkPattern().source})|${anglePattern.source}|(${barePattern.source})`, "gi");
  return Array.from(value.matchAll(pattern), match => {
    const [raw, link, angle, bare] = match;
    const index = match.index;
    if (link) {
      const separator = link.lastIndexOf("](");
      const label = link.slice(link.indexOf("[") + 1, separator);
      const url = link.slice(separator + 2, -1).trim().replace(/^<|>$/g, "");
      return { url, label, index, end: index + raw.length, bare: false };
    }
    if (angle) return { url: angle, index, end: index + raw.length, bare: false };
    let url = bare!;
    while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1);
    url = url.replace(/[.,;:!?]+$/, "");
    return { url, index, end: index + url.length, bare: true };
  });
}

export function extractUrls(value: string): string[] {
  return urlSpans(value).flatMap(({ url, label }) => [
    ...(/^https?:\/\//i.test(url) ? [url] : []), ...(label ? extractUrls(label) : []),
  ]);
}

type Fence = { open: string; close: string; start: number };
function scanFences(value: string, inside?: (start: number, end: number) => void): Fence | undefined {
  let fence: Fence | undefined;
  for (const match of value.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)/gm)) {
    const [, marker, suffix] = match as RegExpMatchArray & [string, string, string];
    if (!fence) fence = { start: match.index, open: match[0], close: marker };
    else if (marker[0] === fence.close[0] && marker.length >= fence.close.length && !suffix.trim()) {
      inside?.(fence.start, match.index + match[0].length);
      fence = undefined;
    }
  }
  if (fence) inside?.(fence.start, value.length);
  return fence;
}

function outsideCode(value: string) {
  let start = 0;
  const parts: string[] = [];
  scanFences(value, (from, to) => {
    parts.push(value.slice(start, from), blank(value.slice(from, to)));
    start = to;
  });
  return (parts.join("") + value.slice(start)).replace(inlineCodePattern(), blank);
}

export function cleanEmptySlotArtifacts(value: string) {
  return value.replace(/(基线|提交|哈希|版本)[ \t]+([。！？!?.,;；，])/g, "$1$2")
    .replace(/[ \t]*·[ \t]*(?=[。！？!?.,;；，]|$)/gm, "");
}

export function shortenHexHashesForProse(value: string) {
  const prose = outsideCode(value).replace(linkPattern(), blank).replace(/https?:\/\/[^\s<>]+/gi, blank);
  for (const match of [...prose.matchAll(hashPattern())].reverse()) {
    value = value.slice(0, match.index) + `\`${match[0].slice(0, 7)}\`` + value.slice(match.index + match[0].length);
  }
  return value;
}

const prReference = () => /\/pull\/(\d+)|(?:\bPR|拉取请求)\s*#?\s*(\d+)|#(\d+)/gi;

function hasUnconfirmedMerge(outside: string, options: GuardOptions) {
  const confirmed = options.confirmedMergedPrNumbers ?? new Set([...options.confirmedMergeUrls ?? []]
    .flatMap(url => /\/pull\/(\d+)/.exec(url)?.[1] ?? []).map(Number));
  const claimsMerge = (line: string) => /(?:已(?:经)?\s*(?:(?:成功|确认|完成)\s*)?合并|合并\s*(?:完成|成功|[了到入])|完成\s*合并|合入|\bmerged\b(?!\s*[:=]\s*false)|(?:^|\s)合并(?=\s*\[))/i.test(
    line.replace(/(?:尚未|并未|并没有|没有|不会|未曾|未被|未见|从未|未|无|不|没有确认|并非)\s*(?:(?:成功|确认|完成|发生|执行)\s*)?(?:合并|合入)(?:了)?|(?:not|never|no)\s+(?:been\s+)?merged/gi, ""));
  const subjects = (visible: string, original: string) => {
    const numbers = [...visible.matchAll(prReference())].map(match => Number(match[1] ?? match[2] ?? match[3]));
    const urls = extractUrls(original);
    numbers.push(...urls.flatMap(url => [...url.matchAll(/\/pull\/(\d+)/g)].map(match => Number(match[1]))));
    return { numbers, urls: urls.filter(url => /\/pull\/\d+(?:$|[#?])/.test(url)) };
  };
  const unconfirmed = ({ numbers, urls }: ReturnType<typeof subjects>) => options.forbidMergedClaim ||
    (!numbers.length && (options.hasUnmergedPrs || !confirmed.size)) || numbers.some(number => !confirmed.has(number)) ||
    (options.confirmedMergeUrls !== undefined && urls.some(url => !options.confirmedMergeUrls!.has(url)));

  return outside.split("\n").some(line => {
    // Keep punctuation in links out of parenthetical, sentence, and comma boundaries.
    let tokenPrefix = "\0";
    while (line.includes(tokenPrefix)) tokenPrefix += "\0";
    const links = urlSpans(line);
    const masked = links.reduceRight((text, { index, end }, position) =>
      text.slice(0, index) + tokenPrefix + position + "\0" + text.slice(end), line);
    const token = new RegExp(tokenPrefix + "(\\d+)\0", "g");
    const restore = (text: string, labelsOnly = false) => text.replace(token, (_, position) => {
      const { index, end, label } = links[Number(position)]!;
      return labelsOnly ? (label === undefined ? " " : "[" + label + "]") : line.slice(index, end);
    });
    const isBareSubjectSegment = (segment: string, merged: boolean) => {
      const predicate = segment.replace(token, "").replace(prReference(), "").replace(/以及|还有|和|与|及|跟/g, "");
      return !merged && (predicate.match(/[\p{Script=Han}a-z]/giu)?.length ?? 0) < 2;
    };
    const spans: string[] = [];
    let prose = masked;
    const parenthetical = /（([^（）()]+)）|\(([^（）()]+)\)/g;
    while (parenthetical.test(prose)) {
      prose = prose.replace(parenthetical, (_, fullwidth, ascii) => {
        const inner = fullwidth ?? ascii;
        if (isBareSubjectSegment(inner, claimsMerge(restore(inner, true)))) return ` ${inner} `;
        spans.push(inner);
        return " ";
      });
    }
    spans.push(prose);
    return spans.some(span => span.split(/[\n。！？!?；;]+/).some(sentence => {
      if (!claimsMerge(restore(sentence, true))) return false;
      const pending: ReturnType<typeof subjects> = { numbers: [], urls: [] };
      for (const segment of sentence.split(/[，,、]+/)) {
        const visible = restore(segment, true);
        const { numbers, urls } = subjects(visible, restore(segment));
        pending.numbers.push(...numbers);
        pending.urls.push(...urls);
        const merged = claimsMerge(visible);
        if (isBareSubjectSegment(segment, merged)) continue;
        if (merged && unconfirmed(pending)) return true;
        pending.numbers.length = 0;
        pending.urls.length = 0;
      }
      return false;
    }));
  });
}

function safeUrl(url: string) {
  if (!/^https?:\/\/[^\s<>\\\p{Cc}]+$/iu.test(url) || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return !parsed.username && !parsed.password;
}

export function guardHumanText(value: string, options: GuardOptions): GuardResult {
  const hard: GuardIssue[] = [];
  const soft: GuardIssue[] = [];
  let text: string;
  try { text = cleanEmptySlotArtifacts((options.sanitizeText ?? (input => input))(value).trim().toWellFormed()); }
  catch { return { ok: false, needsRewrite: false, text: "", issues: ["empty_text"] }; }
  const outside = outsideCode(text);
  const links = linkPattern();
  const linked = outside.replace(links, blank).replace(/<https?:\/\/[^<>\s]+>/gi, blank);
  const allowed = options.allowedUrls && new Set(options.allowedUrls);
  const prefixes = options.allowedUrlPrefixes ? [...options.allowedUrlPrefixes].map(prefix => prefix.toLowerCase()) : undefined;
  const permittedUrl = (url: string) => allowed?.has(url) || prefixes?.some(prefix => url.toLowerCase().startsWith(prefix));
  const whitelisted = !!allowed || !!prefixes?.length;
  if (extractUrls(text).some(url => !safeUrl(url) || whitelisted && !permittedUrl(url)) || /(?:\]\(|<)\s*(?:javascript|data|file|discord|mailto):/i.test(outside)) hard.push("unallowed_url");
  if (!text.trim()) hard.push("empty_text");
  if (scanFences(text)) hard.push("unclosed_code_fence");
  if (/(?<!\\)\]\s*\(|\[[^\]\n]*\]\s*:\s*\S|<https?:\/\/[^<>\n]*(?:\n|$)/im.test(linked)) hard.push("broken_markdown_link");
  for (const match of outside.matchAll(linkPattern())) {
    const destination = match[0].slice(match[0].lastIndexOf("](") + 2, -1).trim().replace(/^<|>$/g, "");
    if (!safeUrl(destination)) {
      if (!hard.includes("unallowed_url")) hard.push("unallowed_url");
      break;
    }
  }
  const prose = linked.replace(/https?:\/\/[^\s<>]+/gi, blank);
  if (/(?<!\\)<(?:@!?|@&|#)\d+>|(?<!\\)@(?:everyone|here)\b/i.test(outside)) hard.push("unexpected_mention");
  if ((options.forbidMergedClaim || options.confirmedMergeUrls || options.confirmedMergedPrNumbers || options.hasUnmergedPrs) &&
    hasUnconfirmedMerge(outside, options)) hard.push("unconfirmed_merged_claim");
  if (options.expectedEventCount !== undefined && [...prose.matchAll(/(?:本批(?:次)?\s*(?:(?:总|共)计|共有|共|有)|事件(?:总数|合计)\s*[为：:]?)\s*([0-9０-９]+)\s*(?:条|项|个|件)/g)]
    .some(([, count]) => Number(count!.normalize("NFKC")) !== options.expectedEventCount)) hard.push("unexpected_event_count");
  if (prose.split(/\n+/).some(line => !/^\s*(?:[-*+•]|\d+[.)])\s/.test(line) && line.trim().length > 260 && (line.match(/[。！？.!?](?=\s|$|[^\d\s])/g)?.length ?? 0) >= 4)) soft.push("wall_of_text");
  const lead = outside.split("\n").find(line => line.trim())?.slice(0, 50) ?? "";
  if (options.surface === "handoff-card" && ([...lead.matchAll(hashPattern())].length > 0 || urlSpans(lead).some(span => span.bare))) soft.push("leading_hash_or_raw_url");
  if (/—/.test(prose)) soft.push("em_dash");
  if (prose.split("\n").some(line => /\p{Script=Han}/u.test(line) && /"[^"\n]+"/.test(line))) soft.push("ascii_quote_in_cn");
  if (/本质是|不是[^。！？\n]{1,100}而是|值得注意的是|赋能|抓手|闭环/.test(prose)) soft.push("ai_slop_phrase");
  // Protocol status badges carry state. Anything else is decoration.
  if (/[\p{Extended_Pictographic}\p{Regional_Indicator}]|[0-9#*]\uFE0F?\u20E3/u.test(prose.replace(/[\u{1F534}\u{1F7E0}\u{1F535}\u26AA\u26A0\u{1F195}\u{1F504}\u{1F7E3}\u2705\u274C\u{1F4AC}\u2B06\u{1F4E6}]\uFE0F?/gu, ""))) soft.push("decorative_emoji");
  if (/\\#/.test(prose)) soft.push("redundant_escape");
  if (/\*\*([^*\n：:]{1,20})[：:]?\*\*[：:]?\s*\1/.test(prose)) soft.push("restated_bold_label");
  if (urlSpans(linked).some(({ url, bare }) => bare && url.length > 60)) soft.push("raw_long_url");
  if (/\p{Script=Han}[：:]\s*\S/u.test(prose)) soft.push("prose_colon");
  if (!hard.length && options.maxLength !== undefined) text = truncateStructuredMarkdown(text, options.maxLength, omission).trim();
  if (!text.trim() && !hard.includes("empty_text")) hard.push("empty_text");
  return { ok: !hard.length, needsRewrite: !!soft.length, text, issues: [...hard, ...soft] };
}

const feedback: Record<GuardIssue, string> = {
  empty_text: "给出有事实依据的短消息", unallowed_url: "删除白名单之外的链接，原样复制可用链接", unexpected_mention: "删除 Discord 提及、频道引用和群体提及",
  unclosed_code_fence: "闭合代码围栏", broken_markdown_link: "修复链接或去掉链接语法",
  unconfirmed_merged_claim: "只陈述已核实的状态，不把关闭写成合并",
  unexpected_event_count: "只使用已确认的批次事件总数",
  wall_of_text: "结论先行，其余内容分成短段或分点", leading_hash_or_raw_url: "把长哈希和原始 URL 移到后面",
  em_dash: "删掉长破折号，改成短句", ascii_quote_in_cn: "中文正文使用全角引号",
  ai_slop_phrase: "删去套话和宽泛术语", decorative_emoji: "删去装饰性表情",
  redundant_escape: "去掉编号井号前的转义", restated_bold_label: "删去重复标签",
  raw_long_url: "用 [短标签](<url>) 收起长链接", prose_colon: "用短句表达冒号前后的关系",
};

export function formatRewriteFeedback(issues: readonly GuardIssue[]) {
  return issues.map(issue => `- ${feedback[issue]}`).join("\n");
}

export function stripUnallowedUrls(value: string, allowedUrls: Iterable<string> | undefined, allowedUrlPrefixes?: Iterable<string>) {
  const allowed = new Set(allowedUrls ?? []);
  const prefixes = [...(allowedUrlPrefixes ?? [])].map(prefix => prefix.toLowerCase());
  const permitted = (url: string) => allowed.has(url) || prefixes.some(prefix => url.toLowerCase().startsWith(prefix));
  let text = value;
  let omitted = 0;
  for (const { url, label, index, end } of urlSpans(value).reverse()) {
    const labelUrls = extractUrls(label ?? "");
    const omittedHere = Number(!safeUrl(url) || !permitted(url)) + labelUrls.filter(link => !safeUrl(link) || !permitted(link)).length;
    if (!omittedHere) continue;
    let before = text.slice(0, index);
    const pointer = /(?:参考链接|详见链接|原文链接|相关链接|链接|详见|参见|另见|(?<![\p{L}\p{N}])见)[ \t]*[：:]?[ \t]*$/u.exec(before);
    const replacement = label !== undefined && !pointer && !labelUrls.length ? label : "";
    let after = text.slice(end);
    if (pointer) {
      before = before.slice(0, pointer.index);
      after = after.replace(/^[ \t]*[。！!?？]?(?=\s|$)/, "");
    }
    if (!replacement) {
      for (const marker of ["**", "__", "~~", "*"]) {
        const left = before.replace(/[ \t]+$/, "");
        const right = after.replace(/^[ \t]+/, "");
        if (left.endsWith(marker) && right.startsWith(marker)) {
          before = left.slice(0, -marker.length);
          after = right.slice(marker.length);
        }
      }
      const lineStart = before.lastIndexOf("\n") + 1;
      const leading = /^[ \t]*(?:[-*+][ \t]+)?$/.test(before.slice(lineStart));
      if (leading) after = after.replace(/^[ \t]*[,，、;；:：。.!！?？]+[ \t]*/, "");
      if (/^[ \t]*\r?(?:\n|$)/.test(after)) {
        before = before.replace(/[ \t]*[,，、;；:：]+[ \t]*$/, "");
        if (/^[ \t]*[-*+][ \t]*$/.test(before.slice(lineStart))) {
          before = before.slice(0, lineStart);
          after = after.replace(/^[ \t]*\r?\n/, "");
        }
      } else if (/[,，、;；:：][ \t]*$/.test(before)) {
        after = after.replace(/^[ \t]*[,，、;；:：]+/, "");
      }
    }
    text = before + replacement + after;
    omitted += omittedHere;
  }
  return omitted ? [text.trim(), `（已移除 ${omitted} 条未核验链接）`].filter(Boolean).join("\n\n") : value;
}

export type RewriteHumanText = (input: { draft: string; issues: readonly GuardIssue[]; grounded: unknown }, signal: AbortSignal) => Promise<string | undefined>;

export async function withinHumanTextDeadline<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  using listener = addAbortListener(signal, () => aborted.reject(signal.reason));
  return Promise.race([aborted.promise, Promise.resolve().then(work)]);
}

export async function guardWithHumanRewrite(draft: string, options: GuardOptions, grounded: unknown,
  rewrite: RewriteHumanText | undefined, signal: AbortSignal) {
  const result = guardHumanText(draft, options);
  if (!result.ok) return;
  if (!rewrite || !result.needsRewrite) return result.text;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const replacement = await withinHumanTextDeadline(() => rewrite({ draft: result.text, issues: result.issues, grounded }, bounded), bounded);
    if (replacement !== undefined) {
      const checked = guardHumanText(replacement, options);
      if (checked.ok) return checked.text;
    }
  } catch {
    // Expected deadline or model failure. The caller owns the deterministic fallback.
  }
}

function protectedRanges(value: string) {
  return [...value.matchAll(linkPattern()), ...value.matchAll(inlineCodePattern()), ...value.matchAll(/<https?:\/\/[^<>\s]+>|https?:\/\/[^\s<>\[\]`"“”，。！？；：、（）]+|^ {0,3}(?:`{3,}|~{3,})[^\n]*/gim)]
    .map(match => ({ start: match.index, end: match.index + match[0].length }));
}

function clipped(value: string, limit: number) {
  return value.slice(0, Math.max(0, limit)).replace(/[\uD800-\uDBFF]$/, "");
}

function cutAt(value: string, max: number) {
  const ranges = protectedRanges(value);
  const allowed = (index: number) => !ranges.some(({ start, end }) => start < index && index < end);
  const lastBoundary = (pattern: RegExp) => {
    let boundary = 0;
    for (const match of value.slice(0, max).matchAll(pattern)) {
      const end = match.index + match[0].length;
      if (allowed(end)) boundary = end;
    }
    return boundary;
  };
  // A clean boundary is worth keeping only when it does not waste the remaining budget.
  const comfortable = Math.floor(max * 0.6);
  for (const pattern of [/\n\n/g, /\n/g, /[。！？!?]/g]) {
    const boundary = lastBoundary(pattern);
    if (boundary >= comfortable) return boundary;
  }
  let end = clipped(value, max).length;
  while (end > 0 && !allowed(end)) end--;
  return clipped(value, end).length;
}

function closingFence(value: string) {
  const open = scanFences(value);
  return open ? `\n${open.close}` : "";
}

export function truncateStructuredMarkdown(value: string, limit: number, suffix = "") {
  if (limit <= 0) return "";
  value = value.toWellFormed();
  const close = closingFence(value);
  if (value.length + close.length <= limit) return value + close;
  const ending = clipped(suffix, limit).trimStart() === suffix.trimStart() ? suffix : "";
  let max = limit - ending.length;
  while (max > 0) {
    const end = cutAt(value, max);
    const part = value.slice(0, end).trimEnd();
    const fence = closingFence(part);
    const endsAtFence = fence || /(?:^|\n) {0,3}(?:`{3,}|~{3,})$/.test(part);
    const separator = endsAtFence && ending && !ending.startsWith("\n") ? "\n" : "";
    if (part.length + fence.length + separator.length + ending.length <= limit) return part + fence + separator + ending;
    max = end - 1;
  }
  return ending.trimStart();
}

export function chunkStructuredMarkdown(value: string, limit: number): string[] {
  if (limit <= 0) return [];
  const chunks: string[] = [];
  let remaining = value.toWellFormed();
  let reopen = "";
  while (remaining.length) {
    const source = reopen + remaining;
    const close = closingFence(source);
    if (source.length + close.length <= limit) {
      chunks.push(source + close);
      break;
    }
    let end = cutAt(source, limit);
    let part = source.slice(0, end).trimEnd();
    while (end > reopen.length && part.length + closingFence(part).length > limit) {
      end = cutAt(source, end - 1);
      part = source.slice(0, end).trimEnd();
    }
    if (end <= reopen.length) {
      const overlong = protectedRanges(source).find(range => range.start <= reopen.length && range.end > limit);
      const skipped = overlong?.end ?? (reopen.length || source.length);
      chunks.push(clipped("（已省略一段超长内容）", limit));
      remaining = source.slice(skipped).replace(/^\n+/, "");
      if (!overlong) reopen = "";
      continue;
    }
    const open = scanFences(part);
    chunks.push(part + closingFence(part));
    remaining = source.slice(end).replace(/^\n+/, "");
    reopen = open ? `${open.open}\n` : "";
  }
  return chunks;
}
