// Display formatting shared by server and client.

export function formatMoney(minor: number, currency = 'INR'): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency, minimumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100);
}

export function formatTime(at: Date | string, tz: string): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(at));
}

export function formatDay(at: Date | string, tz: string): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(at));
}

export const formatWhen = (at: Date | string, tz: string) => `${formatDay(at, tz)}, ${formatTime(at, tz)}`;

/** "Sat, 26 Dec, 4:30 pm": for narrow places. */
export function formatWhenShort(at: Date | string, tz: string): string {
  return `${new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(at))}, ${formatTime(at, tz)}`;
}
