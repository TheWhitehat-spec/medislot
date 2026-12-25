# MediSlot: the clinic staff side

The staff half of MediSlot, a clinic web app. It carries a patient from the reception desk to the nurse, doctor, lab and pharmacy, and gives the administrator an overview of the day. Built with Python and Django.

The patient half is **Medimo** (Next.js and TypeScript, in [the folder above](../README.md)): patients register, book a time and pay there, and the paid booking arrives at reception by itself.

![Reception: doctors' lights, walk-ins and online bookings side by side](docs/reception.jpg)

| Nurse: vital checks and allergies | Doctor: allergy warning on a prescription | Administrator: the day in numbers |
|---|---|---|
| ![Vital checks form](docs/vital-checks.jpg) | ![Allergy warning](docs/allergy-warning.jpg) | ![Overview page](docs/overview.jpg) |

**Built with:** Python 3, Django 5.2, SQLite, HTML, CSS and JavaScript, Razorpay (test mode).

**What it does**

- Six staff roles, each with its own pages: reception, nurse, doctor, lab, pharmacy and administrator.
- One queue for walk-ins and online bookings, ordered by fixed rules.
- A notice board for the gate (`/board/`) that says whether walk-ins are open now.
- Referrals from one doctor here to another.
- Billing for consultations, lab tests and medicines, with receipts as images.
- A warning when a prescribed medicine matches the patient's allergies.
- Doctors open a record with the patient's ID while the visit is open; afterwards they need the administrator's approval.

This is a portfolio project. It runs on one computer with test payments and made-up patients, and is not meant for real patient data. It was built with Claude as a coding assistant.

## With Medimo

With `MEDIMO_URL` and `MEDIMO_SECRET` set in `.env`, paid bookings arrive at reception by themselves. Patients register, sign in and
book in Medimo only; here they open their visits, bills and receipts, and pay for lab tests. Run `npm run dev` in the folder above: it starts this app too, and everything opens at http://localhost:3000.
The join is in `clinic/medimo.py`. Leave both settings blank to run the staff
side without it, for walk-in patients only.

## How a visit moves

1. Reception clicks Send to nurse for each paid patient, walk-in or online. Payment alone moves nobody.
   Walk-ins hold their place from when they paid. Move back undoes it until the nurse saves a reading.
   Each doctor's Hold / Send patients buttons set a red or green light at reception and for the nurse. It starts green each day and
   returns to green when the doctor's last patient leaves. It is a signal only: it blocks nothing.
2. The staff nurse asks about allergies and saves the vital checks, which brings up the Forward to doctor button.
3. The doctor writes notes, then either
   - sends tests to the clinic lab: the appointment cannot be closed until the reports return,
   - prints a test list for an outside lab: the nurse prints it after checking the patient card, or
   - closes the appointment.
4. The lab technician takes payment, enters results and sends the file back to the doctor.
5. Closing an appointment with medicines sends the prescription to the pharmacy, which bills it and hands it over.

The rules for these moves are in `clinic/flow.py`. Lab prices are set under Lab prices in the administrator's menu.

## Allergies

The nurse chooses Yes, No known allergies or Could not ask before the vital checks can be saved. The answer belongs to the patient, so it
stays for later visits, but the nurse has to ask again on another day. Could not ask keeps what is already known. The doctor sees it
under the patient's name, and it is in the downloaded record. Only the nurse's page and All records change it.

If a prescribed medicine matches the list, the doctor has to tick a box before the visit can close (`clinic/allergies.py`). It compares
names, families and some Indian brand names: a penicillin allergy also warns about amoxicillin and Augmentin. The families and brands are
in `clinic/drug_families.py`, each with the page it came from. It is a starter list that no pharmacist has checked, so no warning does
not mean safe.

## Doctors and records

The patient gives the doctor their ID, and it opens the record while that patient has an open visit: from Send to nurse until the doctor
closes it. After that, any doctor gives an emergency reason, the administrator answers it on the Overview page, and approval opens the
record for that doctor for one hour. Correcting a closed visit on the same day needs the same approval. The rule is in
`clinic/record_access.py`, and every request and answer stays under All records.

Medimo books for patients. For doctors he does one thing: type the patient ID, and he shows the full record (visits, lab tests and
prescriptions, newest first).

## Run

From this folder:

    python -m venv .venv
    .venv\Scripts\pip install -r requirements.txt
    copy .env.example .env
    .venv\Scripts\python manage.py migrate
    .venv\Scripts\python manage.py seed
    .venv\Scripts\python manage.py runserver

After copying `.env`, fill in `SECRET_KEY` with a long random value and choose a password for each staff account; `seed` skips an account that has none.
This prints a key:

    .venv\Scripts\python -c "import secrets; print(secrets.token_urlsafe(50))"

Open http://localhost:8000. Staff log in at `/staff/login/` with their employee ID (such as `DOC001`, shown at `/manage/staff/`) and the password in `.env`. The administrator creates, disables and removes staff at `/manage/staff/`.

## Razorpay

Set the keys in `.env`, or point `RAZORPAY_ENV_FILE` at a file elsewhere. With no keys and `DEBUG=1`, payments are simulated.
For the webhook, add `https://<your domain>/webhooks/razorpay/` with event `payment.captured` in the Razorpay
dashboard and set `RAZORPAY_WEBHOOK_SECRET`. Turn on automatic capture there too.

## Tests

    .venv\Scripts\python manage.py test
