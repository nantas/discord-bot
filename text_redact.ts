const hidden = "[REDACTED]";

const sensitiveKey = /digest|token|secret|authorization|authentication|signature|cookie|privatekey|apikey|password|credentials?|capabilit(?:y|ies)|launchfile|launchpath|launchjson|launchhandoff|^(?:auth|env)$/i;
const assignment = /((?<![\w.-])["']?[\w.-]*(?:token|secret|authorization|cookie|private[_-]?key|api[_-]?key|password|credentials?|capabilit(?:y|ies)|digest)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi;
const capabilityDump = /\b(?:transaction_capabilities|callback_receipts)\b[^\r\n]*\b(?:[a-f0-9]{64}|[A-Za-z0-9_-]{43})(?![\w-])/gi;
const callbackCapability = /dcb_cap_[A-Za-z0-9_-]{43}/g;

function redactText(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/\bBearer(?:[ \t]+|%20)[A-Za-z0-9._~+/=-]+/gi, hidden)
    .replace(/\b(?:Basic|Bot)[ \t]+[A-Za-z0-9._~+/=-]{20,}/gi, hidden)
    .replace(/((?:^|[\s"'])(?:set-)?cookie\s*:\s*)[^\r\n"']+/gi, `$1${hidden}`)
    .replace(/(\s--(?:[\w-]*token|[\w-]*secret|password|api-key|cookie)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, `$1${hidden}`)
    .replace(/\b(https?:\/\/)[^/\s<>"']+:[^/\s<>"']+@/gi, `$1${hidden}@`)
    .replace(/\bhttps?:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+/gi, hidden)
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, hidden)
    .replace(/\b(?:mfa\.[\w-]{20,}|[\w-]{23,28}\.[\w-]{6}\.[\w-]{20,})\b/g, hidden)
    .replace(capabilityDump, hidden)
    .replace(/(?<![\w-])[A-Za-z0-9_-]{43}(?![\w-])/g, hidden)
    .replace(/(["'`])[^"'`\r\n]*\.launch\.json\1/gi, `"${hidden}"`)
    .replace(/(?<![^\s"'`<>,;()[\]{}])[^\s"'`<>,;()[\]{}]*\.launch\.json\b/gi, hidden)
    .replace(assignment, `$1${hidden}`);
}

/** Redact structured data and credentials printed inside model or tool text. */
export function redact(value: unknown, knownSecrets: string | readonly string[] = []): unknown {
  const values = typeof knownSecrets === "string" ? [knownSecrets] : knownSecrets;
  const secrets = [...new Set(values.map(secret => secret.normalize("NFKC").replace(/[\s`\p{Cc}\p{Cf}]/gu, "")))]
    .filter(Boolean).sort((left, right) => right.length - left.length);
  const pieces = secrets.map(secret => [...secret].map(character => character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s`\\p{Cc}\\p{Cf}]*"));
  const secretPattern = pieces.length ? new RegExp(pieces.join("|"), "gu") : undefined;
  const clean = (text: string) => {
    if (secretPattern) {
      const original = text.replaceAll(secretPattern, hidden);
      const normalized = text.normalize("NFKC").replaceAll(secretPattern, hidden);
      text = normalized === original.normalize("NFKC") ? original : normalized;
    }
    return redactText(text.replaceAll(callbackCapability, hidden));
  };
  function visit(input: unknown, depth: number): unknown {
    if (depth > 128) return hidden;
    if (typeof input === "string") {
      if (/^\s*(?:\{|\[)/.test(input)) {
        try {
          const parsed = JSON.parse(input);
          const redacted = visit(parsed, depth + 1);
          if (JSON.stringify(redacted) !== JSON.stringify(parsed)) return JSON.stringify(redacted);
        } catch { /* A transcript may contain incomplete snippets. */ }
      }
      return clean(input);
    }
    if (Array.isArray(input)) return input.map((child) => visit(child, depth + 1));
    if (ArrayBuffer.isView(input)) return hidden;
    if (input === null || typeof input !== "object") return input;
    if (["token", "callbackUrl", "piSession", "secretNames"].every((key) => Object.hasOwn(input, key))) return hidden;
    return Object.fromEntries(Object.entries(input)
      .filter(([key]) => !sensitiveKey.test(key.replace(/[^a-z0-9]/gi, "")))
      .map(([key, child]) => [clean(key), visit(child, depth + 1)]));
  }
  return visit(value, 0);
}

/** Supplies the secrets that must never reach model input or logs. */
export type SecretRedactionConfig = () => readonly string[] | undefined;

/** Redact every configured secret. Unknown secrets withhold the whole text instead of leaking one. */
export function redactSecretText(text: string, secrets: ReturnType<SecretRedactionConfig>) {
  return secrets ? (redact(text, secrets) as string).toWellFormed() : "[REDACTED]";
}

/** Cut a string at a UTF-8 byte and optional character budget without splitting a code point. */
export function truncateUtf8(value: string, maxBytes: number, maxChars = Infinity) {
  let bytes = 0;
  let chars = 0;
  let end = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes || ++chars > maxChars) break;
    end += character.length;
  }
  return value.slice(0, end);
}
