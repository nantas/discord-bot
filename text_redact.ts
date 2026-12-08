import { redact } from "./web/redact.ts";

/** Supplies the secrets that must never reach model input, logs, cards or the Web console. */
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
