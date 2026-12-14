/** Wall-clock parts of a UTC instant in a time zone. */
function partsIn(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
  };
}

/** Offset of a time zone from UTC at an instant, in milliseconds. */
function offsetMs(date: Date, timeZone: string): number {
  const p = partsIn(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time in a time zone (handles DST). */
export function zonedTimeToUtc(
  y: number,
  m: number,
  d: number,
  hh: number,
  mm: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - offsetMs(new Date(guess), timeZone);
  t = guess - offsetMs(new Date(t), timeZone);
  return new Date(t);
}

/** The next occurrence of HH:MM in the time zone strictly after `from`. */
export function nextTimeInZone(hhmm: string, timeZone: string, from: Date = new Date()): Date {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  const p = partsIn(from, timeZone);
  let candidate = zonedTimeToUtc(p.year, p.month, p.day, hh, mm, timeZone);
  if (candidate.getTime() <= from.getTime()) {
    const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    candidate = zonedTimeToUtc(
      next.getUTCFullYear(),
      next.getUTCMonth() + 1,
      next.getUTCDate(),
      hh,
      mm,
      timeZone,
    );
  }
  return candidate;
}

/** Start of the local day containing `at`, as a UTC instant. */
export function startOfDayInZone(at: Date, timeZone: string): Date {
  const p = partsIn(at, timeZone);
  return zonedTimeToUtc(p.year, p.month, p.day, 0, 0, timeZone);
}
