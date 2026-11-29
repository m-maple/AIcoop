/**
 * `aicoop.yaml` の `timezone` の「今日の0時」（5.6 の1 の daily_limit）。
 */

interface ZonedParts {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  readonly h: number;
  readonly mi: number;
  readonly s: number;
}

function zonedParts(at: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    y: get("year"),
    m: get("month"),
    d: get("day"),
    h: get("hour"),
    mi: get("minute"),
    s: get("second"),
  };
}

/** その時刻の、その地域での UTC からのずれ（ミリ秒） */
function offsetMs(at: Date, timeZone: string): number {
  const p = zonedParts(at, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** `now` の、`timeZone` での日付の0時（UTC の時刻） */
export function startOfDayIn(now: Date, timeZone: string): Date {
  const p = zonedParts(now, timeZone);
  const midnightAsUtc = Date.UTC(p.y, p.m - 1, p.d);
  // ずれは日によって変わる（夏時間）ので、求めた時刻のずれでもう一度直す
  let guess = midnightAsUtc - offsetMs(now, timeZone);
  guess = midnightAsUtc - offsetMs(new Date(guess), timeZone);
  return new Date(guess);
}
