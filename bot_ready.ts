import { runtimeLog } from "./runtime_log.ts";

export const BOT_READY_MARKER = "discord-project-bot ready";

export function logReady(failedChannelIds: readonly string[] = []) {
  if (failedChannelIds.length) runtimeLog(`以下频道的播报状态尚未打开，将继续重试：${failedChannelIds.join(", ")}`, undefined,
    { errorKey: "channel_pending", level: "warn" });
  console.log(BOT_READY_MARKER);
}
