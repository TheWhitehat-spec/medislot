import 'server-only';
import { CLINIC } from '@/lib/clinic';

// Server-generated slot grid (DESIGN §17 M1). Clinic-wide hours until per-doctor availability
// (DoctorAvailability, CP3) exists; a slotStart is only ever accepted if this module produced it.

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
const isYmd = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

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

/** Days open for online booking: today to Saturday of the same week, never next week. */
export function bookableDays(now: Date, tz: string): string[] {
  const today = clinicDate(now, tz);
  // Sunday: the clinic is closed and the new week only opens on Monday (PM decision, 2026-12-22).
  if (weekday(today) === 0) return [];
  return Array.from({ length: 7 - weekday(today) }, (_, i) => addDays(today, i));
}

/** Monday to Saturday of the open week, for display: the days already gone are shown as closed. */
export function clinicWeek(now: Date, tz: string): string[] {
  const open = bookableDays(now, tz);
  if (!open.length) return [];
  return Array.from({ length: weekday(open[0]!) - 1 }, (_, i) => addDays(open[0]!, i + 1 - weekday(open[0]!))).concat(open);
}

/** Every online slot of a clinic day, past ones included (capacity rules need the whole day). */
export function daySlots(ymd: string, slotMinutes: number, tz: string): Slot[] {
  if (!isYmd(ymd) || weekday(ymd) === 0) return [];
  const out: Slot[] = [];
  for (const [from, to] of [[CLINIC.opens, CLINIC.lunchFrom], [CLINIC.lunchTo, CLINIC.closes]] as const) {
    for (let m = from; m + slotMinutes <= to; m += slotMinutes) out.push({ start: toInstant(ymd, m, tz), end: toInstant(ymd, m + slotMinutes, tz) });
  }
  return out;
}

/** Unpaid holds may take at most 25% of a doctor's free slots for the day, minimum 1 (H3). */
export const maxUnpaidHolds = (freeSlots: number) => Math.max(1, Math.floor(freeSlots * 0.25));
