export type BucketSchedule = { timezone: string; boundaries: readonly number[] };

export const beijingBucketSchedule: BucketSchedule = { timezone: "Asia/Shanghai", boundaries: [0, 8, 12, 14, 16, 18, 20, 22] };
export const hourlyBucketSchedule: BucketSchedule = { timezone: "UTC", boundaries: Array.from({ length: 24 }, (_, hour) => hour) };

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const isoStart = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, "Z");

export function createBucketClock(schedule: BucketSchedule = beijingBucketSchedule) {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: schedule.timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const localTime = (ms: number) => {
    const fields = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
  };
  let cachedDay: number | undefined;
  let starts: number[] = [];
  function around(now: number) {
    const localDay = Math.floor(localTime(now) / dayMs) * dayMs;
    if (localDay !== cachedDay) {
      // Resolve each local boundary against offsets near the date. This handles
      // fractional offsets, skips nonexistent wall times and distinguishes repeated hours.
      const offsets = new Set<number>();
      for (let instant = localDay - 3 * dayMs; instant <= localDay + 3 * dayMs; instant += 6 * hourMs) {
        offsets.add(localTime(instant) - instant);
      }
      const candidates = new Set<number>();
      for (let day = localDay - 2 * dayMs; day <= localDay + 2 * dayMs; day += dayMs) {
        for (const hour of schedule.boundaries) {
          const wall = day + hour * hourMs;
          for (const offset of offsets) {
            const instant = wall - offset;
            if (localTime(instant) === wall) candidates.add(instant);
          }
        }
      }
      starts = [...candidates].sort((a, b) => a - b);
      cachedDay = localDay;
    }
    const next = starts.findIndex(start => start > now);
    return { start: starts[next - 1], previous: starts[next - 2], end: starts[next] };
  }
  const timeLabel = new Intl.DateTimeFormat("en-GB", { timeZone: schedule.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return {
    bucketWindowStart: (now: number) => isoStart(around(now).start),
    previousBucketWindowStart: (now: number) => isoStart(around(now).previous),
    label(now: number) {
      const { start, end } = around(now);
      const endLabel = timeLabel.format(end);
      return `${timeLabel.format(start)}–${endLabel === "00:00" ? "24:00" : endLabel} ${schedule.timezone === "Asia/Shanghai" ? "CST" : schedule.timezone}`;
    },
  };
}
