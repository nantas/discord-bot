import assert from "node:assert/strict";
import test from "node:test";
import { redact, redactObject, redactOutbound } from "./text_redact.ts";

const knownSecret = "s3cr3t-known-value-ZQ";

test("redactOutbound removes credentials, keys, headers and credentialed URLs from free text", () => {
  const cases: Record<string, string> = {
    "Authorization: Bearer abc.def.ghi": "Authorization: [REDACTED]",
    "Authorization: Basic dXNlcjpwYXNzd29yZA==": "Authorization: [REDACTED]",
    "Authorization: Bot MTIzNDU2Nzg5MDEyMzQ1Njc4.abcdef.ghi": "Authorization: [REDACTED]",
    "token: ghp_16C7e42F292c6912E7710c838347Ae178B4a": "token: [REDACTED]",
    "GITHUB_TOKEN=github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz1234567890": "GITHUB_TOKEN=[REDACTED]",
    "api_key: sk-ant-api03-abcdefghijklmnop": "api_key: [REDACTED]",
    "GOOGLE=AIzaSyA-1234567890abcdefghijklmnopqrstu": "GOOGLE=[REDACTED]",
    "AWS=AKIAIOSFODNN7EXAMPLE": "AWS=[REDACTED]",
    "AWS=ASIAIOSFODNN7EXAMPLE": "AWS=[REDACTED]",
    "SLACK=xoxb-123456789012-abcdefghij": "SLACK=[REDACTED]",
    "discord M0IzNDU2Nzg5MDEyMzQ1Njc4.Njc4OTA.abcdef-ghijklmnopqrstuv": "discord [REDACTED]",
    "password=hunter2 next": "password=[REDACTED] next",
    "client_secret = 'quoted value' end": "client_secret = [REDACTED] end",
    "Cookie: session=abc123; other=zzz": "Cookie: [REDACTED]",
    "clone https://user:pass123@github.com/o/r.git": "clone https://[REDACTED]@github.com/o/r.git",
    "run --token file.txt": "run --token [REDACTED]",
    "run --api-key=\"k\" later": "run --api-key=[REDACTED] later",
    "hook https://discord.com/api/webhooks/123456/abc-_DEF": "hook [REDACTED]",
    "mfa.abcdefghijklmnopqrst is masked": "[REDACTED] is masked",
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(redactOutbound(input), expected, input);
    assert.ok(!redactOutbound(input).toLowerCase().includes("pass123"), input);
  }
});

test("redactOutbound removes PEM private keys and known secrets", () => {
  const pem = "before -----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n after";
  assert.equal(redactOutbound(pem), "before [REDACTED]\n after");
  const open = "-----BEGIN PRIVATE KEY-----\nMIIEow";
  assert.equal(redactOutbound(open), "[REDACTED]");
  assert.equal(redactOutbound("value s3cr3t-known-value-ZQ here", [knownSecret]), "value [REDACTED] here");
  assert.equal(redactOutbound("value s3cr3t-\u200bknown-value-ZQ here", [knownSecret]), "value [REDACTED] here");
  assert.equal(redactOutbound("value s3cr3t-known-value-ZQ here"), "value s3cr3t-known-value-ZQ here");
  assert.equal(redactOutbound("nothing secret", []), "nothing secret");
});

test("redactOutbound removes local filesystem paths but keeps remote URLs", () => {
  assert.equal(redactOutbound("see /Users/nantas/projects/x/y.ts:12 for details"), "see [LOCAL PATH] for details");
  assert.equal(redactOutbound("open ~/Library/x/y"), "open [LOCAL PATH]");
  assert.equal(redactOutbound("at /Volumes/Shuttle/projects/a/b."), "at [LOCAL PATH].");
  assert.equal(redactOutbound("path \"/private/tmp/abc/file\" end"), "path \"[LOCAL PATH]\" end");
  assert.equal(redactOutbound("file:///Users/nantas/x/y"), "[LOCAL PATH]");
  assert.equal(redactOutbound("https://github.com/owner/home/pull/12 and /Users/nantas/x"),
    "https://github.com/owner/home/pull/12 and [LOCAL PATH]");
});

test("redactObject redacts nested strings and sensitive keys while preserving shape", () => {
  const input = {
    summary: "done in /Users/nantas/x with token ghp_16C7e42F292c6912E7710c838347Ae178B4a",
    nested: { password: "hunter2", note: "s3cr3t-known-value-ZQ", list: ["--token abc", 3, true, null] },
    keep: 42,
  };
  const output = redactObject(input, [knownSecret]);
  assert.deepEqual(output, {
    summary: "done in [LOCAL PATH] with token [REDACTED]",
    nested: { password: "[REDACTED]", note: "[REDACTED]", list: ["--token [REDACTED]", 3, true, null] },
    keep: 42,
  });
  assert.deepEqual(Object.keys(output).sort(), Object.keys(input).sort());
  assert.equal(redactObject("plain"), "plain");
  assert.equal(redactObject(null), null);
  assert.deepEqual(redactObject([{ apiKey: "x" }]), [{ apiKey: "[REDACTED]" }]);
});

test("the legacy redact export still drops sensitive keys and masks JSON-embedded secrets", () => {
  const redacted = redact({ token: "x", text: "Bearer abc.def", nested: [{ cookie: "a", ok: "y" }] }, [knownSecret]) as Record<string, unknown>;
  assert.deepEqual(redacted, { text: "[REDACTED]", nested: [{ ok: "y" }] });
  assert.equal(redact('{"api_key":"sk-abcdefghijklmnop","safe":"s3cr3t-known-value-ZQ"}', [knownSecret]), '{"safe":"[REDACTED]"}');
});
