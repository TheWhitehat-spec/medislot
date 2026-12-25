'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { medimoDoctorsAction, medimoRegisterAction } from '@/app/actions/medimo';
import { SlotPicker } from '@/components/SlotPicker';
import { HOURS_TEXT } from '@/lib/clinic';
import { formatTime, formatWhen, formatWhenShort } from '@/lib/format';
import { emailField } from '@/lib/patientFields';
import { CONCERNS, firstName, hasTimes, readDoctor, readEmail, readName, urgency, type Concern, type Field, type OpenDoctor } from '@/lib/medimo';
import { MedimoFigure, type Mood } from './MedimoFigure';

type Step = Field | 'urgent' | 'sure' | 'confirm' | 'working' | 'done' | 'failed';
interface Message {
  id: number;
  from: 'medimo' | 'you';
  text: string;
}
interface Card {
  name: string;
  email: string;
  issue: string;
  concern: Concern | '';
  doctor: OpenDoctor | null;
  /** ISO start of the chosen slot. */
  time: string;
  /** No free time suited them: register now, choose a time after signing in. */
  timeLater: boolean;
}
const EMPTY: Card = { name: '', email: '', issue: '', concern: '', doctor: null, time: '', timeLater: false };

const GREETING =
  'Hi, I’m Medimo, your booking assistant. Just tell me your name, your email address, your medical issue and which doctor you’d like to meet. I’ll find you a time, register you myself and send your unique patient ID and login details to your email.';

const ASK: Record<Exclude<Field, 'doctor' | 'time'>, (c: Card) => string> = {
  name: () => 'Let’s start with your full name.',
  email: (c) => `Nice to meet you, ${firstName(c.name)}. What’s your email address? That’s where your login details will go.`,
  issue: () => 'And what would you like the doctor to help you with? A sentence or two is enough.',
  concern: () => 'Do you have a heart or lung problem? We have a specialist for each.',
};
const LABEL: Record<Field, string> = { name: 'Full name', email: 'Email', issue: 'Concern', concern: 'Heart or lungs', doctor: 'Doctor', time: 'Time' };
const ORDER: Field[] = ['name', 'email', 'issue', 'concern', 'doctor', 'time'];
const WORK = ['Reserving your time', 'Creating your unique patient ID', 'Setting a temporary password', 'Sending your login details'];

const clock = () => Date.now();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The server refuses a form token used within 3 seconds of being issued (bot check). */
const TOKEN_AGE_MS = 3_300;

export function MedimoDesk({ challengeToken, devOutbox, tz }: { challengeToken: string; devOutbox: boolean; tz: string }) {
  const [step, setStep] = useState<Step>('name');
  const [card, setCard] = useState<Card>(EMPTY);
  /** The doctors for their concern, with free times; null when they could not be loaded. */
  const [doctors, setDoctors] = useState<OpenDoctor[] | null>(null);
  const [messages, setMessages] = useState<Message[]>([
    { id: 1, from: 'medimo', text: GREETING },
    { id: 2, from: 'medimo', text: ASK.name(EMPTY) },
  ]);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [danger, setDanger] = useState<'crisis' | 'emergency'>('emergency');
  const [consent, setConsent] = useState({ treatment: false, billing: false, notifications: false });
  const [honeypot, setHoneypot] = useState('');
  const [workDone, setWorkDone] = useState(0);
  const token = useRef({ value: challengeToken, at: 0 });
  const nextId = useRef(3);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' });
  }, [messages, typing, step, workDone]);

  // "Please don't close this tab": the browser asks too, but only while Medimo is working.
  useEffect(() => {
    if (step !== 'working') return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [step]);

  const push = (from: Message['from'], text: string) => setMessages((m) => [...m, { id: nextId.current++, from, text }]);

  async function reply(text: string, next: Step) {
    setTyping(true);
    await wait(Math.min(1_400, 500 + text.length * 6));
    setTyping(false);
    push('medimo', text);
    setStep(next);
  }

  function advance(c: Card) {
    const missing = ORDER.find((f) => !c[f]);
    if (missing === 'doctor') return offerDoctors(c);
    if (missing === 'time') return c.timeLater ? review(c) : offerTimes(c);
    if (missing) return reply(ASK[missing](c), missing);
    return review(c);
  }

  const review = (c: Card) =>
    reply(`Here’s your card. If everything is right, agree to the two consents and I’ll ${c.time ? `book ${formatWhen(c.time, tz)} for you` : 'register you'}.`, 'confirm');

  async function offerDoctors(c: Card) {
    if (!c.concern) return;
    setTyping(true);
    const found = await medimoDoctorsAction(c.concern).catch(() => null);
    setDoctors(found);
    if (!found) return reply('I couldn’t load the doctors just now. Please try again in a moment.', 'doctor');
    if (!found.length) return reply(`No doctors are taking online bookings right now. ${HOURS_TEXT}`, 'doctor');
    return reply(found.length > 1 ? 'These doctors can see you. Which one would you like to meet?' : `${found[0]!.name}, our ${found[0]!.specialty.toLowerCase()}, can see you. Shall I look for a time?`, 'doctor');
  }

  function offerTimes(c: Card) {
    const doctor = c.doctor!;
    if (hasTimes(doctor)) return reply(`Thank you, ${firstName(c.name)}. These are ${doctor.name}’s free times. Which one suits you?`, 'time');
    return reply(`${doctor.name} has no online times left. You can choose another doctor, or I can register you now and you pick a time after signing in. ${HOURS_TEXT}`, 'time');
  }

  function answer(field: Field, shown: string, patch: Partial<Card>) {
    const c = { ...card, ...patch };
    if (field === 'concern') c.doctor = null; // each concern has its own doctors
    if (field === 'concern' || field === 'doctor') Object.assign(c, { time: '', timeLater: false }); // times belong to one doctor
    setCard(c);
    setDraft('');
    setHint(null);
    push('you', shown);
    if (field === 'issue') {
      const u = urgency(c.issue);
      if (u) {
        setDanger(u);
        void reply(
          u === 'crisis'
            ? 'I’m really glad you told me. You don’t have to handle this alone, and you shouldn’t wait for an appointment. Please call Tele-MANAS on 14416 now: it’s free, open day and night, and they will listen. If you are in danger right now, call 112.'
            : 'That could be an emergency, so please don’t wait for an appointment. Call 112 now, or go to the nearest emergency department.',
          'urgent',
        );
        return;
      }
    }
    if (c.time && field === 'time') return void reply(`Are you sure you are available for that slot, ${formatWhen(c.time, tz)}? It can’t be changed after I send your login details.`, 'sure');
    void advance(c);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (typing || !text) return;
    if (step === 'name') {
      const name = readName(text);
      if (!name) return setHint('Please type your name as you’d like it on your record.');
      const email = readEmail(text);
      return answer('name', text, email && emailField.safeParse(email).success ? { name, email } : { name });
    }
    if (step === 'email') {
      const email = readEmail(text);
      if (!email || !emailField.safeParse(email).success) return setHint('That doesn’t look like an email address. It should look like name@example.com.');
      return answer('email', email, { email });
    }
    if (step === 'doctor') {
      const doctor = readDoctor(text, doctors ?? []) as OpenDoctor | null;
      if (!doctor) return setHint('I couldn’t match that to one doctor. Please choose from the list.');
      return answer('doctor', doctor.name, { doctor });
    }
    if (step === 'issue') {
      if (text.length < 3) return setHint('A few words will help the doctor prepare.');
      return answer('issue', text, { issue: text });
    }
  }

  function change(field: Field) {
    if (typing) return;
    if (field === 'doctor' || field === 'time') return void pickAgain();
    setDraft(field === 'concern' ? '' : card[field]);
    setHint(null);
    push('medimo', `Sure. What should I put for ${LABEL[field].toLowerCase()}?`);
    setStep(field);
  }

  /** Back to the doctors, freshly loaded: the free times may have moved on. */
  function pickAgain() {
    const c = { ...card, doctor: null, time: '', timeLater: false };
    setCard(c);
    return offerDoctors(c);
  }

  const work = card.time ? WORK : WORK.slice(1);

  async function register() {
    const { doctor, time } = card;
    if (!doctor || !card.concern || !consent.treatment || !consent.billing) return;
    setWorkDone(0);
    setStep('working');
    push(
      'medimo',
      `Thank you for choosing MediSlot, ${firstName(card.name)}. You’re in good hands: we have the best doctors, and they’ll do everything they can to help you heal. Please wait while I ${time ? 'book your time, ' : ''}register your details and send your login details to ${card.email}. Please don’t close this tab.`,
    );
    // The steps tick along while the server works; the last one only ticks when the server says so.
    const pace = (async () => {
      for (let i = 1; i < work.length; i++) {
        await wait(1_100);
        setWorkDone(i);
      }
    })();
    let result: Awaited<ReturnType<typeof medimoRegisterAction>> | null = null;
    try {
      if (token.current.at) await wait(Math.max(0, token.current.at + TOKEN_AGE_MS - clock()));
      result = await medimoRegisterAction({
        fullName: card.name,
        email: card.email,
        doctorId: doctor.id,
        slotStart: time || null,
        concern: card.concern,
        reason: card.issue,
        consent,
        challengeToken: token.current.value,
        honeypot,
      });
      token.current = { value: result.nextToken, at: clock() };
    } catch {
      result = null;
    }
    await pace;
    await wait(600);
    if (result?.ok) {
      setWorkDone(work.length);
      push(
        'medimo',
        result.kept
          ? 'This email address was already holding a time, and a booking can’t be changed once the login details are sent. So I kept that first time. The email says which one it is.'
          : time && result.heldUntil
          ? `Thank you! ${formatWhen(time, tz)} with ${doctor.name} is reserved for you. Please sign in, complete the payment and confirm the appointment before ${formatTime(result.heldUntil, tz)}. After that the time opens up for others.`
          : 'Thank you! You’re registered. Please sign in to pick your time, then complete the payment to confirm the appointment.',
      );
      push(
        'medimo',
        `I’ve sent an email to ${card.email}. If you’re new here, it has your patient ID and a temporary password. If you already have an account, it tells you how to get back in.`,
      );
      if (result.kept) setCard({ ...card, time: '', timeLater: false });
      setStep('done');
    } else if (result && !result.ok && result.pickAgain) {
      push('medimo', result.message);
      await pickAgain();
    } else {
      push('medimo', result && !result.ok ? result.message : 'I lost the connection before I could finish. Please check your internet and try again.');
      setStep('failed');
    }
  }

  const mood: Mood =
    step === 'working' ? 'writing' : typing ? 'thinking' : step === 'done' ? 'happy' : step === 'urgent' || step === 'failed' ? 'concerned' : messages.length <= 2 ? 'hello' : 'listening';
  const editable = step === 'confirm' || step === 'failed';
  const talked = messages.length > 2;
  const shown = (f: Field) => (f === 'doctor' ? card.doctor?.name : f === 'concern' ? card.concern && CONCERNS[card.concern] : f === 'time' ? (card.time ? formatWhenShort(card.time, tz) : card.timeLater ? 'Choose after signing in' : step === 'done' ? 'See your email' : '') : card[f]);

  return (
    <div className="desk">
      <section className="scene" aria-label="Medimo at the front desk">
        <h1 className="scene-title">Tell Medimo what’s wrong. He’ll do the paperwork.</h1>
        <MedimoFigure mood={mood} className="scene-medimo" />
        <div className="pcard">
          <p className="pcard-title">New patient</p>
          <dl>
            {ORDER.map((f) => {
              const value = shown(f);
              return (
                <div key={f} className={`pcard-row ${value ? 'is-filled' : ''}`}>
                  <dt>{LABEL[f]}</dt>
                  <dd>
                    <span className="pcard-value">{value}</span>
                    {editable && (
                      <button type="button" className="textbtn" onClick={() => change(f)}>
                        Change<span className="sr-only"> {LABEL[f].toLowerCase()}</span>
                      </button>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          {step === 'done' && <p className="pcard-stamp">{card.time ? 'Time reserved' : 'Sent by email'}</p>}
        </div>
      </section>

      <section className="talk" aria-label="Conversation with Medimo">
        <div className="talk-log" ref={log} role="log" aria-live="polite" tabIndex={0}>
          {messages.map((m) => (
            <p key={m.id} className={`msg msg--${m.from}`}>
              <span className="sr-only">{m.from === 'you' ? 'You: ' : 'Medimo: '}</span>
              {m.text}
            </p>
          ))}
          {typing && (
            <p className="msg msg--medimo msg--typing">
              <span className="sr-only">Medimo is typing</span>
              <i />
              <i />
              <i />
            </p>
          )}
          {step === 'working' && (
            <ol className="work">
              {work.map((w, i) => (
                <li key={w} className={i < workDone ? 'is-done' : i === workDone ? 'is-now' : ''}>
                  {w}
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="talk-input" aria-busy={typing || step === 'working'}>
          {step === 'concern' && (
            <div className="actions">
              {(Object.keys(CONCERNS) as Concern[]).map((c) => (
                <button key={c} type="button" className="btn btn-secondary" disabled={typing} onClick={() => answer('concern', CONCERNS[c], { concern: c })}>
                  {CONCERNS[c]}
                </button>
              ))}
            </div>
          )}

          {step === 'doctor' && !doctors?.length && (
            <button type="button" className="btn" disabled={typing} onClick={() => void offerDoctors(card)}>
              Try again
            </button>
          )}

          {(step === 'name' || step === 'email' || step === 'issue' || (step === 'doctor' && !!doctors?.length)) && (
            <>
              {step === 'doctor' && (
                <ul className="doctors">
                  {doctors!.map((d) => (
                    <li key={d.id}>
                      <button type="button" className="doctor" disabled={typing} onClick={() => answer('doctor', d.name, { doctor: d })}>
                        <strong>{d.name}</strong>
                        <span>{d.specialty}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={submit} className="composer" noValidate>
                <label htmlFor="medimo-answer">{step === 'doctor' ? 'Or type a name or specialty' : step === 'issue' ? 'What’s the problem?' : `Your ${LABEL[step].toLowerCase()}`}</label>
                <div className="composer-row">
                  {step === 'issue' ? (
                    <textarea
                      key={step}
                      id="medimo-answer"
                      rows={3}
                      maxLength={500}
                      value={draft}
                      autoFocus
                      aria-describedby={hint ? 'medimo-hint' : undefined}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) submit(e);
                      }}
                    />
                  ) : (
                    <input
                      key={step}
                      id="medimo-answer"
                      type={step === 'email' ? 'email' : 'text'}
                      autoComplete={step === 'name' ? 'name' : step === 'email' ? 'email' : 'off'}
                      maxLength={254}
                      value={draft}
                      autoFocus={talked && step !== 'doctor'}
                      aria-describedby={hint ? 'medimo-hint' : undefined}
                      onChange={(e) => setDraft(e.target.value)}
                    />
                  )}
                  <button type="submit" className="btn" disabled={typing || !draft.trim()}>
                    Send
                  </button>
                </div>
                {hint && (
                  <p id="medimo-hint" className="error" role="alert">
                    {hint}
                  </p>
                )}
              </form>
            </>
          )}

          {step === 'time' &&
            (card.doctor && hasTimes(card.doctor) ? (
              <SlotPicker key={card.doctor.id} slotsByDay={card.doctor.times} tz={tz} value="" disabled={typing} onPick={(time) => answer('time', formatWhen(time, tz), { time })} />
            ) : (
              <div className="actions">
                <button type="button" className="btn" disabled={typing} onClick={() => change('doctor')}>
                  Choose another doctor
                </button>
                <button type="button" className="btn btn-secondary" disabled={typing} onClick={() => answer('time', 'Register me, I’ll pick a time later', { timeLater: true })}>
                  Register me now
                </button>
              </div>
            ))}

          {step === 'sure' && (
            <div className="actions">
              <button
                type="button"
                className="btn"
                disabled={typing}
                onClick={() => {
                  push('you', 'Yes, I’m available.');
                  void review(card);
                }}
              >
                Yes, I’m available
              </button>
              <button type="button" className="btn btn-secondary" disabled={typing} onClick={() => change('time')}>
                Pick another time
              </button>
            </div>
          )}

          {step === 'urgent' && (
            <div className="actions">
              <a className="btn btn-danger" href={danger === 'crisis' ? 'tel:14416' : 'tel:112'}>
                {danger === 'crisis' ? 'Call 14416' : 'Call 112'}
              </a>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={typing}
                onClick={() => {
                  push('you', 'I’m safe. Please carry on.');
                  void advance(card);
                }}
              >
                I’m safe, carry on
              </button>
            </div>
          )}

          {step === 'confirm' && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void register();
              }}
            >
              <dl className="summary">
                {ORDER.map((f) => (
                  <div key={f}>
                    <dt>{LABEL[f]}</dt>
                    <dd>{shown(f)}</dd>
                    <button type="button" className="textbtn" onClick={() => change(f)}>
                      Change<span className="sr-only"> {LABEL[f].toLowerCase()}</span>
                    </button>
                  </div>
                ))}
              </dl>
              <fieldset className="consents">
                <legend>Your consent</legend>
                <label>
                  <input type="checkbox" required checked={consent.treatment} onChange={(e) => setConsent({ ...consent, treatment: e.target.checked })} />
                  MediSlot may use my health information to treat me.
                </label>
                <label>
                  <input type="checkbox" required checked={consent.billing} onChange={(e) => setConsent({ ...consent, billing: e.target.checked })} />
                  MediSlot may use my details for billing and payments.
                </label>
                <label>
                  <input type="checkbox" checked={consent.notifications} onChange={(e) => setConsent({ ...consent, notifications: e.target.checked })} />
                  Send me appointment reminders (optional).
                </label>
              </fieldset>
              <div className="hp" aria-hidden="true">
                <label htmlFor="website">Leave this empty</label>
                <input id="website" type="text" tabIndex={-1} autoComplete="off" value={honeypot} onChange={(e) => setHoneypot(e.target.value)} />
              </div>
              <button type="submit" className="btn btn-wide" disabled={!consent.treatment || !consent.billing}>
                {card.time ? 'Book and register me' : 'Register me'}
              </button>
            </form>
          )}

          {step === 'working' && <p className="stay">Registering you. Please keep this tab open.</p>}

          {step === 'done' && (
            <>
              {devOutbox && (
                <p className="notice">Development mode: this email was saved to the dev outbox on this computer, not delivered. Set up SMTP to send real email.</p>
              )}
              <div className="actions">
                <Link href="/login" className="btn">
                  Sign in
                </Link>
                <button type="button" className="btn btn-secondary" onClick={() => void register()}>
                  Send the email again
                </button>
              </div>
            </>
          )}

          {step === 'failed' && (
            <div className="actions">
              <button type="button" className="btn" onClick={() => void register()}>
                Try again
              </button>
            </div>
          )}
        </div>
        <p className="talk-foot">Medimo books visits and can’t give medical advice. In an emergency, call 112.</p>
      </section>
    </div>
  );
}
