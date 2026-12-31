// Local-time helpers shared by the sources, the pipeline and the queries. Instants are unix seconds;
// days are local `YYYY-MM-DD` in the configured IANA zone.

import { currentZone, type EarlierZone, type Zone, zoneAt, zoneOn } from "@/lib/timeZone";
export { currentZone, type EarlierZone, type Zone, zoneAt, zoneOn };

/** The zone after moving to `next` at instant `now`: days already over keep their bounds, and today never goes backwards. */
export function zoneAfterChange(z: Zone, next: string, now: number): Zone {
  if (currentZone(z) === next) return z;
  const earlier = typeof z === "string" ? [] : z.earlier;
  const [was, is] = [localDay(now, z), localDay(now, next)];
  const last = earlier.at(-1);
  let list: EarlierZone[];
  if (last && last.until >= is && last.until === was) {
    // A second change on the same day replaces the first; changing back undoes it.
    list = last.timeZone === next ? earlier.slice(0, -1) : earlier;
  } else {
    // New clock already on the next day (a move east): that day starts at its own midnight. Otherwise today is the day of the change.
    const e = is > was ? { until: is, at: Math.max(localMidnight(is, next), localMidnight(was, z)) } : { until: was, at: localMidnight(was, z) };
    list = [...earlier, { ...e, timeZone: currentZone(z) }];
  }
  return list.length ? { current: next, earlier: list } : next;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Local wall-clock reading of instant `s`: the day, `HH:mm:ss`, and that wall time read as if it were UTC. */
export function wall(s: number, zone: Zone) {
  const tz = zoneAt(zone, s);
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(s * 1000)).map((x) => [x.type, x.value]));
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}:${p.second}`,
    asUtc: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) / 1000,
  };
}

/** The local day containing instant `s`. */
export function localDay(s: number, zone: Zone): string {
  const { day } = wall(s, zone);
  if (typeof zone === "string") return day;
  // Around a change the clock can show a day again, or one that the change moved: the bounds decide.
  const began = zone.earlier.findLast((e) => s >= e.at)?.until;
  const ends = zone.earlier.find((e) => s < e.at)?.until;
  if (began && day < began) return began;
  return ends && day >= ends ? addDays(ends, -1) : day;
}

export const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Whole days from `from` to `to`. */
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/**
 * The first instant of local `day`. Midnight is tried under each offset in force within a day of it, and the
 * earliest candidate that falls on `day` wins: the first of a repeated midnight (fall-back to 00:00), or the
 * transition itself when a spring-forward at 00:00 skips midnight (Santiago, Havana, Azores...).
 */
export function localMidnight(day: string, zone: Zone): number {
  if (typeof zone !== "string") {
    const change = zone.earlier.find((e) => e.until === day);
    if (change) return change.at;
  }
  const tz = zoneOn(zone, day);
  const utc = Date.parse(`${day}T00:00:00Z`) / 1000;
  const offset = (s: number) => wall(s, tz).asUtc - s;
  return Math.min(...[-86_400, 0, 86_400].map((d) => utc - offset(utc + d)).filter((s) => localDay(s, tz) === day));
}

/** The instant a local wall time (`YYYY-MM-DDTHH:mm[:ss]`) names in `tz`; in a DST gap, the same offset trick as localMidnight. */
export function fromWall(civil: string, zone: Zone): number {
  const tz = zoneOn(zone, civil.slice(0, 10));
  const utc = Date.parse(`${civil.length === 16 ? `${civil}:00` : civil}Z`) / 1000;
  const offset = (s: number) => wall(s, tz).asUtc - Math.floor(s);
  return utc - offset(utc - offset(utc));
}

/** The instant the clock shows `min` minutes past midnight on `day` (over 1440: the next day). Right on days the clocks change. */
export function atClock(day: string, min: number, zone: Zone): number {
  const s = Math.round(min * 60);
  const inDay = ((s % 86_400) + 86_400) % 86_400;
  return fromWall(`${addDays(day, Math.floor(s / 86_400))}T${new Date(inDay * 1000).toISOString().slice(11, 19)}`, zone);
}

/** Seconds `tz` is ahead of UTC at instant `s`. */
export const utcOffsetS = (s: number, zone: Zone) => wall(s, zone).asUtc - Math.floor(s);

/** Minutes past midnight the clock shows at instant `s`, in the zone it was in: 07:00 is 420 on days the clocks change too. */
export function localMinutes(s: number, zone: Zone) {
  const [h, m, sec] = wall(s, zone).time.split(":").map(Number);
  return Math.round(h * 60 + m + sec / 60);
}

// Age from a `YYYY-MM-DD` birth date on a `YYYY-MM-DD` day. Both agree on every day: fractionalYears floors
// to wholeYears and equals it on a birthday. A Feb 29 birthday falls on Mar 1 in common years.

/** Completed years on `day`; the birthday itself counts. The Sleep Planner's in-bed cap and the max-HR estimate use this. */
export function wholeYears(birthDate: string, day: string) {
  const [by, bm, bd] = birthDate.split("-").map(Number);
  const [y, m, d] = day.split("-").map(Number);
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

/** Completed years plus the elapsed share of the current birthday year. Healthspan and fitness use this. */
export function fractionalYears(birthDate: string, day: string) {
  const whole = wholeYears(birthDate, day);
  const [by, bm, bd] = birthDate.split("-").map(Number);
  const birthday = (n: number) => Date.UTC(by + n, bm - 1, bd); // Feb 29 in a common year rolls to Mar 1
  return whole + (Date.parse(day) - birthday(whole)) / (birthday(whole + 1) - birthday(whole));
}
