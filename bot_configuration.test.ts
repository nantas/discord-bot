import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { configureControlModels } from "./bot_models.ts";
import { parseWorkflowConfigV2 } from "./native_config.ts";

const workhorse = { id: "group/workhorse", context_window: 64_000, max_output_tokens: 8_000, reasoning: true };
const baseUrl = "http://127.0.0.1:3425/v1";

test("Magpie fetches one catalog and registers the selected model with its own metadata", async () => {
  let calls = 0;
  const fast = { id: "group/fast", display_name: "Fast model", context_window: 3200, max_output_tokens: 4000 };
  const fetcher: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(url, `${baseUrl}/models`);
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer magpie");
    assert.equal(options?.redirect, "error");
    return Response.json({ data: [workhorse, fast, { id: "unselected" }] });
  };
  const { models, modelRef } = await configureControlModels({ baseUrl, apiKey: "magpie", modelId: workhorse.id, fetcher });
  assert.equal(calls, 1);
  assert.deepEqual(modelRef, { provider: "magpie", modelId: workhorse.id });
  assert.deepEqual(models.getModels("magpie").map(({ id }) => id), [workhorse.id]);
  const model = models.getModel("magpie", workhorse.id);
  assert.equal(model?.api, "openai-completions");
  assert.equal(model?.reasoning, true);
  assert.equal(model?.contextWindow, 64_000);
  assert.equal(model?.maxTokens, 8_000);
  const { models: other } = await configureControlModels({ baseUrl: `${baseUrl}/`, apiKey: "magpie", modelId: fast.id, fetcher });
  const second = other.getModel("magpie", fast.id);
  assert.equal(second?.name, "Fast model");
  assert.equal(second?.contextWindow, 3200);
  assert.equal(second?.maxTokens, 3200);
});

test("startup rejects an unavailable model unless unlisted models are allowed", async () => {
  const catalog: typeof fetch = async () => Response.json({ data: [workhorse] });
  await assert.rejects(configureControlModels({ baseUrl, apiKey: "magpie", modelId: "group/missing", fetcher: catalog }), /没有提供模型 group\/missing/);
  const { modelRef } = await configureControlModels({ baseUrl, apiKey: "magpie", modelId: "group/missing", allowUnlisted: true, fetcher: catalog });
  assert.equal(modelRef.modelId, "group/missing");
  await assert.rejects(configureControlModels({ baseUrl, apiKey: "magpie", modelId: "", fetcher: catalog }), /magpie\.model/);
  await assert.rejects(configureControlModels({ baseUrl: "ftp://127.0.0.1:3425/v1", apiKey: "magpie", modelId: workhorse.id, fetcher: catalog }), /magpie\.baseUrl/);
  await assert.rejects(configureControlModels({ baseUrl, apiKey: "magpie", modelId: workhorse.id, fetcher: async () => new Response(null, { status: 503 }) }), /HTTP 503/);
  await assert.rejects(configureControlModels({ baseUrl, apiKey: "magpie", modelId: workhorse.id, fetcher: async () => Response.json({}) }), /无效的模型列表/);
  await assert.rejects(configureControlModels({ baseUrl, apiKey: "magpie", modelId: workhorse.id,
    fetcher: async () => { throw new TypeError("connection refused"); } }), /无法连接 Magpie/);
});

test("the packaged workflow declares its primary Discord channel", () => {
  const file = readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8");
  const workflow = parseWorkflowConfigV2(file);
  assert.deepEqual(workflow.discordChannels, [{ alias: "dwbonk-design", role: "primary" }]);
  assert.equal(workflow.discordChannel, "dwbonk-design");
});

test("the control-plane conversation prompt is a nonempty packaged file", () => {
  const prompt = readFileSync(new URL("./prompts/control-plane.md", import.meta.url), "utf8");
  assert.ok(prompt.trim().length > 200);
  for (const tool of ["inspect_fleet", "search_past_buckets", "read_repo_at_ref", "dispatch_work_step", "close_work_lease"]) {
    assert.ok(prompt.includes(`\`${tool}\``), tool);
  }
  assert.match(prompt, /GitHub 只读工具/);
  assert.match(prompt, /零工作进程启动/);
  assert.match(prompt, /运维频道对工作租约只读/);
  assert.match(prompt, /避免重复播报/);
});
