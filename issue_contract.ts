const header = /<!-- (?:[a-z][a-z0-9-]*-)?contract:v1\b/;
const banner = /^> (?:🛡️ \*\*\[Human-Authorized Agent Action\]\*\*|🤖 \*\*\[Autonomous Bot Action\]\*\*)/;

export function readIssueContractHash(body: unknown): string | undefined {
  if (typeof body !== "string") return;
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
  if (!opening || header.exec(opening)?.[0] !== opening) return;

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

  let fence: string | undefined;
  for (index++; index < lines.length; index++) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^[ \t]*$/.test(marker[2])) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    if (!/^(?: {4}| {0,3}\t)/.test(line) && header.test(line)) return;
  }
  return hash;
}
