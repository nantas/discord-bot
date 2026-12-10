import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ModelRef } from "@earendil-works/pi-durable";

function tokenLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** Registers the Magpie provider for the one model the control-plane conversation uses. */
export async function configureControlModels({ baseUrl, apiKey, modelId, allowUnlisted = false, fetcher = fetch }: {
  baseUrl: string; apiKey: string; modelId: string; allowUnlisted?: boolean; fetcher?: typeof fetch;
}): Promise<{ models: ReturnType<typeof createModels>; modelRef: ModelRef }> {
  const endpoint = URL.parse(baseUrl);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("策略中的 magpie.baseUrl 必须是有效的 HTTP(S) API 地址");
  }
  if (!modelId || /[\s\p{Cc}]/u.test(modelId)) throw new Error("策略中的 magpie.model 必须是有效的模型 ID");
  let response: Response;
  try {
    response = await fetcher(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error("无法连接 Magpie，请检查它是否正在运行以及 magpie.baseUrl 是否正确");
  }
  if (!response.ok) throw new Error(`Magpie 模型列表请求失败（HTTP ${response.status}）`);
  const catalog: unknown = await response.json().catch(() => undefined);
  if (!catalog || typeof catalog !== "object" || !("data" in catalog) || !Array.isArray(catalog.data)) throw new Error("Magpie 返回了无效的模型列表");
  const entry = catalog.data.find((item): item is Record<string, unknown> => !!item && typeof item === "object" && "id" in item && item.id === modelId);
  if (!entry && !allowUnlisted) throw new Error(`Magpie 没有提供模型 ${modelId}`);
  const contextWindow = tokenLimit(entry?.context_window, 128_000);
  const models = createModels();
  models.setProvider(createProvider<"openai-completions">({
    id: "magpie",
    name: "Magpie",
    baseUrl,
    auth: { apiKey: { name: "Magpie API key", resolve: async () => ({ auth: { apiKey } }) } },
    models: [{
      id: modelId, name: typeof entry?.display_name === "string" ? entry.display_name : modelId, api: "openai-completions", provider: "magpie", baseUrl,
      reasoning: entry?.reasoning === true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow,
      maxTokens: Math.min(contextWindow, tokenLimit(entry?.max_output_tokens, 16_384)), compat: { sendSessionAffinityHeaders: true },
    }],
    api: openAICompletionsApi(),
  }));
  return { models, modelRef: { provider: "magpie", modelId } };
}
