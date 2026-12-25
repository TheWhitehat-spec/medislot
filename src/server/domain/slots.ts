import 'server-only';
import { CLINIC } from '@/lib/clinic';

// The clinic's appointment times, in clinic hours. A time is only ever accepted if this file produced it.

export interface Slot {
  start: Date;
  end: Date;
}

function wallClock(at: Date, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return { ymd: `${p.year}-${p.month}-${p.day}`, asUtcMs: Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) };
}

/** Clinic calendar date (YYYY-MM-DD) of an instant. */
export const clinicDate = (at: Date, tz: string) => wallClock(at, tz).ymd;

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The instant at which clinic clocks show `minutes` past midnight on `ymd`. */
function toInstant(ymd: string, minutes: number, tz: string): Date {
  const wanted = Date.parse(`${ymd}T00:00:00Z`) + minutes * 60_000;
  const offset = wallClock(new Date(wanted), tz).asUtcMs - wanted;
  const guess = wanted - offset;
  // Second pass settles days on which the clock changes.
  return new Date(guess + (wanted - wallClock(new Date(guess), tz).asUtcMs));
}

/** 0 = Sunday, the day the clinic is closed. */
const weekday = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

/** Online days still ahead, this week's and next week's: Monday, Tuesday and Wednesday. Walk-ins have the rest. */
export function onlineWeeks(now: Date, tz: string): [string[], string[]] {
  const today = clinicDate(now, tz);
  const monday = addDays(today, -((weekday(today) + 6) % 7));
  const from = (n: number) => [n, n + 1, n + 2].map((i) => addDays(monday, i)).filter((day) => day >= today);
  return [from(0), from(7)];
}

/** Every online slot of a clinic day, past ones included (capacity rules need the whole day). */
export function daySlots(ymd: string, slotMinutes: number, tz: string): Slot[] {
  if (weekday(ymd) === 0) return [];
  const out: Slot[] = [];
  for (const [from, to] of [[CLINIC.opens, CLINIC.lunchFrom], [CLINIC.lunchTo, CLINIC.closes]] as const) {
    for (let m = from; m + slotMinutes <= to; m += slotMinutes) out.push({ start: toInstant(ymd, m, tz), end: toInstant(ymd, m + slotMinutes, tz) });
  }
  return out;
}

/** Unpaid holds may take at most 25% of a doctor's free slots for the day, and always at least 1. */
export const maxUnpaidHolds = (freeSlots: number) => Math.max(1, Math.floor(freeSlots * 0.25));
