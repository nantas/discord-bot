import MarkdownIt from "markdown-it";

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
// blocks are not comments there.
const commentPrefix = /^<!--\s*[\w-]*/;

class NestingLimitError extends Error {}

function createCommentParser() {
  const md = new MarkdownIt("commonmark", { html: true, maxNesting: 100 });
  md.validateLink = () => true;
  const blockTokenize = md.block.tokenize.bind(md.block);
  md.block.tokenize = (state, startLine, endLine) => {
    const limit = state.md.options.maxNesting;
    if (state.level >= limit) {
      const line = startLine < endLine ? state.skipEmptyLines(startLine) : endLine;
      if (line < endLine && state.sCount[line] >= state.blkIndent) {
        throw new NestingLimitError();
      }
    }
    blockTokenize(state, startLine, endLine);
  };
  const inlineTokenize = md.inline.tokenize.bind(md.inline);
  md.inline.tokenize = (state) => {
    if (state.pos < state.posMax && state.level >= state.md.options.maxNesting) {
      throw new NestingLimitError();
    }
    inlineTokenize(state);
  };
  const inlineSkipToken = md.inline.skipToken.bind(md.inline);
  md.inline.skipToken = (state) => {
    if (state.level >= state.md.options.maxNesting && state.cache[state.pos] === undefined) {
      throw new NestingLimitError();
    }
    inlineSkipToken(state);
  };
  md.inline.ruler.after("html_inline", "unclosed_comment_open", (state, silent) => {
    if (silent || !state.src.startsWith("<!--", state.pos)) return false;
    const prefix = commentPrefix.exec(state.src.slice(state.pos, state.posMax));
    if (!prefix) return false;
    const token = state.push("unclosed_comment_open", "", 0);
    token.content = prefix[0];
    state.pos += 1;
    return true;
  });
  return md;
}

const markdown = createCommentParser();

// The text after a type 2 block's closer is raw HTML, parsed by Python's `html.parser` in the target
// tool: backslashes, backticks and link syntax mean nothing there, only comments and tags do.
function htmlTailHasComment(tail: string, marker: string) {
  for (let index = 0; index < tail.length;) {
    const opener = tail.indexOf("<", index);
    if (opener === -1) break;
    if (tail.startsWith("<!--", opener)) {
      const close = tail.indexOf("-->", opener);
      const end = close === -1 ? tail.length : close + 3;
      if (tail.startsWith(marker, opener)) return true;
      index = end;
      continue;
    }
    const next = tail[opener + 1] ?? "";
    if (!/[a-zA-Z!/\?]/.test(next)) {
      index = opener + 1;
      continue;
    }
    if (tail.startsWith("<![CDATA[", opener)) {
      const cdataEnd = tail.indexOf("]]>", opener + 9);
      if (cdataEnd === -1) break;
      index = cdataEnd + 3;
      continue;
    }
    if (next === "!" || next === "?" || next === "/") {
      const end = tail.indexOf(">", opener + 2);
      if (end === -1) break;
      index = end + 1;
      continue;
    }
    let cursor = opener + 1;
    while (cursor < tail.length && !/[\t\n\r\f />]/.test(tail[cursor])) cursor++;
    const tagName = tail.slice(opener + 1, cursor).toLowerCase();
    let selfClosing = false;
    let found = -1;
    while (cursor < tail.length) {
      const ch = tail[cursor];
      if (/[\t\n\r\f ]/.test(ch)) {
        selfClosing = false;
        cursor++;
        continue;
      }
      if (ch === "/") {
        if (tail[cursor + 1] === ">") {
          selfClosing = true;
          found = cursor + 1;
          break;
        }
        selfClosing = false;
        cursor++;
        continue;
      }
      if (ch === ">") {
        found = cursor;
        break;
      }
      while (cursor < tail.length && !/[\t\n\r\f />=]/.test(tail[cursor])) cursor++;
      while (cursor < tail.length && /[\t\n\r\f ]/.test(tail[cursor])) cursor++;
      if (tail[cursor] === "=") {
        cursor++;
        while (cursor < tail.length && /[\t\n\r\f ]/.test(tail[cursor])) cursor++;
        const quote = tail[cursor];
        if (quote === "\"" || quote === "'") {
          const closingQuote = tail.indexOf(quote, cursor + 1);
          if (closingQuote === -1) { cursor = tail.length; break; }
          cursor = closingQuote + 1;
        } else {
          while (cursor < tail.length && !/[\t\n\r\f >]/.test(tail[cursor])) cursor++;
        }
      }
      selfClosing = false;
    }
    if (found === -1) break;
    if ((tagName === "script" || tagName === "style") && !selfClosing) {
      const endTag = new RegExp(`</${tagName}\\s*>`, "i").exec(tail.slice(found + 1));
      if (!endTag) break;
      index = found + 1 + endTag.index + endTag[0].length;
      continue;
    }
    index = found + 1;
  }
  return false;
}

function hasNamespacedComment(body: string, marker: string) {
  const tokens = markdown.parse(body, {});
  for (const token of tokens) {
    if (token.type === "html_block") {
      const content = token.content.replace(/^[ \t]+/, "");
      if (!content.startsWith("<!--")) continue;
      const close = content.indexOf("-->");
      if (close === -1) {
        if (content.startsWith(marker)) return true;
        continue;
      }
      const end = close + 3;
      if (content.slice(0, end).startsWith(marker)) return true;
      const tail = content.slice(end).replace(/\n$/, "");
      if (tail.includes("<!--") && htmlTailHasComment(tail, marker)) return true;
      continue;
    }
    if (token.type === "inline" && token.children) {
      for (const child of token.children) {
        if (
          (child.type === "html_inline" && child.content.startsWith("<!--") ||
            child.type === "unclosed_comment_open") &&
          child.content.startsWith(marker)
        ) {
          return true;
        }
      }
    }
  }
  return false;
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

  if (marker === undefined) {
    return hasDuplicateHeader(lines, index + 1, genericHeader) ? undefined : hash;
  }
  try {
    return hasNamespacedComment(lines.slice(index + 1).join("\n"), marker) ? undefined : hash;
  } catch (error) {
    if (error instanceof NestingLimitError) return undefined;
    throw error;
  }
}
