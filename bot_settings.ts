import { readFileSync } from "node:fs";

const stringSettings = new Set([
  "DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID", "GITHUB_TOKEN",
  "DISCORD_MODEL_PROVIDER", "DISCORD_ASK_MODEL", "DISCORD_ANNOUNCE_MODEL", "DISCORD_DIGEST_MODEL",
  "OPENAI_API_KEY", "MAGPIE_BASE_URL", "MAGPIE_API_KEY",
  "STATE_PATH", "DISCORD_ASK_STATE_PATH",
]);

export function readBotSettings(path: string | undefined) {
  if (path === undefined) return { env: process.env, channelRepos: undefined, askChannels: undefined };

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error("无法读取指定的 settings.json", { cause: error });
  }
  let settings: unknown;
  try {
    settings = JSON.parse(content);
  } catch {
    throw new Error("settings.json 必须是有效的 JSON");
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("settings.json 必须是 JSON 对象");
  }

  const env: NodeJS.ProcessEnv = {};
  let channelRepos: unknown;
  let askChannels: unknown;
  for (const [key, value] of Object.entries(settings)) {
    if (key === "DISCORD_CHANNEL_REPOS") {
      channelRepos = value;
      continue;
    }
    if (key === "DISCORD_ASK_CHANNELS") {
      askChannels = value;
      continue;
    }
    if (stringSettings.has(key)) {
      if (typeof value !== "string") throw new Error(`settings.json 中的 ${key} 必须是字符串`);
      env[key] = value;
    } else if (key === "POLL_INTERVAL_SECONDS" || key === "ANNOUNCEMENT_MAX_AGE_MINUTES") {
      if (!Number.isSafeInteger(value)) throw new Error(`settings.json 中的 ${key} 必须是整数`);
      env[key] = String(value);
    } else if (key === "MAGPIE_ALLOW_UNLISTED_MODEL") {
      if (typeof value !== "boolean") throw new Error("settings.json 中的 MAGPIE_ALLOW_UNLISTED_MODEL 必须是布尔值");
      env[key] = String(value);
    } else {
      throw new Error("settings.json 包含未知的配置字段");
    }
  }
  return { env, channelRepos, askChannels };
}

export function v2Worktree(config: import("./native_config.ts").NativeConfig, repository: string) {
  const workflow = config.v2Workflows?.get(repository.toLowerCase());
  if (!workflow) throw new Error(`unknown_repository:${repository}`);
  return { path: workflow.repoRoot };
}

export function v2WorkReposByChannel(config: import("./native_config.ts").NativeConfig) {
  const channels = new Map<string, string[]>();
  for (const workflow of config.v2Workflows?.values() ?? []) {
    const id = config.instance.discord.channelIds[workflow.discordChannel];
    const repos = channels.get(id) ?? [];
    repos.push(workflow.repository.toLowerCase());
    channels.set(id, repos);
  }
  return channels;
}

export async function readNativeBotSettings(path: string) {
  const { readNativeConfig, resolveSecret } = await import("./native_config.ts");
  const config = readNativeConfig(path);
  const { discord, magpie } = config.instance;
  const channels = new Map<string, string[]>();
  for (const workflow of [...config.workflows.values(), ...(config.v2Workflows?.values() ?? [])]) {
    const id = discord.channelIds[workflow.discordChannel];
    const repos = channels.get(id) ?? [];
    repos.push(workflow.repository);
    channels.set(id, repos);
  }
  const env: NodeJS.ProcessEnv = {
    DISCORD_BOT_TOKEN: resolveSecret(discord.secretRef),
    DISCORD_GUILD_ID: discord.guildId,
    DISCORD_MODEL_PROVIDER: "magpie",
    DISCORD_ASK_MODEL: magpie.model,
    MAGPIE_BASE_URL: magpie.baseUrl,
    MAGPIE_API_KEY: resolveSecret(magpie.secretRef),
  };
  return { config, env, channelRepos: Object.fromEntries(channels), askChannels: undefined };
}
