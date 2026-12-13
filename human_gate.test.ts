import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { MessageFlags, type REST } from "discord.js";
import { assertValidV2Message } from "./discord_cards.ts";
import { discordPresentationPort, handleHumanGateButtonInteraction, parseHumanGateButton, renderHumanGatePayload, type HumanGatePresentationReceipt } from "./human_gate.ts";
import { canonicalJson, computeHumanGatePayloadHash, prepareHumanGate, validateHumanGateReply, type PrepareHumanGateInput } from "./human_gate.ts";
import type { HumanGateReply, HumanGateVerbatim } from "./human_gate.ts";

const gateId = "ab".repeat(32);
const port = 4180;
const sha = "c".repeat(40);
const orderedHash = "fd5d3a286833089a7fb55d8307de973da1ba9f3806b953d0fab1c539e7f9713b";
const commandHash = "b957f438c07d7384e02012309fcb4158e167089fce7cacc15b1ab31b77de06c1";

function verbatim(overrides: Partial<HumanGateVerbatim> = {}): HumanGateVerbatim {
  return {
    title: "t", prompt: "p", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
    diff: null, draft: null, pullRequest: null, sha: null, command: null, blastRadius: null,
    rawExternalKind: null, rawRedactedPayload: null, ...overrides,
  };
}

function input(overrides: Partial<PrepareHumanGateInput> = {}): PrepareHumanGateInput {
  return {
    gateId, workId: "work-1", entry: "ask_operator", kind: "decision", recognized: true,
    title: "t", prompt: "p", options: [{ id: "keep", label: "Keep" }, { id: "drop", label: "Drop" }],
    webPort: port, knownSecrets: [], ...overrides,
  };
}

function reply(prepared: ReturnType<typeof prepareHumanGate>, overrides: Partial<HumanGateReply> = {}): HumanGateReply {
  return {
    gateId, payloadHash: prepared.request.payload.payloadHash, actorId: "42",
    sha: prepared.request.payload.verbatimRequired.sha ?? prepared.request.payload.targetRef,
    optionId: "keep", inputText: null, ...overrides,
  };
}

test("canonical json sorts object keys, preserves array order, and keeps nulls", () => {
  assert.equal(canonicalJson({ b: 1, a: null }), '{"a":null,"b":1}');
  assert.equal(canonicalJson({ b: 1, a: null }), canonicalJson({ a: null, b: 1 }));
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  assert.throws(() => canonicalJson({ a: undefined }), /human_gate_invalid_json/);
  assert.throws(() => canonicalJson(Number.NaN), /human_gate_invalid_json/);
  assert.throws(() => canonicalJson(Array(1)), /human_gate_invalid_json/);
});

test("pending options keep their order and reversing them changes the hash", () => {
  const forward = verbatim();
  const reversed = verbatim({ options: [{ id: "b", label: "B" }, { id: "a", label: "A" }] });
  assert.equal(computeHumanGatePayloadHash(forward), orderedHash);
  assert.equal(computeHumanGatePayloadHash({ ...forward, rawRedactedPayload: forward.rawRedactedPayload, title: forward.title }), orderedHash);
  assert.notEqual(computeHumanGatePayloadHash(reversed), orderedHash);
  const prepared = prepareHumanGate(input());
  const rendered = renderHumanGatePayload(prepared);
  const ids = buttonIds(rendered);
  assert.deepEqual(ids.map((id) => parseHumanGateButton(id)), [
    { gateId, optionId: "keep" },
    { gateId, optionId: "drop" },
  ]);
  const click = { customId: ids[0]!, messageId: "card", user: { id: "42", bot: false } };
  const choice = handleHumanGateButtonInteraction(click, prepared.request, ["42"], receipt(prepared), () => true);
  assert.equal(choice?.optionId, "keep");
  assert.throws(() => handleHumanGateButtonInteraction(click, prepared.request, ["42"],
    receipt(prepared, { payloadHash: "d".repeat(64) }), () => assert.fail("tampered gate must not settle")), /human_gate_hash/);
  assert.equal(validateHumanGateReply(prepared.request, choice!, ["42"]).payloadHash, prepared.request.payload.payloadHash);
  const flipped = prepareHumanGate(input({ options: [{ id: "drop", label: "Drop" }, { id: "keep", label: "Keep" }] }));
  assert.notEqual(flipped.request.payload.payloadHash, prepared.request.payload.payloadHash);
});

test("more than 25 choices preserve the full signed snapshot but fit the button budget", () => {
  const options = Array.from({ length: 36 }, (_, index) => ({ id: `item${index}`, label: `选择 ${index}` }));
  const prepared = prepareHumanGate(input({ options, prompt: "文".repeat(3500), botProcessable: { background: "摘要", rationale: null } }));
  const message = renderHumanGatePayload(prepared);
  assertValidV2Message(message);
  assert.deepEqual(buttonIds(message), options.slice(0, 25).map(option => `hg:${gateId}:${option.id}`));
  assert.match(message.previewText!, /另有 11 个选项未显示按钮/);
  assert.match(message.previewText!, /-# 确认编号 `[a-f0-9]{64}` · 校验 `[a-f0-9]{64}`/);
  assert.match(message.previewText!, /background: 摘要/);
  assert.equal(message.files, undefined);
  assert.match(prepared.fullText, /item35 选择 35/);
  assert.equal(validateHumanGateReply(prepared.request, reply(prepared, { optionId: "item35" }), ["42"], { requireOverflowAttachment: true }).optionId, "item35");
});

test("maximum-length choice ID fits the Discord custom ID and round-trips", () => {
  const optionId = "a123456789".repeat(3) + "_-";
  const prepared = prepareHumanGate(input({ options: [{ id: optionId, label: "Keep" }] }));
  const [customId] = buttonIds(renderHumanGatePayload(prepared));
  assert.equal(customId, `hg:${gateId}:${optionId}`);
  assert.equal(customId.length, 100);
  assert.deepEqual(parseHumanGateButton(customId), { gateId, optionId });
});

test("stale receipts, replayed clicks, and conflicting choices cannot settle a gate", () => {
  const prepared = prepareHumanGate(input());
  const [keep, drop] = buttonIds(renderHumanGatePayload(prepared));
  const click = { customId: keep, messageId: "card", user: { id: "42", bot: false } };
  const presented = receipt(prepared);
  const settled = new Set<string>();
  const consume = (id: string) => {
    if (settled.has(id)) return false;
    settled.add(id);
    return true;
  };
  const handle = (interaction = click, evidence = presented) =>
    handleHumanGateButtonInteraction(interaction, prepared.request, ["42"], evidence, consume);
  assert.throws(() => handle(click, { ...presented, active: false }), /human_gate_stale_receipt/);
  assert.throws(() => handle(click, { ...presented, gateId: "cd".repeat(32) }), /human_gate_stale_receipt/);
  assert.throws(() => handle({ ...click, messageId: "other-card" }), /human_gate_stale_receipt/);
  assert.throws(() => handle(click, { ...presented, settled: true }), /human_gate_already_settled/);
  assert.equal(settled.size, 0);
  assert.equal(handle()?.optionId, "keep");
  assert.throws(() => handle(click, { ...presented }), /human_gate_already_settled/);
  assert.throws(() => handle({ ...click, customId: drop }), /human_gate_already_settled/);
  assert.deepEqual([...settled], [gateId]);
});

test("diff overflow button accepts only the exact attachment on the presentation receipt", () => {
  const prepared = prepareHumanGate(input({ diff: "-a\n+b", prompt: "long 🧪\n".repeat(600) }));
  const [customId] = buttonIds(renderHumanGatePayload(prepared));
  const click = { customId, messageId: "card", user: { id: "42", bot: false } };
  let consumes = 0;
  const handle = (attachmentText?: string | null) => handleHumanGateButtonInteraction(click, prepared.request, ["42"],
    receipt(prepared, { attachmentText }), () => { consumes += 1; return true; });
  assert.throws(() => handle(), /human_gate_attachment/);
  assert.throws(() => handle(null), /human_gate_attachment/);
  const expected = prepared.attachment!.bytes.toString("utf8");
  assert.throws(() => handle(expected + "!"), /human_gate_attachment/);
  assert.equal(consumes, 0);
  assert.equal(handle(expected)?.optionId, "keep");
  assert.equal(consumes, 1);
});

test("exact diff bytes survive the verbatim render and the attachment", () => {
  const diff = "--- a/file\n+++ b/file\n@@\n+hello\n";
  const prepared = prepareHumanGate(input({ diff, prompt: "x".repeat(3500), options: [] }));
  assert.equal(prepared.request.payload.verbatimRequired.diff, diff);
  assert.equal(prepared.overflow, true);
  assert.equal(prepared.attachment?.filename, `${gateId}.diff`);
  const expected = `title: t\nprompt: ${"x".repeat(3500)}\ndiff: ${diff}`;
  assert.deepEqual(prepared.attachment?.bytes, Buffer.from(expected));
  assert.equal(prepared.fullText, expected);
  assert.equal(prepared.cardText.includes(prepared.request.payload.payloadHash), true);
  assert.equal(prepared.cardText.includes(`http://127.0.0.1:${port}/?gate=${gateId}`), true);
  assert.equal(prepared.cardText.includes("…"), true);
  assert.equal(prepared.cardText.includes(diff), false);
});

test("normalized secrets are redacted before hashing and the uploaded bytes still validate", () => {
  const prepared = prepareHumanGate(input({ diff: "+updated", draft: "x".repeat(3200) + " synthetic-\u200bcredential ASIAABCDEFGHIJKLMNOP", knownSecrets: ["synthetic-credential"] }));
  const rendered = renderHumanGatePayload(prepared);
  const uploaded = rendered.files![0].data;
  assert.doesNotMatch(uploaded.toString(), /synthetic-|ASIA[A-Z]{16}/);
  assert.deepEqual(uploaded, prepared.attachment?.bytes);
  assert.equal(validateHumanGateReply(prepared.request, reply(prepared), ["42"], { attachment: uploaded }).optionId, "keep");
});

test("sha must match across verbatim, target ref, and reply", () => {
  const prepared = prepareHumanGate(input({ sha, targetRef: sha, options: [{ id: "keep", label: "Keep" }] }));
  assert.equal(validateHumanGateReply(prepared.request, reply(prepared, { sha }), ["42"]).sha, sha);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { sha: `${"c".repeat(39)}d` }), ["42"]), /human_gate_sha/);
  assert.throws(() => prepareHumanGate(input({ sha, targetRef: `${"c".repeat(39)}d` })), /human_gate_sha/);
});

test("blast radius stays verbatim in the card and the hash", () => {
  const blastRadius = "touches the public contract only";
  const prepared = prepareHumanGate(input({ blastRadius, options: [] }));
  assert.equal(prepared.request.payload.verbatimRequired.blastRadius, blastRadius);
  assert.equal(prepared.fullText.includes(blastRadius), true);
  assert.equal(prepared.cardText.includes(blastRadius), true);
  const changed = prepareHumanGate(input({ blastRadius: `${blastRadius} more`, options: [] }));
  assert.notEqual(changed.request.payload.payloadHash, prepared.request.payload.payloadHash);
});

test("command secrets and local paths are redacted before the hash", () => {
  const prepared = prepareHumanGate(input({
    title: "t", prompt: "p", options: [], command: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 then /Users/alice/proj",
  }));
  assert.equal(prepared.request.payload.verbatimRequired.command, "token [REDACTED] then [LOCAL PATH]");
  assert.equal(prepared.request.payload.payloadHash, commandHash);
  assert.equal(createHash("sha256").update(canonicalJson(prepared.request.payload.verbatimRequired), "utf8").digest("hex"), commandHash);
});

test("gate preparation requires the caller's known-secret context", () => {
  const { knownSecrets: _omitted, ...missing } = input();
  assert.throws(() => prepareHumanGate(missing as PrepareHumanGateInput), /human_gate_secrets_unavailable/);
  assert.throws(() => prepareHumanGate({ ...missing, knownSecrets: null } as unknown as PrepareHumanGateInput), /human_gate_secrets_unavailable/);
  const prepared = prepareHumanGate(input({ command: "run synthetic-credential", knownSecrets: ["synthetic-credential"] }));
  assert.equal(prepared.request.payload.verbatimRequired.command, "run [REDACTED]");
});

test("short Basic auth and escaped local paths are redacted before hashing", () => {
  const secret = "Basic dXNlcjpwYXNz";
  const command = String.raw`run ${secret} \/Users\/alice\/repo`;
  const recognized = prepareHumanGate(input({ command }));
  assert.equal(recognized.request.payload.verbatimRequired.command, "run [REDACTED] [LOCAL PATH]");
  const structured = String.raw`{"note":"${secret}","paths":["\/Volumes\/team\/secret","\/private\/var\/hidden","\/home\/alice\/work","\/Users\/alice\/repo"],"keep":null}`;
  const expected = '{"keep":null,"note":"[REDACTED]","paths":["[LOCAL PATH]","[LOCAL PATH]","[LOCAL PATH]","[LOCAL PATH]"]}';
  const unknown = prepareHumanGate(input({ recognized: false, externalPayload: structured }));
  assert.equal(unknown.request.payload.verbatimRequired.rawRedactedPayload, expected);
  const nested = prepareHumanGate(input({ recognized: false, externalPayload: { nested: structured } }));
  assert.deepEqual(JSON.parse(nested.fullText), { nested: expected });
  const opaque = prepareHumanGate(input({ recognized: false, externalPayload: String.raw`note ${secret} \/Volumes\/team\/secret` }));
  assert.equal(opaque.fullText, "note [REDACTED] [LOCAL PATH]");
});

test("lone surrogates are rejected before verbatim text enters the hash or attachment", () => {
  const lone = "\ud800";
  assert.throws(() => prepareHumanGate(input({ options: [{ id: "keep", label: lone }] })), /human_gate_verbatim/);
  assert.throws(() => prepareHumanGate(input({ title: lone })), /human_gate_verbatim/);
  assert.throws(() => prepareHumanGate(input({ diff: lone })), /human_gate_verbatim/);
  assert.throws(() => prepareHumanGate(input({ recognized: false, externalPayload: { nested: lone } })), /human_gate_verbatim/);
});

test("non-diff overflow validates the durable snapshot against the displayed hash without a file", () => {
  const prepared = prepareHumanGate(input({ prompt: "long 🧪\n".repeat(600) }));
  const [customId] = buttonIds(renderHumanGatePayload(prepared));
  const click = { customId, messageId: "card", user: { id: "42", bot: false } };
  const handle = () => handleHumanGateButtonInteraction(click, prepared.request, ["42"], receipt(prepared), () => true);
  assert.equal(handle()?.optionId, "keep");
  Object.assign(prepared.request.payload.verbatimRequired, { prompt: "changed" });
  assert.throws(handle, /human_gate_hash/);
});

test("long payload splits into a preview, hash, and local deep link", () => {
  const prepared = prepareHumanGate(input({ prompt: "y".repeat(3500), options: [], kind: "approval" }));
  const rendered = renderHumanGatePayload(prepared);
  assert.equal(prepared.overflow, true);
  assert.equal(prepared.attachment, null);
  assertValidV2Message(rendered);
  assert.doesNotMatch(JSON.stringify(rendered.components), /attachment:\/\/|见附件/);
  assert.equal(rendered.files, undefined);
  assert.equal(prepared.cardText.includes(prepared.request.payload.payloadHash), true);
  assert.equal(prepared.cardText.includes(prepared.deepLink), true);
  assert.equal(prepared.deepLink, `http://127.0.0.1:${port}/?gate=${gateId}`);
  assert.ok(prepared.cardText.length <= 4000);
  assert.ok(prepared.cardText.length < prepared.fullText.length);
});

test("unrecognized external gate keeps unknown fields, redacts secrets, and rejects rationale", () => {
  const expected = '{"__proto__":{"note":"preserved"},"a":null,"mystery":{"note":"leave-me"},"nested":{"b":"[REDACTED]","keep":true,"path":"[LOCAL PATH]","token":"[REDACTED]"},"z":1}';
  const prepared = prepareHumanGate(input({
    recognized: false, kind: "approval", options: [],
    rawExternalKind: "external-check",
    externalPayload: {
      ["__proto__"]: { note: "preserved" },
      z: 1,
      nested: { b: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", path: "/Users/alice/proj", keep: true, token: "super-secret" },
      a: null,
      mystery: { note: "leave-me" },
    },
  }));
  assert.equal(prepared.request.payload.recognized, false);
  assert.equal(prepared.request.payload.verbatimRequired.rawExternalKind, "external-check");
  assert.equal(prepared.request.payload.verbatimRequired.rawRedactedPayload, expected);
  assert.equal(prepared.fullText, expected);
  assert.ok(prepared.textBlocks.includes(expected));
  assert.ok(prepared.cardText.includes(prepared.request.payload.payloadHash));
  assert.deepEqual(prepared.request.payload.botProcessable, { background: null, rationale: null });
  assert.equal(validateHumanGateReply(prepared.request, reply(prepared, { optionId: null }), ["42"], {
    attachment: Buffer.from(expected),
  }).gateId, gateId);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { optionId: null }), ["42"], {
    attachment: Buffer.from(`${expected} `),
  }), /human_gate_attachment/);
  assert.throws(() => prepareHumanGate(input({
    recognized: false, externalPayload: { mystery: { note: "leave-me" } }, botProcessable: { rationale: "because" },
  })), /human_gate_downgrade/);
});

test("long unrecognized payload preserves the redacted snapshot without an attachment", () => {
  const secret = `note ghp_abcdefghijklmnopqrstuvwxyz0123456789 ${"z".repeat(3600)} /Users/alice/proj`;
  const prepared = prepareHumanGate(input({ recognized: false, kind: "input", externalPayload: secret, options: [] }));
  const expected = `note [REDACTED] ${"z".repeat(3600)} [LOCAL PATH]`;
  assert.equal(prepared.fullText, expected);
  assert.equal(prepared.request.payload.verbatimRequired.rawRedactedPayload, expected);
  assert.equal(prepared.attachment, null);
  assert.equal(prepared.cardText.includes(prepared.deepLink), true);
  assert.equal(prepared.request.payload.botProcessable.rationale, null);
  const rendered = renderHumanGatePayload(prepared);
  assert.equal(rendered.files, undefined);
  assert.doesNotMatch(JSON.stringify(rendered.components), /attachment:\/\//);
});

test("tampered hash, attachment, actor, gate, and option are rejected", () => {
  const prepared = prepareHumanGate(input());
  const accepted = reply(prepared);
  assert.equal(validateHumanGateReply(prepared.request, accepted, ["42"]).optionId, "keep");
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { payloadHash: `${"d".repeat(64)}` }), ["42"]), /human_gate_hash/);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { actorId: "7" }), ["42"]), /human_gate_actor/);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { gateId: "cd".repeat(32) }), ["42"]), /human_gate_gate_id/);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { optionId: "missing" }), ["42"]), /human_gate_option/);
  assert.throws(() => validateHumanGateReply(prepared.request, accepted, ["42"], { bot: true }), /human_gate_actor/);
  const full = Buffer.from(prepared.fullText);
  assert.doesNotThrow(() => validateHumanGateReply(prepared.request, accepted, ["42"], { attachment: full }));
  const tampered = Buffer.from(full);
  tampered[0] = tampered[0]! ^ 1;
  assert.throws(() => validateHumanGateReply(prepared.request, accepted, ["42"], { attachment: tampered }), /human_gate_attachment/);
});

test("key order does not change the hash and bot text stays outside it", () => {
  const first = verbatim();
  const second: HumanGateVerbatim = {
    rawRedactedPayload: null, rawExternalKind: null, blastRadius: null, command: null, sha: null, pullRequest: null,
    draft: null, diff: null, options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], prompt: "p", title: "t",
  };
  assert.equal(computeHumanGatePayloadHash(first), computeHumanGatePayloadHash(second));
  const left = prepareHumanGate(input({ botProcessable: { background: "context", rationale: null } }));
  const right = prepareHumanGate(input({ botProcessable: { background: null, rationale: "prefer keep" } }));
  assert.equal(left.request.payload.payloadHash, right.request.payload.payloadHash);
  assert.notDeepEqual(left.request.payload.botProcessable, right.request.payload.botProcessable);
});

test("input replies are bounded", async () => {
  const prepared = prepareHumanGate(input({ kind: "input", entry: "apply_change", options: [] }));
  const accepted = reply(prepared, { optionId: null, inputText: "ship the note" });
  assert.equal(validateHumanGateReply(prepared.request, accepted, ["42"]).inputText, "ship the note");
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { optionId: null, inputText: "" }), ["42"]), /human_gate_input/);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { optionId: null, inputText: "a\0b" }), ["42"]), /human_gate_input/);
  assert.throws(() => validateHumanGateReply(prepared.request, reply(prepared, { optionId: null, inputText: "x".repeat(1501) }), ["42"]), /human_gate_input/);
});

test("presentation send forwards the gate without a Markdown attachment to Discord REST", async () => {
  const requests: Parameters<REST["post"]>[1][] = [];
  const rest = { async post(_route, options) { requests.push(options); return { id: "message-1" }; } } satisfies Pick<REST, "post">;
  const presentation = discordPresentationPort({ rest: rest as REST, user: null });
  const prepared = prepareHumanGate(input({
    recognized: false, externalPayload: "full\n".repeat(1000),
  }));
  const result = await presentation.send("channel", { content: "", humanGate: prepared }, "nonce");
  assert.equal(result, "message-1");
  assert.equal(requests[0]?.files, undefined);
  const body = renderHumanGatePayload(prepared);
  assertValidV2Message(body);
  assert.equal(body.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(requests[0]?.body, { components: body.components, flags: body.flags, allowed_mentions: { parse: [], replied_user: false }, nonce: "nonce", enforce_nonce: true });
  await presentation.send("channel", { content: "legacy" }, "nonce");
  assert.deepEqual(requests[1], { body: { content: "legacy", allowed_mentions: { parse: [], replied_user: false }, nonce: "nonce", enforce_nonce: true }, signal: undefined });
});

function receipt(prepared: ReturnType<typeof prepareHumanGate>, overrides: Partial<HumanGatePresentationReceipt> = {}): HumanGatePresentationReceipt {
  const { gateId, payloadHash, sha } = reply(prepared);
  return { gateId, payloadHash, sha, messageId: "card", active: true, ...overrides };
}

function buttonIds(rendered: ReturnType<typeof renderHumanGatePayload>) {
  const ids: string[] = [];
  const walk = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const record = value as { custom_id?: unknown };
    if (typeof record.custom_id === "string") ids.push(record.custom_id);
    for (const child of Object.values(record)) walk(child);
  };
  walk(rendered.components);
  return ids;
}
