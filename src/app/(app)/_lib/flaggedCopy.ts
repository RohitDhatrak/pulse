/** Home's card for vitals outside their range, naming them (spec §7.1). */
export function flaggedCopy({ count, names }: { count: number; names: string[] }) {
  const one = count === 1
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? (one ? "One vital" : "Some vitals"))
  return {
    title: `${count} ${one ? "vital" : "vitals"} outside your normal range`,
    body: `${list} ${one ? "is" : "are"} outside your usual range. This can be an early sign of illness or heavy strain.`,
  }
}
