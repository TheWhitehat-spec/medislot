# Medimo: booking for MediSlot

The patient half of MediSlot, a clinic web app. Medimo is a rule-based booking assistant: he registers a patient, helps them pick a doctor and a free time, and takes the booking fee with Razorpay in test mode. He follows a guided script and does not use an AI model.

The clinic's half, for reception, nurse, doctors, lab, pharmacy and the administrator, is a separate Django app in its own repository. Both open at one address, and a paid booking reaches reception by itself.

![Medimo greets a new patient](docs/meet-medimo.jpg)

| Choosing a time | Booking confirmed |
|---|---|
| ![Free times for the week](docs/choose-a-time.jpg) | ![Payment page with the confirmed booking](docs/visit-confirmed.jpg) |

**Built with:** Next.js 16, React 19, TypeScript, Tailwind CSS, Prisma, PostgreSQL 17, Razorpay (test mode).

This is a portfolio project. It runs on one computer with test payments and made-up patients, and is not meant for real patient data. It was built with Claude as a coding assistant.

## What is where

| Part | Main files |
|---|---|
| **Medimo, the booking assistant** | `src/app/page.tsx`, `src/components/medimo/`, `src/lib/medimo.ts`, `src/app/actions/medimo.ts`, `src/server/medimo/` |
| **Sign-in form** | `src/app/login/`, `src/app/api/auth/login/`, and `src/app/welcome/` for the first sign-in |
| **Manual create-account form** | `src/app/register/`, `src/app/verify-email/`, `src/app/actions/auth.ts` |
| **Razorpay payment** | `src/server/payments/`, `src/components/RazorpayCheckout.tsx`, `src/app/patient/checkout/`, `src/app/patient/pay/` |
| Booking a time to pay for | `src/app/patient/`, `src/server/booking/`, `src/components/SlotPicker.tsx` |
| Shared parts they all need | `src/server/` (sessions, passwords, email, database, rate limits), `prisma/`, `src/app/*.css` |

## The staff side

Reception, nurse, doctors, lab, pharmacy and the administrator are a separate Django app. With `STAFF_ORIGIN`, `STAFF_SHARED_SECRET` and `STAFF_DIR` set in `.env` (the secret must match `MEDIMO_SECRET` on the staff side), `npm run dev` starts both, and everything opens at http://localhost:3000.

- `staff-proxy.mjs` starts the staff side and shows its pages (`/staff`, `/reception`, `/manage`, `/visits`, `/bills` and so on) at this address.
- `src/server/staff/sync.ts` hands each paid booking to reception and brings back where the visit is. If the staff side was off, it tries again every 30 seconds.
- `src/server/staff/client.ts` signs every message, asks which times are taken there, and lets a signed-in patient open their record and bills.
- A doctor must have the same name and specialty on both sides.

## Run it

Needs Node.js 22 or newer, and port 3000 free.

1. `npm install`
2. `npm run db:start` creates a separate local database and a `.env` file with random secrets.
3. In `.env`, add the path to your Razorpay **test** keys, for example `RAZORPAY_KEYS_FILE=D:/secrets/razorpay-keys.env`. That file holds `RAZORPAY_KEY_ID=rzp_test_...` and `RAZORPAY_KEY_SECRET=...`. The site does not start without it.
4. `npm run seed` adds three demo doctors, the ₹500 fee and two demo patients (`prisma/demo-accounts.ts`).
5. `npm run dev`, then open http://localhost:3000

**Email:** `npm run dev` also reads `../Medislot/.env`, if it is there, for `SMTP_URL` and `MAIL_FROM`; this folder's `.env` wins for everything else. With `MAIL_TRANSPORT=outbox`, messages are saved in `var/outbox` until you set `MAIL_TRANSPORT=smtp`, `SMTP_URL` and `MAIL_FROM` in `.env`. Check those settings with `npm run mail:test -- you@example.com`.

**Test payment:** card 4100 2800 0000 1007, any future date, any CVV, then **Success** on the test bank's page. Live Razorpay keys are refused.

**Short demo passwords:** `DEMO_SIMPLE_PASSWORDS=true` in `.env` allows 5 characters at first sign-in.

Notes such as "DESIGN §20.3" in the code refer to a design document from an earlier version, which is not included here.
