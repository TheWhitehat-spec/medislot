'use client';

import { useState } from 'react';
import { formatTime } from '@/lib/format';

/** `null` = the day is over, `[]` = fully booked. */
export type SlotsByDay = Record<string, string[] | null>;

const part = (day: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', ...o }).format(new Date(`${day}T00:00:00Z`));

/** Days on top, that day's free times below. Used in Medimo's chat and on the booking page. */
export function SlotPicker({ slotsByDay, tz, value, disabled, onPick }: { slotsByDay: SlotsByDay; tz: string; value: string; disabled?: boolean; onPick: (slot: string) => void }) {
  const days = Object.keys(slotsByDay);
  const [day, setDay] = useState(days.find((d) => slotsByDay[d]?.includes(value)) ?? days.find((d) => slotsByDay[d]?.length) ?? '');
  const slots = slotsByDay[day] ?? [];
  const isMorning = (s: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date(s))) < 12;
  const sessions = [
    ['Morning', slots.filter(isMorning)],
    ['Afternoon', slots.filter((s) => !isMorning(s))],
  ] as const;
  return (
    <>
      <div className="days" role="group" aria-label="Day">
        {days.map((d) => (
          <button key={d} type="button" className="day" aria-pressed={d === day} disabled={disabled || !slotsByDay[d]?.length} onClick={() => setDay(d)}>
            <span>{part(d, { weekday: 'short' })}</span>
            <strong>{part(d, { day: 'numeric' })}</strong>
            <small>{slotsByDay[d] ? (slotsByDay[d].length ? part(d, { month: 'short' }) : 'Full') : 'Closed'}</small>
          </button>
        ))}
      </div>
      <div className="slot-list">
        {sessions.map(([label, list]) =>
          list.length ? (
            <div key={label} role="group" aria-label={`${label} times`}>
              <p className="muted">{label}</p>
              <div className="slots">
                {list.map((s) => (
                  <button key={s} type="button" className="slot" aria-pressed={s === value} disabled={disabled} onClick={() => onPick(s)}>
                    {formatTime(s, tz)}
                  </button>
                ))}
              </div>
            </div>
          ) : null,
        )}
      </div>
    </>
  );
}
