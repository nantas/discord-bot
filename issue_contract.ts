const banner = /^> (?:🛡️ \*\*\[Human-Authorized Agent Action\]\*\*|🤖 \*\*\[Autonomous Bot Action\]\*\*)/;

export type IssueContractOptions = { namespace?: string; kinds?: readonly string[] };

// Without a namespace the historical generic header stays accepted so existing workflows keep working.
const genericHeader = /<!-- (?:[a-z][a-z0-9-]*-)?contract:v1\b/;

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

function hasDuplicateHeader(lines: string[], firstLine: number, header: RegExp) {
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

// A configured namespace mirrors the target repo tool (`tools/ticket.py` reading a CommonMark AST):
// only its own markers open a contract and only its own *real* HTML comments count as duplicates.
// Code, escapes, link metadata, image descriptions, autolinks, tag attributes and non-comment HTML
// blocks are not comments there, so they are blanked before searching for the namespace marker.
const asciiPunctuation = /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/;
const autolink = /^<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^<>\x00-\x20]*>/;
const emailAutolink = /^<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/;
// markdown-it's inline HTML grammar (common/html_re.py): `<!-->` / `<!--->` shortcuts, or a body whose
// only `--` runs are followed by something other than `>`, closed by the first `-->`.
const htmlComment = /^<!---?>|^<!--(?:[^-]|-[^-]|--[^>])*-->/;
const htmlProcessing = /^<\?[\s\S]*?\?>/;
const htmlDeclaration = /^<![A-Za-z][^>]*>/;
const htmlCdata = /^<!\[CDATA\[[\s\S]*?\]\]>/;
const tagName = "[A-Za-z][A-Za-z0-9-]*";
const attribute = "\\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\\s*=\\s*(?:[^\\s\"'=<>`]+|\"[^\"]*\"|'[^']*'))?";
const openTag = new RegExp(`^<${tagName}(?:${attribute})*\\s*/?>`);
const closingTag = new RegExp(`^</${tagName}\\s*>`);
const blockTags = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[123456]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const blankLine = /^[ \t]*$/;
// CommonMark HTML block start conditions 1–7. Types 1–5 run until their end marker, 6–7 until a blank
// line, and only type 7 cannot interrupt a paragraph.
const htmlBlocks: { start: RegExp; end: RegExp; interrupt: boolean; comment: boolean }[] = [
  { start: /^ {0,3}<(?:script|pre|style|textarea)(?=[\s>]|$)/i, end: /<\/(?:script|pre|style|textarea)>/i, interrupt: true, comment: false },
  { start: /^ {0,3}<!--/, end: /-->/, interrupt: true, comment: true },
  { start: /^ {0,3}<\?/, end: /\?>/, interrupt: true, comment: false },
  { start: /^ {0,3}<![A-Z]/, end: />/, interrupt: true, comment: false },
  { start: /^ {0,3}<!\[CDATA\[/, end: /\]\]>/, interrupt: true, comment: false },
  { start: new RegExp(`^ {0,3}</?(?:${blockTags})(?=[\\s/>]|$)`, "i"), end: blankLine, interrupt: true, comment: false },
  { start: new RegExp(`^ {0,3}(?:${openTag.source.slice(1)}|${closingTag.source.slice(1)})[ \\t]*$`), end: blankLine, interrupt: false, comment: false },
];

function backtickRun(source: string, at: number) {
  let length = 0;
  while (source[at + length] === "`") length++;
  return length;
}

function closingBacktickRun(source: string, from: number, length: number) {
  let index = from;
  while (index < source.length) {
    if (source[index] !== "`") { index++; continue; }
    const run = backtickRun(source, index);
    if (run === length) return index;
    index += run;
  }
  return -1;
}

// Returns the index of the `]` closing the label opened just before `start`, or -1. Labels are at
// most 999 characters long, which also bounds the scan.
function labelEnd(source: string, start: number) {
  let depth = 1;
  for (let index = start; index < Math.min(source.length, start + 999);) {
    const character = source[index];
    if (character === "\\") { index += 2; continue; }
    if (character === "`") {
      const run = backtickRun(source, index);
      const close = closingBacktickRun(source, index + run, run);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (character === "[") depth++;
    else if (character === "]" && --depth === 0) return index;
    index++;
  }
  return -1;
}

function skipInlineWhitespace(source: string, at: number) {
  let index = at;
  let newlines = 0;
  while (index < source.length && /[ \t\n]/.test(source[index])) {
    if (source[index] === "\n" && ++newlines > 1) break;
    index++;
  }
  return index;
}

// Returns the index after the `)` of a valid inline link destination and optional title, or -1.
function inlineDestinationEnd(source: string, open: number) {
  let index = skipInlineWhitespace(source, open + 1);
  let end;
  if (source[index] === "<") {
    end = index + 1;
    while (end < source.length && source[end] !== ">" && source[end] !== "\n") end += source[end] === "\\" ? 2 : 1;
    if (source[end] !== ">") return -1;
    index = end + 1;
  } else {
    let depth = 0;
    end = index;
    while (end < source.length) {
      const character = source[end];
      if (character === "\\") { end += 2; continue; }
      if (character === "(") depth++;
      else if (character === ")") { if (depth === 0) break; depth--; }
      else if (/[ \t\n]/.test(character)) break;
      end++;
    }
    if (end === index) return -1;
    index = end;
  }
  index = skipInlineWhitespace(source, index);
  const title = source[index];
  if (title === "\"" || title === "'" || title === "(") {
    const closer = title === "(" ? ")" : title;
    end = index + 1;
    while (end < source.length && source[end] !== closer) end += source[end] === "\\" ? 2 : 1;
    if (end >= source.length) return -1;
    index = skipInlineWhitespace(source, end + 1);
  }
  return source[index] === ")" ? index + 1 : -1;
}

// The text after a type 2 block's closer is raw HTML, parsed by Python's `html.parser` in the target
// tool: backslashes, backticks and link syntax mean nothing there, only comments and tags do.
function htmlTailCommentCount(tail: string, marker: string) {
  let count = 0;
  for (let index = 0; index < tail.length;) {
    const opener = tail.indexOf("<", index);
    if (opener === -1) break;
    if (tail.startsWith("<!--", opener)) {
      // html.parser closes at the first `-->` anywhere from the opener (so `<!-->` is a comment);
      // an unclosed comment runs to the end of the input and still counts.
      const close = tail.indexOf("-->", opener);
      const end = close === -1 ? tail.length : close + 3;
      if (tail.startsWith(marker, opener)) count++;
      index = end;
      continue;
    }
    const rawText = /^<(script|style)\b/i.exec(tail.slice(opener, opener + 16));
    let cursor = tail.indexOf(">", opener);
    // Attribute values may contain `>`; the tag ends at the first `>` outside quotes.
    for (let scan = opener; cursor !== -1 && scan < cursor; scan++) {
      const quote = tail[scan];
      if (quote !== "\"" && quote !== "'") continue;
      const closingQuote = tail.indexOf(quote, scan + 1);
      if (closingQuote === -1) { cursor = -1; break; }
      const after = tail.indexOf(">", closingQuote + 1);
      cursor = after === -1 ? -1 : after;
      break;
    }
    if (cursor === -1) break;
    // Script and style start tags switch the parser to raw text until the matching end tag.
    if (rawText && !tail.startsWith("</", opener)) {
      const endTag = new RegExp(`</${rawText[1]}`, "i").exec(tail.slice(cursor + 1));
      if (!endTag) break;
      const end = tail.indexOf(">", cursor + 1 + endTag.index);
      if (end === -1) break;
      index = end + 1;
      continue;
    }
    index = cursor + 1;
  }
  return count;
}

// Link labels match case-insensitively after unescaping, trimming and collapsing whitespace.
function normalizeLabel(label: string) {
  return label.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, "$1").trim().replace(/\s+/g, " ").toLowerCase();
}

// Counts closed HTML comments whose content starts with `marker` (e.g. `<!-- ns-contract:`) where
// their opener is literal text. Non-text inline syntax is skipped the way a CommonMark tokenizer
// consumes it before the HTML rule: escapes, code spans, autolinks, tags, and the destination,
// title or reference of a resolved link. Only a resolved image hides its description; the text of
// links and of unresolved images is ordinary inline content.
function inlineCommentCount(source: string, marker: string, labels: ReadonlySet<string>) {
  const skips: [number, number][] = [];
  // Every `-->` position, so a run of unterminated openers stays linear (markdown-it does the same).
  const closers = [...source.matchAll(/-->/g)].map(({ index }) => index);
  const commentEnd = (index: number) => {
    if (source.startsWith("<!-->", index)) return index + 5;
    if (source.startsWith("<!--->", index)) return index + 6;
    // First closer at or after the opener's body, or none.
    let low = 0;
    let high = closers.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (closers[middle] < index + 4) low = middle + 1;
      else high = middle;
    }
    const close = closers[low];
    return close !== undefined && htmlComment.test(source.slice(index, close + 3)) ? close + 3 : undefined;
  };
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === "\\" && asciiPunctuation.test(source[index + 1] ?? "")) { skips.push([index, index + 2]); index += 2; continue; }
    if (character === "`") {
      const run = backtickRun(source, index);
      const close = closingBacktickRun(source, index + run, run);
      const end = close === -1 ? index + run : close + run;
      if (close !== -1) skips.push([index, end]);
      index = end;
      continue;
    }
    if (character === "<") {
      // Like markdown-it, only `!`, `?`, `/` or a letter can start inline HTML or an autolink.
      const next = source[index + 1];
      if (next !== "!" && next !== "?" && next !== "/" && !/[A-Za-z]/.test(next ?? "")) { index++; continue; }
      if (source.startsWith("<!--", index)) {
        // `commentEnd` returns an absolute end index; an opener that is not a comment is four literal characters.
        const end = commentEnd(index);
        index = end ?? index + 4;
        continue;
      }
      const rest = source.slice(index, index + 4096);
      const tag = autolink.exec(rest) ?? emailAutolink.exec(rest) ?? openTag.exec(rest) ?? closingTag.exec(rest)
        ?? htmlProcessing.exec(rest) ?? htmlDeclaration.exec(rest) ?? htmlCdata.exec(rest);
      if (tag) { skips.push([index, index + tag[0].length]); index += tag[0].length; continue; }
      index++;
      continue;
    }
    if (character === "[" || character === "!" && source[index + 1] === "[") {
      const image = character === "!";
      const start = index + (image ? 2 : 1);
      const close = labelEnd(source, start);
      if (close === -1) { index += image ? 2 : 1; continue; }
      // Link and image syntax resolves to an inline destination or to a defined reference; otherwise
      // the brackets are text and everything inside them is scanned as inline content.
      let after = close + 1;
      let resolved = false;
      if (source[after] === "(") {
        const end = inlineDestinationEnd(source, after);
        if (end !== -1) { skips.push([close, end]); after = end; resolved = true; }
      } else if (source[after] === "[") {
        const reference = labelEnd(source, after + 1);
        if (reference !== -1) {
          const name = reference === after + 1 ? source.slice(start, close) : source.slice(after + 1, reference);
          if (labels.has(normalizeLabel(name))) { skips.push([close, reference + 1]); after = reference + 1; resolved = true; }
        }
      } else resolved = close > start && labels.has(normalizeLabel(source.slice(start, close)));
      // Only a resolved image keeps its description out of the inline content.
      if (image && resolved) skips.push([index, close + 1]);
      index = image && resolved ? after : start;
      continue;
    }
    index++;
  }
  skips.sort((left, right) => left[0] - right[0]);
  let count = 0;
  let skip = 0;
  for (index = 0; index < source.length;) {
    while (skip < skips.length && skips[skip][1] <= index) skip++;
    if (skip < skips.length && skips[skip][0] <= index) { index = skips[skip][1]; continue; }
    const end = source.startsWith("<!--", index) ? commentEnd(index) : undefined;
    if (end !== undefined) {
      if (source.startsWith(marker, index)) count++;
      index = end;
      continue;
    }
    index++;
  }
  return count;
}


// CommonMark link reference definition at the start of a paragraph: `[label]: destination "title"`.
// The destination or the title may start the next line; the definition must end its line.
function linkReferenceDefinition(lines: string[], index: number) {
  const source = lines.slice(index, index + 3).join("\n");
  const lineOf = (offset: number) => source.slice(0, offset).split("\n").length - 1;
  const spaces = (at: number) => {
    while (source[at] === " " || source[at] === "\t") at++;
    return at;
  };
  const label = /^ {0,3}\[((?:\\.|[^\]\\[\n])+)\]:/.exec(source);
  if (!label || [...label[1]].length > 999) return;
  const name = normalizeLabel(label[1]);
  let position = spaces(label[0].length);
  if (source[position] === "\n") position = spaces(position + 1);
  const start = position;
  if (source[position] === "<") {
    while (position < source.length && source[position] !== ">" && source[position] !== "\n") position += source[position] === "\\" ? 2 : 1;
    if (source[position] !== ">") return;
    position++;
  } else {
    let depth = 0;
    while (position < source.length && !/[ \t\n]/.test(source[position])) {
      const character = source[position];
      if (character === "\\") { position += 2; continue; }
      if (character === "(") depth++;
      else if (character === ")" && depth-- === 0) return;
      position++;
    }
    if (position === start) return;
  }
  position = spaces(position);
  if (source[position] === "\n") {
    const next = spaces(position + 1);
    // A title may start the next line; otherwise the definition ends with the destination line.
    if (!"\"'(".includes(source[next])) return { lines: lineOf(position) + 1, name };
    position = next;
  } else if (source[position] !== undefined && !"\"'(".includes(source[position])) return;
  if (source[position] !== undefined) {
    const closer = source[position] === "(" ? ")" : source[position];
    const close = position + 1;
    let cursor = close;
    // The title ends on its own line; a closer on a later line makes this a paragraph.
    while (cursor < source.length && source[cursor] !== closer && source[cursor] !== "\n") cursor += source[cursor] === "\\" ? 2 : 1;
    if (source[cursor] !== closer) return;
    position = cursor + 1;
  }
  if (source.slice(position).split("\n", 1)[0].trim()) return;
  return { lines: lineOf(position) + 1, name };
}

// Block-level pass: comment blocks and their tails count here; paragraphs and headings are scanned
// after the whole body, because an image description is hidden only when its reference resolves and
// definitions may appear anywhere in the document.
function namespacedCommentCount(lines: string[], firstLine: number, marker: string) {
  let count = 0;
  const inline: string[] = [];
  const labels = new Set<string>();
  let fence: { marker: string; depth: number } | undefined;
  let html: { end: RegExp; comment: boolean; depth: number } | undefined;
  let paragraphDepth = 0;
  const paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) inline.push(paragraph.join("\n"));
    paragraph.length = 0;
  };
  for (let index = firstLine; index < lines.length; index++) {
    const prefix = /^(?: {0,3}> ?)*/.exec(lines[index])![0];
    const depth = prefix.match(/>/g)?.length ?? 0;
    const line = lines[index].slice(prefix.length);
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && depth < fence.depth) fence = undefined;
    if (fence) {
      if (depth === fence.depth && fenceMarker && fenceMarker[1][0] === fence.marker[0] &&
        fenceMarker[1].length >= fence.marker.length && /^[ \t]*$/.test(fenceMarker[2])) fence = undefined;
      continue;
    }
    if (html) {
      if (depth < html.depth) html = undefined;
      else {
        if (!html.end.test(line)) continue;
        // The closing line belongs to the block; only a comment block exposes the text after its closer.
        if (html.comment) count += htmlTailCommentCount(line.slice(line.indexOf("-->") + 3), marker);
        html = undefined;
        continue;
      }
    }
    // A quoted paragraph can continue lazily without repeating all its quote markers.
    if (depth > paragraphDepth) flush();
    if (fenceMarker && (fenceMarker[1][0] === "~" || !fenceMarker[2].includes("`"))) {
      flush();
      fence = { marker: fenceMarker[1], depth };
      continue;
    }
    if (blankLine.test(line)) { flush(); continue; }
    if (/^(?: {4}| {0,3}\t)/.test(line) && paragraph.length === 0) continue;
    let content = line;
    if (paragraph.length === 0) {
      // A list item marker is a container prefix: HTML inside the item starts its own block.
      const item = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(line);
      if (item && htmlBlocks.some(({ start }) => start.test(line.slice(item[0].length)))) content = line.slice(item[0].length);
    }
    const block = htmlBlocks.find(({ start, interrupt }) => (interrupt || paragraph.length === 0) && start.test(content));
    if (block) {
      flush();
      if (block.comment) {
        // The opener itself is the first comment of the block, closed or not.
        if (content.replace(/^ {1,3}/, "").startsWith(marker)) count++;
        const close = content.indexOf("-->");
        if (close !== -1) count += htmlTailCommentCount(content.slice(close + 3), marker);
        else html = { end: block.end, comment: true, depth };
      } else {
        // A non-comment block whose first line already satisfies its end condition is a single line.
        if (!block.end.test(content)) html = { end: block.end, comment: false, depth };
      }
      continue;
    }
    if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/.test(line)) {
      flush();
      inline.push(line.replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, ""));
      continue;
    }
    if (paragraph.length === 0) {
      paragraphDepth = depth;
      const definition = linkReferenceDefinition(lines, index);
      if (definition) { labels.add(definition.name); index += definition.lines - 1; continue; }
    }
    paragraph.push(line);
  }
  flush();
  return count + inline.reduce((total, text) => total + inlineCommentCount(text, marker, labels), 0);
}

const namespacePattern = /^[a-z][a-z0-9-]*$/;

export function readIssueContractHash(body: unknown, { namespace, kinds }: IssueContractOptions = {}): string | undefined {
  if (typeof body !== "string") return;
  // Reject anything that cannot be written verbatim into a marker or an HTML comment.
  if (namespace !== undefined && !namespacePattern.test(namespace)) return;
  const marker = namespace === undefined ? undefined : `<!-- ${namespace}-contract:`;
  const opener = marker === undefined ? genericHeader : new RegExp(`^${marker}v1\\b`);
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
  if (!opening || opener.exec(opening)?.[0] !== opening) return;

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
  // The target repo tool only accepts the kinds its contract declares.
  if (kinds !== undefined && !kinds.includes(fields.get("kind")!)) return;
  const hash = fields.get("contract_hash");
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return;

  return marker === undefined
    ? hasDuplicateHeader(lines, index + 1, genericHeader) ? undefined : hash
    : namespacedCommentCount(lines, index + 1, marker) > 0 ? undefined : hash;
}
