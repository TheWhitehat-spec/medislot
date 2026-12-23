import Link from 'next/link';
import { HONEYPOT_FIELD, TOKEN_FIELD } from '@/lib/constants';

/** The frame of every page that needs no sign-in. */
export function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-md px-4 py-10">
      <Link href="/" className="brand mb-6 inline-block text-xl font-bold">
        MediSlot
      </Link>
      <h1 className="mb-5 text-3xl font-bold">{title}</h1>
      {children}
    </main>
  );
}

/** A label and its input. Anything an <input> accepts can be passed. */
export function Field({ label, name, ...input }: { label: string; name: string } & React.ComponentProps<'input'>) {
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <input id={name} name={name} required {...input} />
    </div>
  );
}

/** What the clinic needs to know about every patient. Checked by PatientSchema. */
export function PatientFields({ fullName }: { fullName?: string }) {
  return (
    <>
      <Field label="Full name" name="fullName" autoComplete="name" maxLength={120} defaultValue={fullName} />
      <Field label="Date of birth" name="dob" type="date" autoComplete="bday" />
      <div className="field">
        <label htmlFor="sex">Gender</label>
        <select id="sex" name="sex" required defaultValue="">
          <option value="" disabled>
            Choose…
          </option>
          <option value="FEMALE">Female</option>
          <option value="MALE">Male</option>
          <option value="OTHER">Other</option>
          <option value="UNDISCLOSED">Prefer not to say</option>
        </select>
      </div>
      <Field label="Mobile number" name="phone" type="tel" autoComplete="tel" maxLength={20} />
    </>
  );
}

/** The two hidden fields of the bot check: a box people never see, and the signed token. */
export function BotCheck({ token }: { token: string }) {
  return (
    <>
      <div className="hp" aria-hidden="true">
        <label htmlFor={HONEYPOT_FIELD}>Leave this empty</label>
        <input id={HONEYPOT_FIELD} name={HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" />
      </div>
      <input type="hidden" name={TOKEN_FIELD} value={token} />
    </>
  );
}
