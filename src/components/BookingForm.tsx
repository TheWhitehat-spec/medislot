'use client';

import { useActionState, useState } from 'react';
import { bookAction } from '@/app/actions/booking';
import { formatWhen } from '@/lib/format';
import { SlotPicker, type SlotsByDay } from './SlotPicker';

/** Pick a day, pick a time, say why, then hold it and pay. */
export function BookingForm({
  doctorId,
  slotsByDay,
  reason,
  fee,
  tz,
  challengeToken,
}: {
  doctorId: string;
  slotsByDay: SlotsByDay;
  reason: string;
  fee: string;
  tz: string;
  challengeToken: string;
}) {
  const [state, action, pending] = useActionState(bookAction, {});
  const [slot, setSlot] = useState('');
  const [why, setWhy] = useState(reason);

  return (
    <form action={action}>
      <input type="hidden" name="doctorId" value={doctorId} />
      <input type="hidden" name="slotStart" value={slot} />
      <input type="hidden" name="ms_challenge" value={challengeToken} />
      <div className="hp" aria-hidden="true">
        <label htmlFor="website">Leave this empty</label>
        <input id="website" name="website" type="text" tabIndex={-1} autoComplete="off" />
      </div>

      <section className="book-section">
        <h2>Day and time</h2>
        <SlotPicker slotsByDay={slotsByDay} tz={tz} value={slot} onPick={setSlot} />
      </section>

      <section className="book-section field">
        <label htmlFor="reason">What should the doctor know?</label>
        <textarea id="reason" name="reason" rows={3} minLength={3} maxLength={500} required value={why} onChange={(e) => setWhy(e.target.value)} />
      </section>

      {state.error && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
      <div className="paybar">
        <span>
          <strong>{slot ? formatWhen(slot, tz) : 'Pick a time to continue'}</strong>
          <br />
          <span className="muted">We hold it for 10 minutes while you pay.</span>
        </span>
        <button type="submit" className="btn" disabled={!slot || pending}>
          {pending ? 'Holding your time…' : `Continue to pay ${fee}`}
        </button>
      </div>
    </form>
  );
}
