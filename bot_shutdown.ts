import { runtimeLog } from "./runtime_log.ts";

export async function exitAfterCleanup(cleanup: () => Promise<void>, timeoutMs = 10_000): Promise<never> {
  const deadline = setTimeout(() => {
    runtimeLog("Bot 关闭超时，强制退出");
    process.exit(process.exitCode || 1);
  }, timeoutMs);
  try {
    await cleanup();
  } catch {
    runtimeLog("Bot 关闭失败");
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
  process.exit(process.exitCode ?? 0);
}
