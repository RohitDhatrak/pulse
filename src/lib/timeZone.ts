/** True for a time zone the runtime knows (IANA names like "Asia/Kolkata"). */
export function isTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * A user's zone: an IANA name, or the current one plus those lived in before, oldest first (`zoneAfterChange`). Local
 * day `until` is the first in the next zone and starts at the instant `at`; every earlier day keeps its old midnights.
 * Each instant belongs to exactly one day. The day a change shortens or stretches can last about 13 to 35 hours.
 */
export type EarlierZone = { until: string; at: number; timeZone: string };
export type Zone = string | { current: string; earlier: EarlierZone[] };

export const currentZone = (z: Zone) => (typeof z === "string" ? z : z.current);
/** The IANA zone of local `day` (the day of a change: the new one). */
export const zoneOn = (z: Zone, day: string) => (typeof z === "string" ? z : (z.earlier.find((e) => day < e.until)?.timeZone ?? z.current));
/** The IANA zone in force at instant `s`. */
export const zoneAt = (z: Zone, s: number) => (typeof z === "string" ? z : (z.earlier.find((e) => s < e.at)?.timeZone ?? z.current));
