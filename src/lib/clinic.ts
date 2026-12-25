// Clinic hours, the same as on the staff side (clinic/booking.py). Shared by the slot rules (server) and what Medimo tells patients (browser).

/** Minutes from midnight, clinic time. */
export const CLINIC = {
  opens: 9 * 60,
  walkInsFrom: 9 * 60 + 30,
  lunchFrom: 13 * 60,
  lunchTo: 14 * 60,
  closes: 17 * 60,
} as const;

const clock = (m: number) => `${((Math.floor(m / 60) + 11) % 12) + 1}${m % 60 ? `:${String(m % 60).padStart(2, '0')}` : ''} ${m < 720 ? 'am' : 'pm'}`;

export const HOURS_TEXT = `Online consultations are Monday to Wednesday, ${clock(CLINIC.opens)} to ${clock(CLINIC.closes)}, with a lunch break from ${clock(CLINIC.lunchFrom)} to ${clock(CLINIC.lunchTo)}. Walk-ins are welcome Thursday to Saturday from ${clock(CLINIC.walkInsFrom)}.`;
