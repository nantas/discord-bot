const banner = /^> (?:🛡️ \*\*\[Human-Authorized Agent Action\]\*\*|🤖 \*\*\[Autonomous Bot Action\]\*\*)/;

export type IssueContractOptions = { namespace?: string };

// A configured namespace mirrors the target repo tool: only its own markers open a contract and
// only its own markers count as duplicates. Without a namespace the historical generic header
// stays accepted so existing workflows keep working.
type ContractPattern = { header: RegExp; duplicate: RegExp };

function contractPattern(namespace: string | undefined): ContractPattern | undefined {
  if (namespace === undefined) {
    const header = /<!-- (?:[a-z][a-z0-9-]*-)?contract:v1\b/;
    return { header, duplicate: header };
  }
  // Reject anything that cannot be written verbatim into a regex or an HTML comment.
  if (!/^[a-z][a-z0-9-]*$/.test(namespace)) return;
  return { header: new RegExp(`<!-- ${namespace}-contract:v1\\b`), duplicate: new RegExp(`<!-- ${namespace}-contract:`) };
}

function hasBareContractHeader(text: string, header: RegExp, blockHeader: RegExp) {
  if (!header.test(text)) return false;
  const ticks = [...text.matchAll(/`+/g)].map(match => {
    let before = match.index;
    while (text[before - 1] === "\\") before--;
    return { start: match.index, length: match[0].length, escaped: (match.index - before) % 2 };
  });
  // Inside a code span, a backslash does not escape its closing delimiter.
  const nextByLength = new Map<number, number>();
  const closers = new Array<number | undefined>(ticks.length);
  for (let index = ticks.length - 1; index >= 0; index--) {
    const { length, escaped } = ticks[index];
    closers[index] = nextByLength.get(length - escaped);
    nextByLength.set(length, index);
  }
  let start = 0;
  for (let index = 0; index < ticks.length; index++) {
    const end = closers[index];
    if (end === undefined) continue;
    if (header.test(text.slice(start, ticks[index].start + ticks[index].escaped))) return true;
    start = ticks[end].start + ticks[end].length;
    index = end;
  }
  return header.test(text.slice(start));
}

function hasDuplicateHeader(lines: string[], firstLine: number, { duplicate: header }: ContractPattern) {
  const blockHeader = new RegExp(`^ {0,3}${header.source}`);
  const bare = (text: string) => hasBareContractHeader(text, header, blockHeader);
  let fence: { marker: string; depth: number } | undefined;
  let paragraphDepth = 0;
  const paragraph: string[] = [];
  const flush = () => {
    const found = bare(paragraph.join("\n"));
    paragraph.length = 0;
    return found;
  };
  for (let index = firstLine; index < lines.length; index++) {
    const prefix = /^(?: {0,3}> ?)*/.exec(lines[index])![0];
    const depth = prefix.match(/>/g)?.length ?? 0;
    const line = lines[index].slice(prefix.length);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && depth < fence.depth) fence = undefined;
    if (fence) {
      if (depth === fence.depth && marker && marker[1][0] === fence.marker[0] &&
        marker[1].length >= fence.marker.length && /^[ \t]*$/.test(marker[2])) fence = undefined;
      continue;
    }
    // A quoted paragraph can continue lazily without repeating all its quote markers.
    if (depth > paragraphDepth && flush()) return true;
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      if (flush()) return true;
      fence = { marker: marker[1], depth };
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      if (flush()) return true;
      continue;
    }
    if (/^(?: {4}| {0,3}\t)/.test(line) && paragraph.length === 0) continue;
    if (blockHeader.test(line)) return true;
    if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/.test(line)) {
      if (flush() || bare(line)) return true;
      continue;
    }
    if (paragraph.length === 0) paragraphDepth = depth;
    paragraph.push(line);
  }
  return flush();
}

export function readIssueContractHash(body: unknown, { namespace }: IssueContractOptions = {}): string | undefined {
  if (typeof body !== "string") return;
  const pattern = contractPattern(namespace);
  if (!pattern) return;
  const lines = body.split(/\r\n?|\n/);
  let index = 0;
  const skipBlankLines = () => {
    while (/^[ \t]*$/.test(lines[index] ?? "non-blank")) index++;
  };
  skipBlankLines();
  if (lines[index]?.trimEnd() === "<!-- pi-agent-turn -->") {
    const provenance = lines[++index]?.trimEnd() ?? "";
    const prefix = "<!-- pi-provenance: ";
    if (!provenance.startsWith(prefix) || provenance.includes("<!--", prefix.length) ||
      !provenance.endsWith("-->") || provenance.indexOf("-->", prefix.length) !== provenance.length - 3) return;
    index++;
    skipBlankLines();
    if (banner.test(lines[index] ?? "")) {
      while (lines[index]?.startsWith("> ")) index++;
      skipBlankLines();
    }
  }
  const opening = lines[index];
  if (!opening || pattern.header.exec(opening)?.[0] !== opening) return;

  const fields = new Map<string, string>();
  for (index++; index < lines.length && !/^-->[ \t]*$/.test(lines[index]); index++) {
    const field = /^(kind|base_sha|contract_hash|source_ref): (\S.*)$/.exec(lines[index]);
    if (!field) return;
    const [, key, value] = field;
    if (fields.has(key) || value.trimEnd() !== value || /<!--|-->|[\v\f\x1c-\x1e\x85\u2028\u2029]/.test(value)) return;
    fields.set(key, value);
  }
  if (index === lines.length || !/^[a-z][a-z0-9-]*$/.test(fields.get("kind") ?? "") ||
    !/^[a-f0-9]{40}$/.test(fields.get("base_sha") ?? "")) return;
  const hash = fields.get("contract_hash");
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return;

  return hasDuplicateHeader(lines, index + 1, pattern) ? undefined : hash;
}
