import base64
import json
import time as time_module
from datetime import date, datetime, time, timedelta
from io import BytesIO
from unittest import mock

from django.core.cache import cache
from django.test import Client, SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from docx import Document

from . import assistant, booking, flow, medimo, payments, record_access
from .allergies import reason
from .drug_families import BRANDS, FAMILIES
from .models import Appointment, Doctor, LabTest, LabTestType, MedicalRecord, Patient, Payment, PharmacyOrder, RecordRequest, User, Vitals, normalise_phone
from .records import build_record
from .waiting_room import order_queue

S = Appointment.Status
MONDAY_8AM = timezone.make_aware(datetime(2026, 12, 21, 8, 0))
MONDAY = date(2026, 12, 21)
PASSWORD = 'correct-horse-9'


class CalendarTests(SimpleTestCase):
    def test_slots_skip_lunch_and_end_at_five(self):
        slots = booking.slot_times()
        self.assertEqual((slots[0], slots[-1], len(slots)), (time(9), time(16, 30), 14))
        self.assertNotIn(time(13), slots)
        self.assertNotIn(time(13, 30), slots)
        self.assertIn(time(14), slots)

    def test_five_days_never_into_next_week(self):
        expected = {0: 5, 1: 5, 2: 4, 3: 3, 4: 2, 5: 1, 6: 0}
        for weekday, count in expected.items():
            self.assertEqual(len(booking.bookable_dates(MONDAY + timedelta(days=weekday))), count, weekday)

    def test_year_boundary_week(self):
        self.assertEqual(booking.bookable_dates(date(2026, 12, 30))[-1], date(2027, 1, 2))

    def test_phone_formats(self):
        for raw in ('9876543210', '+91 98765 43210', '09876543210', '919876543210', '9198765432'):
            self.assertRegex(normalise_phone(raw), r'^[6-9]\d{9}$')


@override_settings(DEBUG=True, MEDIMO_URL='', MEDIMO_SECRET='', RAZORPAY_KEY_ID='', RAZORPAY_KEY_SECRET='', RAZORPAY_WEBHOOK_SECRET='hook',
                   PASSWORD_HASHERS=['django.contrib.auth.hashers.MD5PasswordHasher'])
class ClinicTestCase(TestCase):
    def setUp(self):
        cache.clear()
        self.clock = mock.patch('django.utils.timezone.now', return_value=MONDAY_8AM)
        self.now = self.clock.start()
        self.addCleanup(self.clock.stop)
        self.doctor = Doctor.objects.create(name='Dr. A', specialty='Cardiologist')
        self.asha, self.ravi = self.patient('9876543210'), self.patient('9876543211')
        self.desk = User.objects.create_user('9000000009', PASSWORD, role=User.Role.RECEPTION)

    def patient(self, phone):
        user = User.objects.create_user(phone, PASSWORD)
        return Patient.objects.create(user=user, name=f'P{phone[-1]}', dob=date(1990, 12, 22), phone=phone)

    def hold(self, patient=None, start=time(9)):
        return booking.hold_slot(patient or self.asha, self.doctor, MONDAY, start, 'Chest pain')

    def post(self, url_name, /, *args, **data):
        return self.client.post(reverse(url_name, args=args), data)


class BookingTests(ClinicTestCase):
    def test_age_before_birthday(self):
        self.assertEqual(self.asha.age, 35)

    def test_two_patients_cannot_hold_one_slot(self):
        self.hold()
        with self.assertRaises(booking.BookingError):
            self.hold(self.ravi)

    def test_failed_hold_keeps_previous_hold(self):
        self.hold(self.ravi, time(9))
        mine = self.hold(self.asha, time(10))
        with self.assertRaises(booking.BookingError):
            self.hold(self.asha, time(9))
        mine.refresh_from_db()
        self.assertEqual(mine.status, S.PENDING)

    def test_expired_hold_frees_slot(self):
        self.hold()
        self.now.return_value += timedelta(minutes=11)
        self.assertEqual(dict(booking.availability(self.doctor, MONDAY))[time(9)], 'free')
        self.hold(self.ravi)

    def test_rejects_lunch_past_and_next_week(self):
        for day, start in ((MONDAY, time(13)), (MONDAY + timedelta(days=7), time(9)), (MONDAY + timedelta(days=5), time(9))):
            with self.assertRaises(booking.BookingError):
                booking.hold_slot(self.asha, self.doctor, day, start, 'x')
        self.now.return_value += timedelta(hours=1)
        with self.assertRaises(booking.BookingError):
            self.hold()

    def test_late_payment_keeps_free_slot_or_asks_for_new_one(self):
        first = self.hold()
        payment = payments.start_payment(first, 'online')
        self.now.return_value += timedelta(minutes=11)
        booking.release_expired_holds()
        self.assertEqual(booking.mark_paid(payment, 'pay_1').status, S.CONFIRMED)

        second = self.hold(self.asha, time(10))
        payment = payments.start_payment(second, 'online')
        self.now.return_value += timedelta(minutes=11)
        self.hold(self.ravi, time(10))
        moved = booking.mark_paid(payment, 'pay_2')
        self.assertEqual(moved.status, S.NEEDS_SLOT)
        booking.reschedule(moved, MONDAY, time(11))
        moved.refresh_from_db()
        self.assertEqual((moved.status, moved.start_time), (S.CONFIRMED, time(11)))


class PatientFlowTests(ClinicTestCase):
    def register(self, **extra):
        return self.post('register', name='Meera', dob='2000-01-01', phone='+91 98765 00000',
                         password=PASSWORD, password2=extra.pop('password2', PASSWORD), **extra)

    def test_register_generates_id_and_logs_in(self):
        self.assertRedirects(self.register(), reverse('welcome'))
        self.assertRegex(Patient.objects.get(phone='9876500000').uid, r'^[1-9]\d{4}$')

    def test_register_rejects_mismatched_passwords(self):
        self.assertContains(self.register(password2='different-9'), 'do not match')

    def test_walk_in_can_claim_record_only_with_id(self):
        old = Patient.objects.create(name='Meera', dob=date(2000, 1, 1), phone='9876500000')
        self.assertContains(self.register(), 'visited us before')
        self.assertContains(self.register(uid='00000'), 'does not match')
        self.register(uid=old.uid)
        old.refresh_from_db()
        self.assertIsNotNone(old.user)
        self.assertEqual(Patient.objects.filter(phone='9876500000').count(), 1)

    def test_login_with_phone_and_lockout(self):
        self.assertRedirects(self.post('login', username='+919876543210', password=PASSWORD), reverse('start'), target_status_code=302)
        self.client.logout()
        for _ in range(5):
            self.post('login', username='9876543210', password='wrong')
        self.assertContains(self.post('login', username='9876543210', password=PASSWORD), 'Too many attempts')

    def test_book_pay_confirm(self):
        self.client.force_login(self.asha.user)
        page = self.client.get(reverse('book'))
        self.assertContains(page, 'non-refundable')
        self.post('book', doctor=self.doctor.pk, date='2026-12-21', start='09:00', reason='Chest pain')
        appointment = Appointment.objects.get()
        self.client.get(reverse('start_payment', args=[appointment.pk]))
        payment = Payment.objects.get()
        self.assertContains(self.client.get(reverse('pay', args=[payment.pk])), 'data-seconds="600"')
        self.post('simulate_payment', payment.pk, outcome='fail')
        appointment.refresh_from_db()
        self.assertEqual(appointment.status, S.PENDING)
        self.post('simulate_payment', payment.pk, outcome='success')
        appointment.refresh_from_db()
        self.assertEqual(appointment.status, S.CONFIRMED)
        self.assertContains(self.client.get(reverse('my_visits')), 'Confirmed')

    def test_patients_cannot_reach_others_or_reception(self):
        payment = payments.start_payment(self.hold(), 'online')
        self.client.force_login(self.ravi.user)
        self.assertEqual(self.client.get(reverse('pay', args=[payment.pk])).status_code, 404)
        self.assertEqual(self.post('simulate_payment', payment.pk).status_code, 404)
        for name in ('patient', 'patient_record', 'patient_card'):
            self.assertEqual(self.client.get(reverse(name, args=[self.asha.uid])).status_code, 403)


class ReceiptTests(ClinicTestCase):
    def test_owner_and_reception_only_and_only_when_paid(self):
        payment = payments.start_payment(self.hold(), 'online')
        url = reverse('receipt', args=[payment.pk])
        self.client.force_login(self.asha.user)
        self.assertEqual(self.client.get(url).status_code, 404)
        booking.mark_paid(payment, 'pay_77')
        self.assertContains(self.client.get(reverse('bills')), url)
        self.assertNotContains(self.client.get(reverse('my_visits')), url)
        page = self.client.get(url)
        for expected in (self.asha.uid, 'pay_77', '₹500', '21 Dec 2026, 09:00 AM', 'Dr. A', 'receipt-'):
            self.assertContains(page, expected)
        self.client.force_login(self.ravi.user)
        self.assertEqual(self.client.get(url).status_code, 404)
        self.client.force_login(self.desk)
        self.assertEqual(self.client.get(url).status_code, 200)
        self.client.logout()
        self.assertEqual(self.client.get(url).status_code, 302)


class StaffTestCase(ClinicTestCase):
    def setUp(self):
        super().setUp()
        self.doc_user = User.objects.create_user('9000000011', PASSWORD, role=User.Role.DOCTOR)
        self.doctor.user = self.doc_user
        self.doctor.save()
        self.other = Doctor.objects.create(name='Dr. B', specialty='Pulmonologist')
        self.nurse = User.objects.create_user('9000000012', PASSWORD, role=User.Role.NURSE)
        self.admin = User.objects.create_superuser('9000000013', PASSWORD)
        self.tech = User.objects.create_user('9000000015', PASSWORD, role=User.Role.LAB)
        self.chemist = User.objects.create_user('9000000016', PASSWORD, role=User.Role.PHARMACY)

    def as_user(self, user, url_name, *args, **data):
        """POST as this person and follow to the next page."""
        self.client.force_login(user)
        return self.client.post(reverse(url_name, args=args), data, follow=True)


class StaffLoginTests(StaffTestCase):
    def test_each_role_lands_on_its_own_screen(self):
        for user, target in ((self.doc_user, 'doctor_room'), (self.nurse, 'nurse_room'), (self.tech, 'lab_queue'),
                             (self.chemist, 'pharmacy_queue'), (self.desk, 'reception'), (self.admin, 'overview')):
            page = self.client.post(reverse('staff_login'), {'username': user.employee_id, 'password': PASSWORD}, follow=True)
            self.assertEqual((page.status_code, page.redirect_chain[-1][0]), (200, reverse(target)))
            self.client.logout()

    def test_patients_and_staff_use_their_own_login(self):
        self.assertContains(self.post('login', username=self.nurse.phone, password=PASSWORD), 'This is a staff account')
        self.assertContains(self.post('staff_login', username=self.nurse.phone, password=PASSWORD), 'not a mobile number')
        for name, password in (('NUR001', 'wrong'), ('NUR999', PASSWORD)):  # same answer: IDs cannot be probed
            self.assertContains(self.post('staff_login', username=name, password=password), 'employee ID and password do not match')
        self.assertContains(self.post('login', username=self.nurse.phone, password='wrong'), 'do not match')
        self.assertNotIn('_auth_user_id', self.client.session)

    def test_employee_ids(self):
        self.assertEqual([u.employee_id for u in (self.doc_user, self.nurse, self.desk, self.tech, self.chemist, self.admin)],
                         ['DOC001', 'NUR001', 'REC001', 'LAB001', 'PHA001', 'ADM001'])
        self.assertIsNone(self.asha.user.employee_id)
        self.assertRedirects(self.post('staff_login', username=' nur 001', password=PASSWORD), reverse('start'), target_status_code=302)

    def test_five_wrong_passwords_lock_the_employee_id(self):
        for _ in range(5):
            self.post('staff_login', username='NUR001', password='wrong')
        self.assertContains(self.post('staff_login', username='nur001', password=PASSWORD), 'Too many attempts')

    def test_disabled_staff_cannot_log_in(self):
        User.objects.filter(pk=self.nurse.pk).update(is_active=False)
        self.post('staff_login', username='NUR001', password=PASSWORD)
        self.assertNotIn('_auth_user_id', self.client.session)

    def test_admin_login_uses_staff_page_without_looping(self):
        page = self.client.get('/admin/', follow=True)
        self.assertContains(page, 'Staff login')
        self.client.force_login(self.nurse)
        page = self.client.get('/admin/', follow=True)
        self.assertEqual(page.redirect_chain[-1][0], reverse('nurse_room'))

    def test_roles_stay_in_their_area(self):
        areas = {'reception': self.desk, 'nurse_room': self.nurse, 'outside_tests': self.nurse, 'doctor_room': self.doc_user,
                 'lab_queue': self.tech, 'pharmacy_queue': self.chemist, 'overview': self.admin, 'staff_list': self.admin,
                 'bills': self.asha.user}
        for person in set(areas.values()):
            self.client.force_login(person)
            for url, owner in areas.items():
                self.assertEqual(self.client.get(reverse(url)).status_code, 200 if owner == person else 403, (person.role, url))


class SendToNurseTests(StaffTestCase):
    def test_reception_sends_paid_walk_in_and_arrival_time_is_kept(self):
        self.client.force_login(self.desk)
        visit = booking.create_walk_in(self.ravi, self.doctor, 'Cough')
        self.post('visit_action', visit.pk, 'send-to-nurse')  # not paid
        visit.refresh_from_db()
        self.assertEqual(visit.status, S.PENDING)
        self.post('visit_action', visit.pk, 'cash')
        visit.refresh_from_db()
        paid_at = visit.checked_in_at
        self.assertEqual((visit.status, visit.token), (S.CONFIRMED, 'W1'))
        self.client.force_login(self.nurse)
        self.assertNotContains(self.client.get(reverse('nurse_room')), self.ravi.uid)
        self.client.force_login(self.doc_user)
        self.hold()
        booking.mark_paid(payments.start_payment(Appointment.objects.get(kind='online'), 'online'), 'pay_1')
        page = self.client.get(reverse('doctor_room'))  # one patient with a booked time, one without
        self.assertContains(page, 'Walk-ins at reception')
        self.assertContains(page, 'Booked, not arrived')
        self.client.force_login(self.desk)
        with mock.patch('django.utils.timezone.now', return_value=timezone.now() + timedelta(minutes=20)):
            for _ in range(2):  # a double click changes nothing
                self.post('visit_action', visit.pk, 'send-to-nurse')
        visit.refresh_from_db()
        self.assertEqual((visit.status, visit.token, visit.checked_in_at), (S.WAITING, 'W1', paid_at))
        self.client.force_login(self.nurse)
        self.assertContains(self.client.get(reverse('nurse_room')), self.ravi.uid)

    def test_move_back_until_nurse_starts(self):
        self.client.force_login(self.desk)
        walk_in, booked = booking.create_walk_in(self.ravi, self.doctor, 'Cough'), self.hold()
        self.post('visit_action', walk_in.pk, 'cash')
        booking.mark_paid(payments.start_payment(booked, 'online'), 'pay_1')
        for visit, kept in ((walk_in, 'W1'), (booked, '')):
            self.post('visit_action', visit.pk, 'send-to-nurse')
            self.assertContains(self.client.get(reverse('reception')), '>Move back<', count=1)
            self.post('visit_action', visit.pk, 'back-to-reception')
            visit.refresh_from_db()
            self.assertEqual((visit.status, visit.token, visit.checked_in_at is None), (S.CONFIRMED, kept, not kept))
            self.assertEqual(visit.payments.get().status, 'paid')
            self.post('visit_action', visit.pk, 'send-to-nurse')
            visit.refresh_from_db()
            self.assertEqual((visit.status, visit.token), (S.WAITING, kept or 'B1'))
            Vitals.objects.create(appointment=visit, pulse=72)
            self.assertNotContains(self.client.get(reverse('reception')), '>Move back<')
            self.post('visit_action', visit.pk, 'back-to-reception')
            visit.refresh_from_db()
            self.assertEqual(visit.status, S.WAITING)


class HomePageTests(StaffTestCase):
    def test_visitors_see_the_real_next_free_slot(self):
        page = self.client.get(reverse('home'))
        self.assertEqual({d.pk: d.next_free for d in page.context['doctors']}[self.doctor.pk], (MONDAY, time(9)))
        self.hold()
        page = self.client.get(reverse('home'))
        self.assertEqual({d.pk: d.next_free for d in page.context['doctors']}[self.doctor.pk], (MONDAY, time(9, 30)))
        self.assertContains(page, '9:30 AM')
        self.assertNotContains(page, self.asha.name)
        self.assertRedirects(self.client.get(reverse('book')), reverse('login') + '?next=/book/')

    def test_closed_on_sunday(self):
        with mock.patch('clinic.booking.bookable_dates', return_value=[]):
            self.assertContains(self.client.get(reverse('home')), 'booking opens again on Monday')

    def test_logged_in_people_go_to_their_own_screen(self):
        for person, screen in ((self.asha.user, 'my_visits'), (self.desk, 'reception'), (self.nurse, 'nurse_room')):
            self.client.force_login(person)
            self.assertRedirects(self.client.get(reverse('home')), reverse(screen))


class DoctorLightTests(StaffTestCase):
    def light(self):
        self.client.force_login(self.desk)
        page = self.client.get(reverse('reception'))
        return {d.name: d.sending for d in page.context['doctors']}[self.doctor.name], page

    def test_doctor_sets_the_light_reception_sees(self):
        other = Doctor.objects.create(name='Dr. Other', specialty='Skin')
        self.assertTrue(self.light()[0])  # the day starts green
        for choice, on, text in (('hold', False, 'Hold patients'), ('send', True, 'Send patients in')):
            self.client.force_login(self.doc_user)
            self.assertRedirects(self.post('doctor_light', light=choice), reverse('doctor_room'))
            sending, page = self.light()
            self.assertEqual(sending, on)
            self.assertContains(page, text)
            other.refresh_from_db()
            self.assertTrue(other.sending)
        self.client.force_login(self.doc_user)
        self.assertEqual(self.post('doctor_light', light='blue').status_code, 404)
        self.client.force_login(self.desk)
        self.assertEqual(self.post('doctor_light', light='send').status_code, 403)

    def test_yesterdays_hold_does_not_carry_over(self):
        Doctor.objects.filter(pk=self.doctor.pk).update(held_on=MONDAY - timedelta(days=1))
        self.assertTrue(self.light()[0])

    def test_green_again_when_the_last_patient_leaves(self):
        visits = [booking.create_walk_in(p, self.doctor, 'Cough') for p in (self.asha, self.ravi)]
        for visit in visits:
            Appointment.objects.filter(pk=visit.pk).update(status=S.WAITING)
            Vitals.objects.create(appointment=visit, pulse=72)
            flow.forward_to_doctor(visit)
        self.assertTrue(self.light()[0])  # the doctor decides when to hold
        self.client.force_login(self.doc_user)
        self.post('doctor_light', light='hold')
        flow.close(visits[0])
        self.assertFalse(self.light()[0])  # one patient is still inside
        visits[1].lab_tests.create(name='ECG', price=300)
        flow.send_to_lab(visits[1])
        self.assertTrue(self.light()[0])

    def test_no_patients_under_the_doctors(self):
        visit = booking.create_walk_in(self.ravi, self.doctor, 'Cough')
        self.client.force_login(self.desk)
        self.post('visit_action', visit.pk, 'cash')
        self.post('visit_action', visit.pk, 'send-to-nurse')
        page = self.client.get(reverse('reception'))
        self.assertNotContains(page, 'arrived')
        self.assertContains(page, f'</b> {self.ravi.name}<', count=1)  # only under Booked appointments


class ConsultationBase(StaffTestCase):
    def setUp(self):
        super().setUp()
        self.visit = booking.create_walk_in(self.asha, self.doctor, 'Palpitations')
        self.client.force_login(self.desk)
        self.post('visit_action', self.visit.pk, 'cash')
        self.post('visit_action', self.visit.pk, 'send-to-nurse')
        self.visit.refresh_from_db()
        self.forward()
        self.client.force_login(self.doc_user)
        self.url = reverse('consultation', args=[self.visit.pk])

    def forward(self):
        Vitals.objects.create(appointment=self.visit, pulse=72)
        flow.forward_to_doctor(self.visit)

    def order(self, *tests, action='lab'):
        """The doctor orders tests and sends the patient on."""
        for name, price in tests:
            self.visit.lab_tests.create(name=name, price=price)
        self.client.force_login(self.doc_user)
        response = self.save(diagnosis='', action=action)
        self.visit.refresh_from_db()
        return response

    def save(self, *medicines, diagnosis='Arrhythmia', **extra):
        data = {'diagnosis': diagnosis, 'treatment': 'Less coffee', 'rx-TOTAL_FORMS': len(medicines),
                'rx-INITIAL_FORMS': 0, 'lab-TOTAL_FORMS': 0, 'lab-INITIAL_FORMS': 0, **extra}
        for i, row in enumerate(medicines):
            data.update({f'rx-{i}-{k}': v for k, v in zip(('medicine', 'dosage', 'frequency', 'duration'), row)})
        return self.client.post(self.url, data)

    def approve(self, doctor=None, patient=None):
        """The administrator opens a closed record for this doctor."""
        record_access.ask_administrator(doctor or self.doc_user, patient or self.asha, 'Emergency')
        record_access.decide(RecordRequest.objects.last().pk, self.admin, True)

    def record_text(self):
        doc = Document(BytesIO(build_record(self.asha)))
        return ' '.join([p.text for p in doc.paragraphs] + [c.text for t in doc.tables for r in t.rows for c in r.cells])


METOPROLOL = ('Metoprolol', '25 mg', 'Daily', '30 days')


class AllergyMatchTests(SimpleTestCase):
    def test_what_is_warned_about(self):
        for allergies, medicine, expected in (
                ('Penicillin (rash)', 'Penicillin V', 'on the allergy list'), ('penicilin', 'Penicillin V', 'on the allergy list'),
                ('Peanuts, ASPIRIN', 'aspirin 75', 'on the allergy list'), ('Ranitidine', 'Ranitidine 150', 'on the allergy list'),
                ('Penicillins', 'Benzylpenicillin inj', 'is a penicillin'), ('Penicillin (rash)', 'Amoxycillin 500', 'Amoxicillin is a penicillin'),
                ('Penicillin (rash)', 'Augmentin 625 Duo', 'Augmentin contains amoxicillin, a penicillin'),
                ('Penicillin', 'Taxim-O 200', 'Some people allergic to penicillins'), ('Cefixime', 'Mox 500', 'Some people allergic to cephalosporins'),
                ('Penicillin', 'Cephalexin', 'a cephalosporin'), ('Augmentin', 'Mox 500', 'Mox contains amoxicillin'),
                ('Antibiotics (sulfa)', 'Septran DS', 'a sulfa antibiotic'), ('Sulpha drugs', 'Co-trimoxazole', 'a sulfa antibiotic'),
                ('sulfa', 'Sulfasalazine', 'contains sulfapyridine'), ('Aspirin (swelling)', 'Combiflam', 'contains ibuprofen, an NSAID'),
                ('ASA', 'Disprin', 'contains aspirin'), ('NSAIDs', 'Meftal-Spas', 'mefenamic acid'), ('Paracetamol', 'Combiflam', 'contains paracetamol'),
                ('Crocin', 'Dolo 650', 'contains paracetamol'), ('Ciprofloxacin', 'Levofloxacin', 'a quinolone')):
            self.assertIn(expected, reason(allergies, medicine), (allergies, medicine))

    def test_what_is_not(self):
        for allergies, medicine in (
                ('Penicillin (rash)', 'Anti-rash cream'), ('Mefenamic acid', 'Folic acid'), ('Penicillin', 'Metformin'), ('Penicillin', 'Penicillamine'),
                ('Aspirin tablets', 'Metoprolol tablets'), ('Severe swelling of the face', 'Face cream'), ('', 'Aspirin'), ('Aspirin', ''),
                ('Aspirin', 'Dolo 650'), ('Cefixime', 'Azithromycin'), ('Peanuts', 'Penicillin'),
                ('sulfa', 'Ferrous sulphate'), ('sulfa', 'Furosemide'), ('sulfa', 'Celecoxib'), ('sulfa', 'Clotrimazole')):
            self.assertEqual(reason(allergies, medicine), '', (allergies, medicine))

    def test_every_entry_on_the_list_works(self):
        for family, (_, aliases, members) in FAMILIES.items():
            for name in [*aliases.split(), *members.split()]:
                self.assertTrue(reason(aliases.split()[0], name), (family, name))
        for brand, (contains, source) in BRANDS.items():
            self.assertTrue(source.startswith('https://'), brand)
            for name in contains.split():
                self.assertIn('contains', reason(name, brand.title()), brand)


class AllergyWarningTests(ConsultationBase):
    PENICILLIN = ('Penicillin V', '250 mg', 'Daily', '5 days')

    def setUp(self):
        super().setUp()
        Patient.objects.filter(pk=self.asha.pk).update(allergies='Penicillin (rash)', allergies_checked_at=MONDAY_8AM)

    def close(self, *confirmed):
        """Press Save and close again, with the medicines already saved."""
        rows = self.visit.record.prescriptions.order_by('id')
        extra = {'rx-INITIAL_FORMS': len(rows), **{f'rx-{i}-id': m.pk for i, m in enumerate(rows)}, **{f'rx-{i}-record': m.record_id for i, m in enumerate(rows)}}
        self.save(*((m.medicine, m.dosage, m.frequency, m.duration) for m in rows), action='close', allergy_ok=list(confirmed), **extra)
        self.visit.refresh_from_db()
        return self.client.get(self.url)

    def test_doctor_must_confirm_before_closing(self):
        self.save(self.PENICILLIN, METOPROLOL, action='close')
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.DOCTOR)
        self.assertFalse(PharmacyOrder.objects.exists())
        self.assertEqual(self.visit.record.prescriptions.count(), 2)  # nothing typed is lost
        page = self.client.get(self.url)
        self.assertContains(page, 'Penicillin V may match this patient')
        self.assertContains(page, 'name="allergy_ok"', 1)
        self.assertContains(page, 'Penicillin V: It is on the allergy list.')
        self.assertEqual(self.close('Metoprolol').status_code, 200)  # confirming another medicine does not count
        self.assertEqual(self.visit.status, S.DOCTOR)
        self.close('Penicillin V')
        self.assertEqual(self.visit.status, S.COMPLETED)
        self.assertTrue(PharmacyOrder.objects.filter(appointment=self.visit).exists())

    def test_saving_warns_without_stopping(self):
        page = self.save(self.PENICILLIN, action='save')
        self.assertRedirects(page, self.url)
        self.assertContains(self.client.get(self.url), 'Allergy warning')

    def test_related_medicine_and_brand(self):
        self.save(('Augmentin 625', '625 mg', 'Twice a day', '5 days'), action='close')
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.DOCTOR)
        self.assertContains(self.client.get(self.url), 'Augmentin 625: Augmentin contains amoxicillin, a penicillin.')
        self.close('Augmentin 625')
        self.assertEqual(self.visit.status, S.COMPLETED)

    def test_no_match_closes_as_before(self):
        self.save(METOPROLOL, action='save')
        self.assertNotContains(self.client.get(self.url), 'Allergy warning')
        self.close()
        self.assertEqual(self.visit.status, S.COMPLETED)


class ConsultationTests(ConsultationBase):
    def test_close_sends_prescription_to_pharmacy_and_record(self):
        self.assertContains(self.client.get(reverse('doctor_room')), self.url)
        self.assertRedirects(self.save(METOPROLOL, ('', '', '', ''), action='close'), reverse('doctor_room'))
        self.visit.refresh_from_db()
        self.assertEqual((self.visit.status, self.visit.closed_at, self.visit.pharmacy_order.status),
                         (S.COMPLETED, MONDAY_8AM, 'new'))
        self.assertIn('Metoprolol', self.record_text())

    def test_no_medicines_means_no_pharmacy(self):
        self.save(action='close')
        self.assertFalse(PharmacyOrder.objects.exists())

    def test_incomplete_notes_save_nothing(self):
        self.assertContains(self.save(('Metoprolol', '', '', ''), action='close'), 'Nothing was saved')
        self.assertContains(self.save(diagnosis='', action='close'), 'Nothing was saved')
        self.assertContains(self.save(action='close', outcome='admission'), 'Say where')
        self.assertFalse(MedicalRecord.objects.exists())

    def test_referral_reaches_record(self):
        self.save(action='close', clinical_notes='Murmur heard', outcome='hospital', referral_details='City Heart, cardiology')
        for text in ('Murmur heard', 'Refer to another hospital', 'City Heart'):
            self.assertIn(text, self.record_text())

    def test_closed_visit_is_locked_until_approved_and_reopened_same_day(self):
        self.save(METOPROLOL, action='close')
        for data in ({'action': 'reopen'}, {'action': 'save', 'diagnosis': 'Changed'}):
            page = self.client.post(self.url, data)
            self.assertContains(page, 'Ask the administrator')
            self.assertNotContains(page, 'Arrhythmia')
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.COMPLETED)
        self.approve()
        self.save(diagnosis='Changed')
        self.assertEqual(MedicalRecord.objects.get().diagnosis, 'Arrhythmia')
        self.client.post(self.url, {'action': 'reopen'})
        self.visit.refresh_from_db()
        self.assertEqual((self.visit.status, self.visit.closed_at), (S.DOCTOR, None))
        self.assertFalse(PharmacyOrder.objects.exists())
        self.save(action='close')
        self.now.return_value += timedelta(days=1)
        self.approve()
        self.client.post(self.url, {'action': 'reopen'})
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.COMPLETED)

    def test_prescription_locked_once_pharmacy_started(self):
        self.save(METOPROLOL, action='close')
        PharmacyOrder.objects.update(status='open')
        self.approve()
        self.client.post(self.url, {'action': 'reopen'})
        self.assertContains(self.client.get(self.url), 'cannot be changed')
        self.save(('Aspirin', '75 mg', 'Daily', '5 days'), action='close')
        self.assertEqual([m.medicine for m in PharmacyOrder.objects.get().medicines], ['Metoprolol'])

    def test_only_the_visits_own_doctor(self):
        other = User.objects.create_user('9000000014', PASSWORD, role=User.Role.DOCTOR)
        self.other.user = other
        self.other.save()
        for user, status in ((other, 404), (self.nurse, 403), (self.tech, 403), (self.desk, 403), (self.asha.user, 403)):
            self.client.force_login(user)
            self.assertEqual(self.client.get(self.url).status_code, status, user.role)

    def test_history_shows_earlier_visits(self):
        self.save(action='close')
        later = booking.create_walk_in(self.asha, self.doctor, 'Review')
        Appointment.objects.filter(pk=later.pk).update(status=S.DOCTOR, checked_in_at=MONDAY_8AM)
        self.assertContains(self.client.get(reverse('consultation', args=[later.pk])), 'Arrhythmia')

    def test_order_tests_from_list_or_typed(self):
        ecg = LabTestType.objects.create(name='ECG', price=300)
        rows = {'lab-TOTAL_FORMS': 2, 'lab-0-test_type': ecg.pk, 'lab-0-instructions': 'Resting', 'lab-1-other': 'MRI brain'}
        self.assertContains(self.save(action='lab', **{**rows, 'lab-0-other': 'Both'}), 'not both')
        self.save(action='lab', **rows)
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.DOCTOR)  # our lab does not do MRI
        self.assertEqual(self.visit.lab_tests.count(), 2)  # but nothing typed was lost
        LabTestType.objects.update(price=999)
        self.save(action='print')
        self.assertEqual([(t.name, t.price, t.place) for t in self.visit.lab_tests.all()],
                         [('ECG', 300, 'outside'), ('MRI brain', 0, 'outside')])


class NurseTests(ConsultationBase):
    def forward(self):
        self.vitals = reverse('record_vitals', args=[self.visit.pk])  # leave the patient with the nurse

    def test_forward_appears_only_after_checks_are_saved(self):
        forward = reverse('forward_visit', args=[self.visit.pk])
        self.assertEqual(self.client.get(self.url).status_code, 404)  # not the doctor's yet
        self.client.force_login(self.nurse)
        page = self.client.get(reverse('nurse_room'))
        self.assertContains(page, self.vitals)
        self.assertNotContains(page, 'Forward to doctor')
        self.assertNotContains(self.client.get(self.vitals), 'Forward to doctor')
        self.assertContains(self.client.post(forward, follow=True), 'Save the vital checks')  # typed address does not help
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.WAITING)
        page = self.client.post(self.vitals, {'systolic': 130, 'diastolic': 85, 'temperature': '98.6', 'spo2': 97, 'allergy': 'none'}, follow=True)
        self.assertContains(page, 'Forward to doctor')
        self.assertContains(page, '130/85')
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.WAITING)  # saving does not forward
        self.assertContains(self.client.post(forward, follow=True), 'Dr. A&#x27;s room')
        self.assertContains(self.client.post(forward, follow=True), 'already been forwarded')
        self.assertEqual(self.client.post(self.vitals, {'spo2': 90}).status_code, 404)
        self.assertEqual(self.visit.vitals.recorded_by, self.nurse)
        self.client.force_login(self.doc_user)
        self.assertEqual(self.client.post(forward).status_code, 403)
        self.assertContains(self.client.get(self.url), '97%')
        self.assertIn('98.6 °F', self.record_text())

    def test_nurse_sees_lights_and_calling_order(self):
        second = booking.create_walk_in(self.ravi, self.doctor, 'Cough')
        self.client.force_login(self.desk)
        self.post('visit_action', second.pk, 'cash')
        self.post('visit_action', second.pk, 'send-to-nurse')
        self.client.force_login(self.nurse)
        page = self.client.get(reverse('nurse_room'))
        self.assertEqual([(v.pk, v.is_next) for v in page.context['waiting']], [(self.visit.pk, True), (second.pk, False)])
        self.assertContains(page, 'class="light send"')
        Doctor.objects.filter(pk=self.doctor.pk).update(held_on=MONDAY)
        self.assertContains(self.client.get(reverse('nurse_room')), 'class="light hold"')

    def test_bad_readings_are_rejected(self):
        self.client.force_login(self.nurse)
        for data in ({}, {'systolic': 130}, {'systolic': 80, 'diastolic': 120}, {'temperature': '37'}, {'spo2': 101}):
            self.assertEqual(self.client.post(self.vitals, {**data, 'allergy': 'none'}).status_code, 200, data)
        self.assertFalse(Vitals.objects.exists())

    def answer(self, allergy=None, allergies=''):
        self.client.force_login(self.nurse)
        data = {'pulse': 72, 'allergies': allergies, **({'allergy': allergy} if allergy else {})}
        page = self.client.post(self.vitals, data, follow=True)
        self.asha.refresh_from_db()
        return page

    def test_nurse_must_answer_about_allergies(self):
        for allergy, what, message in ((None, '', 'Ask the patient about allergies'), ('has', '', 'Write what the patient'), ('has', 'None.', 'Write what the patient'),
                                       ('none', 'Penicillin', 'Clear this box'), ('unasked', 'Penicillin', 'Choose Yes'), ('maybe', '', 'Select a valid choice')):
            self.assertContains(self.answer(allergy, what), message)
        self.assertFalse(Vitals.objects.exists())
        self.assertEqual((self.asha.allergies, self.asha.allergies_checked_at), ('', None))

    def test_doctor_sees_the_answer(self):
        def seen():
            self.client.force_login(self.nurse)
            self.assertContains(self.client.get(reverse('nurse_room')), self.asha.allergy_note)
            self.client.post(reverse('forward_visit', args=[self.visit.pk]))
            self.client.force_login(self.doc_user)
            for url in (reverse('doctor_room'), self.url, reverse('doctor_record', args=[self.asha.uid])):
                self.assertContains(self.client.get(url), self.asha.allergy_note)
            self.assertIn(self.asha.allergy_note.removeprefix('Allergies: '), self.record_text())
            Appointment.objects.filter(pk=self.visit.pk).update(status=S.WAITING)
        for args, note in ((('unasked',), 'Allergies: not asked yet'), (('none',), 'No known allergies (asked 21 Dec 2026)'),
                           (('has', 'Penicillin (rash)'), 'Allergies: Penicillin (rash) (asked 21 Dec 2026)')):
            self.assertContains(self.answer(*args), 'Vital checks saved')
            self.assertEqual(self.asha.allergy_note, note)
            seen()
        self.assertEqual(self.asha.allergies_checked_by, self.nurse)

    def test_allergies_stay_with_the_patient_and_are_asked_again(self):
        self.answer('has', 'Penicillin (rash)')
        self.assertContains(self.client.get(self.vitals), 'value="has" id="id_allergy_0" required checked')
        Patient.objects.filter(pk=self.asha.pk).update(allergies_checked_at=MONDAY_8AM - timedelta(days=40))
        page = self.client.get(self.vitals)
        self.assertContains(page, 'value="Penicillin (rash)"')
        self.assertNotContains(page, 'checked')
        self.assertContains(self.answer('unasked', 'Penicillin (rash)'), 'Vital checks saved')
        self.assertEqual(self.asha.allergy_note, 'Allergies: Penicillin (rash) (asked 11 Nov 2026)')

    def test_allergies_stay_off_reception_and_patient_pages(self):
        self.answer('has', 'Penicillin (rash)')
        self.client.force_login(self.desk)
        for url in (reverse('reception'), reverse('patient', args=[self.asha.uid])):
            self.assertNotContains(self.client.get(url), 'Penicillin')
        self.client.force_login(self.asha.user)
        self.assertNotContains(self.client.get(reverse('my_visits')), 'Penicillin')

    def test_patient_sees_what_to_do_next(self):
        self.client.force_login(self.asha.user)
        self.assertContains(self.client.get(reverse('my_visits')), 'staff nurse will call you')


class OutsideLabTests(ConsultationBase):
    def test_print_needs_card_id_and_visit_can_close(self):
        self.order(('MRI', 0), action='print')
        self.client.force_login(self.nurse)
        page = self.client.get(reverse('outside_tests'))
        self.assertContains(page, self.asha.name)
        self.assertNotContains(page, self.asha.uid)
        slip = reverse('outside_slip', args=[self.visit.pk])
        self.assertEqual(self.client.get(slip).status_code, 404)
        self.post('outside_tests', visit=self.visit.pk, uid='00000')
        self.assertEqual(self.client.get(slip).status_code, 404)
        self.assertContains(self.as_user(self.nurse, 'outside_tests', visit=self.visit.pk, uid=self.asha.uid), 'MRI')
        self.client.force_login(self.doc_user)
        self.save(action='close')
        self.visit.refresh_from_db()
        self.assertEqual(self.visit.status, S.COMPLETED)


class LabTests(ConsultationBase):
    def setUp(self):
        super().setUp()
        self.order(('ECG', 300), ('CBC', 400))
        self.ecg, self.cbc = self.visit.lab_tests.all()
        self.start = reverse('start_bill_payment', args=[self.visit.pk, 'lab'])

    def lab_payment(self):
        return Payment.objects.filter(purpose='lab').latest('id')

    def stage(self):
        self.visit.refresh_from_db()
        return self.visit.status

    def test_technician_sees_only_id_name_and_tests(self):
        self.save(diagnosis='Secret diagnosis', clinical_notes='Secret notes')
        self.client.force_login(self.tech)
        for page in (self.client.get(reverse('lab_queue')), self.client.get(reverse('lab_file', args=[self.visit.pk]))):
            for shown in (self.asha.uid, self.asha.name, 'ECG'):
                self.assertContains(page, shown)
            for hidden in ('Secret', 'Palpitations', self.asha.phone, 'Dr. A', '72/min'):
                self.assertNotContains(page, hidden)

    def test_cannot_close_until_reports_return(self):
        self.assertEqual(self.stage(), S.LAB)
        self.assertContains(self.client.get(self.url), 'at the lab')
        self.save(METOPROLOL, action='close')
        self.assertEqual(self.stage(), S.LAB)
        self.assertFalse(PharmacyOrder.objects.exists())

    def test_cash_results_and_back_to_doctor(self):
        lab, ecg, cbc = ('lab_file', self.visit.pk), f'result-{self.ecg.pk}', f'result-{self.cbc.pk}'
        self.as_user(self.tech, *lab, action='save', **{ecg: 'Too early'})
        self.ecg.refresh_from_db()
        self.assertEqual(self.ecg.result, '')  # not paid yet
        self.as_user(self.tech, *lab, action='cash', total='300')
        self.assertFalse(Payment.objects.filter(purpose='lab').exists())
        for _ in range(2):
            self.as_user(self.tech, *lab, action='cash', total='700')
        payment = Payment.objects.get(purpose='lab')
        self.assertEqual((payment.amount, payment.received_by), (700, self.tech))
        self.assertContains(self.as_user(self.tech, *lab, action='send', **{ecg: 'Normal rhythm'}), 'every test')
        self.assertEqual(self.stage(), S.LAB)
        self.client.force_login(self.doc_user)
        self.assertNotContains(self.client.get(self.url), 'Normal rhythm')  # drafts stay in the lab
        self.now.return_value += timedelta(days=2)
        self.assertContains(self.as_user(self.tech, *lab, action='send', **{cbc: 'Low iron'}), 'back to the doctor')
        self.client.force_login(self.asha.user)
        self.assertContains(self.client.get(reverse('my_visits')), 'reports are ready')
        self.client.force_login(self.doc_user)
        self.assertContains(self.client.get(reverse('doctor_room')), 'Lab reports ready')
        self.assertContains(self.client.get(self.url), 'Normal rhythm')
        self.save(METOPROLOL, action='close')
        self.assertEqual((self.stage(), PharmacyOrder.objects.count()), (S.COMPLETED, 1))
        self.assertIn('Low iron', self.record_text())

    def test_counter_upi_and_card(self):
        self.client.force_login(self.tech)
        for method in ('upi', 'card'):
            self.client.get(self.start, {'method': method})
            self.assertEqual(self.lab_payment().method, method)
        page = self.client.post(reverse('simulate_payment', args=[self.lab_payment().pk]), {'outcome': 'success'}, follow=True)
        self.assertContains(page, 'Print bill')
        self.assertNotContains(page, 'To pay')
        self.assertContains(self.client.get(reverse('receipt', args=[self.lab_payment().pk])), '₹700')

    def test_patient_pays_online(self):
        self.client.force_login(self.asha.user)
        page = self.client.get(reverse('bills'))
        self.assertContains(page, '₹700')
        self.assertNotContains(page, 'ECG')  # medical detail stays off the bills list
        self.client.get(self.start)
        payment = self.lab_payment()
        self.assertEqual((payment.amount, payment.method), (700, 'online'))
        page = self.client.post(reverse('simulate_payment', args=[payment.pk]), {'outcome': 'success'}, follow=True)
        self.assertContains(page, 'lab can now do your tests')
        self.assertNotContains(page, 'Pay now')
        self.assertEqual(self.visit.paid_payment.amount, 500)

    def test_order_is_replaced_when_tests_change(self):
        self.client.force_login(self.asha.user)
        self.client.get(self.start)
        first = self.lab_payment()
        self.client.get(self.start)
        self.assertEqual(self.lab_payment(), first)
        self.visit.lab_tests.create(name='X-ray', price=500, place='clinic')
        self.client.get(reverse('pay', args=[first.pk]), follow=True)
        self.assertEqual(self.lab_payment().amount, 1200)

    @override_settings(RAZORPAY_KEY_ID='rzp_test_x', RAZORPAY_KEY_SECRET='secret')
    def test_earlier_paid_order_is_found_instead_of_charging_again(self):
        captured = {'items': [{'id': 'pay_1', 'status': 'captured', 'amount': 70000, 'currency': 'INR'}]}
        for charge in (lambda: self.client.get(self.start),
                       lambda: self.as_user(self.tech, 'lab_file', self.visit.pk, action='cash', total='700')):
            LabTest.objects.update(payment=None)
            Payment.objects.filter(purpose='lab').delete()
            first = Payment.objects.create(
                appointment=self.visit, purpose='lab', method='online', amount=700, order_id='order_1')
            first.lab_tests.set([self.ecg, self.cbc])
            self.client.force_login(self.asha.user)
            with mock.patch('clinic.payments.requests') as http:
                http.get.return_value.json.return_value = captured
                charge()
                http.post.assert_not_called()
            first.refresh_from_db()
            self.assertEqual((first.status, first.settled_tests.count()), ('paid', 2))
            self.assertEqual(Payment.objects.filter(purpose='lab').count(), 1)

    def test_declined_tests_return_to_doctor(self):
        self.client.force_login(self.asha.user)
        self.client.get(self.start)
        self.as_user(self.tech, 'lab_file', self.visit.pk, action='decline')
        self.assertEqual(self.stage(), S.LAB)  # someone may be paying right now
        self.now.return_value += timedelta(minutes=31)
        self.as_user(self.tech, 'lab_file', self.visit.pk, action='decline')
        self.assertEqual((self.stage(), self.visit.lab_tests.filter(place='').count()), (S.DOCTOR, 2))
        self.client.force_login(self.doc_user)
        self.save(action='close')
        self.assertEqual(self.stage(), S.DOCTOR)  # must first decide what happens to the tests
        self.save(action='close', cancel_test=[self.ecg.pk, self.cbc.pk])
        self.assertEqual(self.stage(), S.COMPLETED)

    def test_strangers_cannot_pay_or_look(self):
        for user in (self.ravi.user, self.nurse, self.doc_user, self.desk, self.chemist):
            self.client.force_login(user)
            self.assertEqual(self.client.get(self.start).status_code, 404, user.role)
        self.client.force_login(self.asha.user)
        self.assertEqual(self.client.get(reverse('start_bill_payment', args=[self.visit.pk, 'nonsense'])).status_code, 404)


class PharmacyTests(ConsultationBase):
    def setUp(self):
        super().setUp()
        self.save(METOPROLOL, ('Aspirin', '75 mg', 'Daily', '10 days'), action='close')
        self.rx = PharmacyOrder.objects.get()
        self.file = ('pharmacy_file', self.visit.pk)

    def bill(self, *rows):
        data = {'action': 'bill', 'bill-TOTAL_FORMS': len(rows), 'bill-INITIAL_FORMS': len(rows)}
        for i, (medicine, (quantity, price)) in enumerate(zip(self.rx.medicines, rows)):
            data.update({f'bill-{i}-id': medicine.pk, f'bill-{i}-quantity': quantity, f'bill-{i}-unit_price': price})
        page = self.as_user(self.chemist, *self.file, **data)
        self.rx.refresh_from_db()
        return page

    def open(self):
        return self.as_user(self.chemist, 'pharmacy_queue', uid=self.asha.uid)

    def status(self):
        self.rx.refresh_from_db()
        return self.rx.status

    def test_card_id_opens_file(self):
        self.client.force_login(self.chemist)
        page = self.client.get(reverse('pharmacy_queue'))
        self.assertContains(page, self.asha.name)
        self.assertNotContains(page, self.asha.uid)
        self.assertEqual(self.client.get(reverse(*self.file[:1], args=self.file[1:])).status_code, 404)
        self.as_user(self.chemist, 'pharmacy_queue', uid='00000')
        self.assertEqual(self.status(), 'new')
        page = self.open()
        self.assertContains(page, 'Metoprolol')
        for hidden in ('Arrhythmia', 'Palpitations', self.asha.phone):
            self.assertNotContains(page, hidden)

    def test_cash_sale_to_handover(self):
        self.open()
        self.assertContains(self.bill((30, ''), (0, '')), 'Enter the price')
        self.bill((30, '2.25'), (0, ''))
        self.assertEqual((self.rx.status, self.rx.total), ('billed', 68))  # 67.50 rounded
        self.as_user(self.chemist, *self.file, action='hand-over')
        self.as_user(self.chemist, *self.file, action='cash', total='50')
        self.assertEqual(self.status(), 'billed')
        for _ in range(2):
            self.as_user(self.chemist, *self.file, action='cash', total='68')
        payment = Payment.objects.get(purpose='pharmacy')
        self.assertEqual((self.status(), payment.amount, payment.received_by), ('paid', 68, self.chemist))
        self.bill((1, '1'), (0, ''))
        self.assertEqual(self.rx.total, 68)
        receipt = reverse('receipt', args=[payment.pk])
        self.assertContains(self.client.get(receipt), 'Rounding')
        self.as_user(self.chemist, *self.file, action='hand-over')
        self.assertEqual(self.status(), 'done')
        self.client.force_login(self.asha.user)
        page = self.client.get(reverse('bills'))
        self.assertContains(page, '₹68')
        self.assertNotContains(page, 'Metoprolol')
        self.assertContains(self.client.get(receipt), 'Metoprolol')
        for user in (self.ravi.user, self.desk, self.tech):
            self.client.force_login(user)
            self.assertEqual(self.client.get(receipt).status_code, 404)

    def test_razorpay_and_changed_bill(self):
        self.open()
        self.bill((30, '2'), (10, '1'))
        start = reverse('start_bill_payment', args=[self.visit.pk, 'pharmacy'])
        self.client.get(start, {'method': 'card'})
        old = Payment.objects.get(purpose='pharmacy')
        self.assertEqual((old.amount, old.method), (70, 'card'))
        self.bill((30, '2'), (0, ''))
        self.client.get(reverse('pay', args=[old.pk]), follow=True)
        new = Payment.objects.filter(purpose='pharmacy').latest('id')
        self.assertEqual((new.amount, new.method), (60, 'card'))
        booking.mark_paid(old, 'pay_late')  # paid the old amount in another window
        self.assertEqual(self.status(), 'billed')
        self.as_user(self.chemist, 'simulate_payment', new.pk, outcome='success')
        self.assertEqual((self.status(), self.rx.payment), ('paid', new))
        self.client.force_login(self.admin)
        page = self.client.get(reverse('overview'))
        self.assertEqual([p.pk for p in page.context['to_check']], [old.pk])

    def test_price_is_remembered_and_patient_may_decline(self):
        self.open()
        self.bill((30, '2.25'), (0, ''))
        self.as_user(self.chemist, *self.file, action='cash', total='68')
        later = booking.create_walk_in(self.asha, self.doctor, 'Review')
        Appointment.objects.filter(pk=later.pk).update(status=S.DOCTOR)
        MedicalRecord.objects.create(appointment=later, diagnosis='x').prescriptions.create(
            medicine='metoprolol', dosage='25 mg', frequency='Daily', duration='5 days')
        later.refresh_from_db()
        flow.close(later)
        self.as_user(self.chemist, *self.file, action='hand-over')
        self.assertContains(self.open(), 'value="2.25"')
        self.as_user(self.chemist, 'pharmacy_file', later.pk, action='decline')
        self.assertEqual(PharmacyOrder.objects.get(appointment=later).status, 'declined')


class AdminOfficeTests(ConsultationBase):
    def new_staff(self, **changes):
        return self.as_user(self.admin, 'staff_list', **{
            'name': 'Dr. New', 'phone': '9000000020', 'role': 'doctor', 'specialty': 'Pulmonologist',
            'password': PASSWORD, 'password2': PASSWORD, **changes})

    def test_overview_adds_up_money_and_closed_visits(self):
        self.order(('ECG', 300))
        self.as_user(self.tech, 'lab_file', self.visit.pk, action='cash', total='300')
        ecg = self.visit.lab_tests.get()
        self.as_user(self.tech, 'lab_file', self.visit.pk, action='send', **{f'result-{ecg.pk}': 'Fine'})
        booking.mark_paid(payments.start_payment(self.hold(self.ravi), 'online'), 'pay_1')
        self.client.force_login(self.doc_user)
        self.save(action='close')
        self.client.force_login(self.admin)
        page = self.client.get(reverse('overview'))
        self.assertEqual([(label, total) for label, _, total in page.context['counters']],
                         [('Online bookings', 500), ('Reception', 500), ('Lab technician', 300), ('Pharmacy', 0)])
        self.assertEqual(page.context['column_totals'], [800, 0, 0, 500])
        self.assertEqual(page.context['closed'], {'online': 0, 'walk_in': 1, 'total': 1})
        self.assertFalse(page.context['to_check'])
        for date in ('2026-12-20', 'rubbish', '2026-99-99'):
            self.assertEqual(self.client.get(reverse('overview'), {'date': date}).status_code, 200)
        self.assertEqual(self.client.get(reverse('overview'), {'date': '2026-12-20'}).context['grand_total'], 0)

    def test_create_doctor_who_can_log_in_and_be_booked(self):
        self.assertContains(self.new_staff(specialty=''), 'specialty')
        self.assertContains(self.new_staff(password2='different-1'), 'do not match')
        self.assertContains(self.new_staff(phone=self.nurse.phone), 'already exists')
        self.assertFalse(Doctor.objects.filter(name='Dr. New').exists())
        self.new_staff()
        doctor = Doctor.objects.get(name='Dr. New')
        self.assertTrue(doctor.active)
        self.assertTrue(Client().login(username='9000000020', password=PASSWORD))
        self.assertEqual(doctor.user.is_staff, False)

    def test_disable_enable_password_remove(self):
        doctor_client = Client()
        doctor_client.force_login(self.doc_user)
        page = ('staff_detail', self.doc_user.pk)
        self.as_user(self.admin, *page, action='disable')
        self.doctor.refresh_from_db()
        self.assertFalse(self.doctor.active)
        self.assertEqual(doctor_client.get(reverse('doctor_room')).status_code, 302)  # logged out at once
        self.assertFalse(Client().login(username='9000000011', password=PASSWORD))
        self.as_user(self.admin, *page, action='enable')
        self.as_user(self.admin, *page, action='password', password='another-horse-8', password2='another-horse-8')
        self.assertFalse(Client().login(username='9000000011', password=PASSWORD))
        self.assertTrue(Client().login(username='9000000011', password='another-horse-8'))
        self.as_user(self.admin, 'staff_detail', self.desk.pk, action='remove')
        self.assertEqual(Payment.objects.get().received_by, self.desk)  # history kept
        self.assertFalse(Client().login(username='9000000009', password=PASSWORD))
        page = self.new_staff(phone='9000000009', role='reception', name='Replacement')
        self.assertContains(page, 'employee ID is REC002')  # the removed person's ID is not reused
        self.assertTrue(Client().login(username='9000000009', password=PASSWORD))

    def test_admin_cannot_lock_self_out_or_touch_patients(self):
        for action in ('disable', 'remove'):
            self.as_user(self.admin, 'staff_detail', self.admin.pk, action=action)
        self.admin.refresh_from_db()
        self.assertTrue(self.admin.is_active)
        self.as_user(self.admin, 'staff_detail', self.admin.pk, action='password', password='another-horse-8', password2='another-horse-8')
        self.assertEqual(self.client.get(reverse('overview')).status_code, 200)  # still logged in
        self.assertEqual(self.client.get(reverse('staff_detail', args=[self.asha.user.pk])).status_code, 404)


class DoctorRecordTests(ConsultationBase):
    def setUp(self):
        super().setUp()
        self.asha.name = 'Asha Rao'
        self.asha.save()
        self.save(METOPROLOL, action='save', clinical_notes='Sleeps badly <b>.')
        self.stranger = User.objects.create_user('9000000017', PASSWORD, role=User.Role.DOCTOR)
        Doctor.objects.filter(pk=self.other.pk).update(user=self.stranger)
        self.client.force_login(self.stranger)

    def test_any_doctor_opens_the_record_of_a_patient_in_the_clinic(self):
        page = self.client.get(reverse('find_record'), {'q': f' {self.asha.uid} '}, follow=True)
        self.assertRedirects(page, reverse('doctor_record', args=[self.asha.uid]))
        for detail in ('Asha Rao', 'Palpitations', 'Arrhythmia', 'Dr. A', '72/min', '<strong>Metoprolol</strong>, 25 mg<br>Daily, 30 days', 'Sleeps badly &lt;b&gt;.', 'No lab tests.'):
            self.assertContains(page, detail)
        self.assertNotContains(page, 'Ask')
        self.assertEqual(self.client.get(self.url).status_code, 404)  # the visit itself stays with its own doctor

    def test_unknown_id(self):
        self.assertContains(self.client.get(reverse('find_record'), {'q': 'MS<9'}, follow=True), 'No patient has the ID MS&lt;9.')
        self.assertEqual(self.client.get(reverse('doctor_record', args=['1'])).status_code, 404)

    def test_only_doctors(self):
        for user in (self.desk, self.nurse, self.tech, self.chemist, self.admin, self.asha.user):
            self.client.force_login(user)
            for name in ('doctor_record', 'request_record'):
                call = self.client.get if name == 'doctor_record' else self.client.post
                self.assertEqual(call(reverse(name, args=[self.asha.uid])).status_code, 403, user)
            self.assertEqual(self.client.get(reverse('find_record'), {'q': self.asha.uid}).status_code, 403, user)

    def test_lab_results_and_unsent_draft(self):
        self.visit.lab_tests.create(name='ECG', result='Sinus rhythm', result_at=timezone.now())
        self.visit.lab_tests.create(name='HbA1c', result='draft 6.1')
        page = self.client.get(reverse('doctor_record', args=[self.asha.uid]))
        for text in ('ECG', 'Sinus rhythm', 'HbA1c', 'Not sent yet'):
            self.assertContains(page, text)
        self.assertNotContains(page, 'draft 6.1')

    def test_record_without_visits(self):
        self.approve(self.stranger, self.ravi)
        page = self.client.get(reverse('doctor_record', args=[self.ravi.uid]))
        for text in ('No visits yet.', 'No lab tests.', 'No prescriptions.'):
            self.assertContains(page, text)


class MedimoQuestionTests(TestCase):
    """Doctors word the same question in many ways. Each line: the question, what must be in the answer, what must not."""
    @classmethod
    def setUpTestData(cls):
        cls.doctor = User.objects.create_user('9000000901', PASSWORD, role=User.Role.DOCTOR)
        gp, heart, lung = (Doctor.objects.create(name=n, specialty=s) for n, s in (
            ('Dr. Reddy', 'General Physician'), ('Dr. Menon', 'Cardiologist'), ('Dr. Thomas', 'Pulmonologist')))
        cls.patient = Patient.objects.create(name='May Sugar', dob=date(1980, 5, 5), phone='9000000902')

        def visit(doctor, day, reason, diagnosis='', notes='', treatment='', medicines=(), labs=(), status=S.COMPLETED, **vitals):
            a = Appointment.objects.create(patient=cls.patient, doctor=doctor, kind='walk_in', status=status, reason=reason, date=day)
            Vitals.objects.create(appointment=a, **vitals)
            if diagnosis:
                record = MedicalRecord.objects.create(appointment=a, diagnosis=diagnosis, clinical_notes=notes, treatment=treatment)
                for name, dose in medicines:
                    record.prescriptions.create(medicine=name, dosage=dose, frequency='once a day', duration='30 days')
            for name, result in labs:
                a.lab_tests.create(name=name, result=result, result_at=timezone.now())
        today = timezone.localdate()
        cls.year = today.year - 3
        visit(lung, date(cls.year, 3, 4), 'Cough and fever', 'Acute bronchitis', 'Rash after penicillin as a child.', 'Rest', [('Azithromycin', '250 mg')],
              [('Chest X-ray', 'Clear')], systolic=128, diastolic=82, temperature='101.2', weight=86)
        visit(gp, today - timedelta(days=300), 'Very thirsty', 'Type 2 diabetes', 'Father had diabetes. Stopped smoking.', 'Diet and walking',
              [('Metformin', '500 mg')], [('Blood sugar', 'Fasting 162')], systolic=136, diastolic=88, weight=84)
        visit(heart, today - timedelta(days=100), 'Chest pain on stairs', 'Hypertension', 'No chest pain at rest.', 'Low salt',
              [('Amlodipine', '5 mg'), ('Metformin', '500 mg')], [('ECG', 'Sinus rhythm')], systolic=150, diastolic=94, weight=82)
        visit(gp, today, 'Follow-up', labs=[('Blood sugar', 'Fasting 128')], status=S.DOCTOR,
              systolic=134, diastolic=86, weight=81)

    def setUp(self):
        assistant.start_again(self.doctor, self.patient)

    def ask(self, question):
        visits = self.patient.appointments.select_related('doctor', 'record', 'vitals').prefetch_related('record__prescriptions', 'lab_tests')
        return '\n'.join(line['text'] for line in assistant.answer(self.doctor, self.patient, visits, question))

    def check(self, *rows):
        for question, wanted, unwanted in rows:
            with self.subTest(question):
                reply = self.ask(question)
                for text in wanted:
                    self.assertIn(text, reply)
                for text in unwanted:
                    self.assertNotIn(text, reply)

    def test_ways_of_asking(self):
        self.check(
            ('When was the last sugar test?', ['Fasting 128'], ['Fasting 162', 'diabetes']),
            ('compare the last two blood sugar results', ['Fasting 128', 'Fasting 162'], []),
            ('previous sugar test', ['Fasting 162'], ['Fasting 128']),
            ('Has the patient had chest pain?', ['Chest pain on stairs', 'No chest pain at rest'], ['X-ray']),
            ('What did the cardiologist prescribe?', ['Amlodipine', 'Metformin'], ['Azithromycin', 'Chest pain']),
            ('Who prescribed metformin?', ['Dr. Menon', 'Dr. Reddy'], ['Dr. Thomas']),
            ('Why was amlodipine given?', ['Hypertension', 'Chest pain on stairs'], ['diabetes']),
            ('treatment for diabetes', ['Diet and walking'], ['Low salt', 'did not find']),
            ('How has the weight changed?', ['86.0 kg, then 81.0 kg (down 5.0)', '84.0'], ['BP']),
            ('show me the blood presure', ['134/86', '150/94'], ['Fasting', '81.0']),
            (f'medicines in {self.year}', ['Azithromycin'], ['Metformin']),
            ('visits in the last 6 months', ['Dr. Menon'], ['Dr. Thomas']),
            ('xray result', ['Clear'], ['Fasting']),
            ('fever', ['Cough and fever', '101.2'], ['Hypertension']),
            ('family history of diabetes', ['Father had diabetes'], ['Fasting']),
            ('how old is she', ['years old'], ['Dr.']),
            ('last visit', ['Dr. Menon', 'Hypertension'], ['Dr. Reddy']),
            ('first visit', ['Dr. Thomas'], ['Dr. Menon']),
            ('how many visits', ['4 visits'], []),
            ('okay show medicines', ['Amlodipine'], ['welcome']),
            ('thanks', ['welcome'], []))

    def test_summary_and_changes(self):
        self.check(
            ('summary', ['4 visits', 'Hypertension', 'Type 2 diabetes', 'Fasting 128', 'Amlodipine', 'Rash after penicillin', 'BP: 150/94 mmHg, then 134/86 mmHg'],
             ['Fasting 162', 'Azithromycin']),
            ('what changed since last visit', ['Weight: 82.0 kg, then 81.0 kg (down 1.0)', 'New medicine: Amlodipine'], []))

    def test_follow_up_questions(self):
        self.assertIn('Fasting 128', self.ask('last sugar test'))
        self.assertIn('Fasting 162', self.ask('and before that?'))
        self.assertIn('Type 2 diabetes', self.ask('why?'))
        self.assertIn('Try one of these', self.ask('hello'))
        assistant.start_again(self.doctor, self.patient)
        self.assertIn('Try one of these', self.ask('why?'))

    def test_allergy_list_comes_first(self):
        def known(text, asked=True):
            Patient.objects.filter(pk=self.patient.pk).update(allergies=text, allergies_checked_at=timezone.now() if asked else None)
            self.patient.refresh_from_db()
        known('', asked=False)
        self.assertIn('not asked yet', self.ask('any allergies?').splitlines()[0])
        known('')
        self.check(('any known allergies?', ['No known allergies', 'mention a possible reaction', 'Rash after penicillin'], []))
        known('Aspirin (swelling)')
        self.check(
            ('any allergies?', ['Allergies: Aspirin (swelling)'], ['found nothing']),
            ('aspirin', ['Allergies: Aspirin'], ['found nothing']),
            ('is she allergic to aspirin', ['Allergies: Aspirin'], ['found nothing']),
            ('Can I give aspirin?', ['for you to decide', 'Allergies: Aspirin'], ['found nothing']),
            ('Can I give metformin?', ['for you to decide', 'Metformin 500 mg', 'Allergies: Aspirin'], []),
            ('medicines', ['Metformin'], ['Aspirin']),
            ('summary', ['Allergies: Aspirin (swelling)'], []))
        self.assertEqual(self.ask('Can I give aspirin?').count('Allergies: Aspirin'), 1)
        for question, why in (('Can I give Combiflam?', 'Combiflam contains ibuprofen, an NSAID'), ('is she allergic to brufen', 'Brufen contains ibuprofen')):
            reply = self.ask(question)
            self.assertIn(why, reply)
            self.assertNotIn('found nothing', reply)
            self.assertEqual(reply.count('Allergies: Aspirin'), 1)
        self.assertNotIn('NSAID', self.ask('Can I give Dolo 650?'))
        known('Penicillin')
        self.assertIn('Some people allergic to penicillins', self.ask('Can I give Taxim-O?'))
        known('Aspirin (swelling)')
        self.assertIn('possible reaction:\nClinical notes: Rash', self.ask('Can I give aspirin?'))
        self.assertNotIn('possible reaction', self.ask('Can I give penicillin?'))  # the note is already the answer

    def test_other_words_for_the_same_thing(self):
        gp = Doctor.objects.get(name='Dr. Reddy')
        for days, labs, diagnosis, notes, medicine in (
                (60, [('Lipid profile', 'LDL 134')], 'Mild asthma', 'Stomach pain after ibuprofen. Took amoxicillin as a child.', 'Dolo 650'),
                (30, [], 'Asthma, controlled', 'Repeat lipid profile in six months.', 'Salbutamol')):
            a = Appointment.objects.create(patient=self.patient, doctor=gp, kind='walk_in', status=S.COMPLETED, reason='Review', date=timezone.localdate() - timedelta(days=days))
            MedicalRecord.objects.create(appointment=a, diagnosis=diagnosis, clinical_notes=notes).prescriptions.create(
                medicine=medicine, dosage='1', frequency='once a day', duration='3 days')
            for name, result in labs:
                a.lab_tests.create(name=name, result=result, result_at=timezone.now())
        self.check(
            ('Is the patient asthmatic?', ['Mild asthma', 'Asthma, controlled'], ['found nothing']),
            ('What was the last cholesterol?', ['LDL 134'], ['Repeat lipid']),
            ('any cholesterol tests?', ['LDL 134'], []),
            ('Can I give Combiflam?', ['for you to decide', 'Combiflam contains ibuprofen and paracetamol', 'Stomach pain after ibuprofen', 'Dolo 650'], ['found nothing']),
            ('has she had paracetamol', ['Dolo 650'], ['found nothing']),
            ('Who prescribed Dolo?', ['Dr. Reddy'], ['contains']),
            ('Who prescribed Crocin?', ['Crocin contains paracetamol', 'Dolo 650'], ['Dr. Reddy']),  # Dolo is not Crocin
            ('any amoxycillin before?', ['Took amoxicillin'], ['nothing earlier']),
            ('Can I give Voveran?', ['nothing about “voveran”', 'Voveran contains diclofenac'], ['Stomach pain']),
            ('stomach problems', ['Stomach pain'], []))

    def test_never_advises_or_claims_what_is_not_written(self):
        decide, unknown = 'for you to decide', 'does not mean the answer is no'
        self.check(
            ('Can I give penicillin?', [decide, 'Rash after penicillin'], []),
            ('Can he have aspirin', [decide, unknown, 'Rash after penicillin'], []),
            ('Should I increase metformin?', [decide, 'Metformin 500 mg'], []),
            ('Is metformin safe for him?', [decide, 'Rash after penicillin'], []),
            ('what is wrong with him', [decide], []),
            ('Is the patient allergic to penicillin?', ['Rash after penicillin'], []),
            ('amoxicillin', [unknown], ['penicillin']),
            ('any surgery?', [unknown], []),
            ('is he taking amlodipine now?', ['cannot show whether the patient still takes it'], []),
            ('metformine dose', ['I did not find “metformine”', 'Metformin 500 mg'], []),
            ('साँस की तकलीफ', ['only understand English'], []))


class RecordAccessTests(ConsultationBase):
    def setUp(self):
        super().setUp()
        self.page = reverse('doctor_record', args=[self.asha.uid])

    def request(self, reason='Unconscious at the hospital'):
        self.client.force_login(self.doc_user)
        return self.client.post(reverse('request_record', args=[self.asha.uid]), {'reason': reason}, follow=True)

    def test_open_only_while_the_visit_is_open(self):
        for status, opens in ((S.PENDING, False), (S.CONFIRMED, False), (S.WAITING, True), (S.DOCTOR, True), (S.LAB, True),
                              (S.COMPLETED, False), (S.CANCELLED, False)):
            Appointment.objects.filter(pk=self.visit.pk).update(status=status)
            page = self.client.get(self.page)
            (self.assertContains if opens else self.assertNotContains)(page, 'Palpitations')
            (self.assertNotContains if opens else self.assertContains)(page, 'Ask the administrator')
            (self.assertContains if opens else self.assertNotContains)(page, '72/min')
        self.assertNotContains(self.client.get(self.page), self.asha.name)  # a closed record shows only the ID

    def test_left_waiting_yesterday_does_not_count(self):
        Appointment.objects.filter(pk=self.visit.pk).update(status=S.WAITING, date=MONDAY - timedelta(days=1))
        self.assertNotContains(self.client.get(self.page), 'Palpitations')

    def test_administrator_opens_it_for_one_doctor_for_an_hour(self):
        self.save(action='close')
        self.assertContains(self.request(' '), 'Give the administrator a reason')
        self.assertContains(self.request(), 'Waiting for the administrator')
        self.request()
        asked = RecordRequest.objects.get()  # asking twice makes one request
        self.client.force_login(self.admin)
        overview = self.client.get(reverse('overview'))
        for detail in ('Dr. A', self.asha.uid, 'Unconscious at the hospital'):
            self.assertContains(overview, detail)
        self.assertContains(self.as_user(self.admin, 'answer_request', asked.pk, answer='approve'), 'open to that doctor for one hour')
        self.assertContains(self.as_user(self.admin, 'answer_request', asked.pk, answer='decline'), 'already answered')
        asked.refresh_from_db()
        self.assertEqual((asked.approved, asked.decided_by, asked.decided_at), (True, self.admin, MONDAY_8AM))
        self.client.force_login(self.doc_user)
        self.assertContains(self.client.get(self.page), 'Opened for an emergency until 9:00 AM')
        stranger = User.objects.create_user('9000000017', PASSWORD, role=User.Role.DOCTOR)
        self.client.force_login(stranger)
        self.assertContains(self.client.get(self.page), 'Ask the administrator')
        self.client.force_login(self.doc_user)
        self.now.return_value += timedelta(hours=1)
        self.assertContains(self.client.get(self.page), 'Ask the administrator')

    def test_declined_stays_closed_and_can_be_asked_again(self):
        self.save(action='close')
        self.request()
        self.as_user(self.admin, 'answer_request', RecordRequest.objects.get().pk, answer='decline')
        self.client.force_login(self.doc_user)
        page = self.client.get(self.page)
        self.assertContains(page, 'declined your request')
        self.assertNotContains(page, 'Palpitations')
        self.request('Second try')
        self.assertEqual(RecordRequest.objects.filter(approved=None).count(), 1)

    def test_only_the_administrator_answers(self):
        self.save(action='close')
        self.request()
        for user in (self.doc_user, self.desk, self.nurse, self.asha.user):
            self.assertEqual(self.as_user(user, 'answer_request', RecordRequest.objects.get().pk, answer='approve').status_code, 403)
        self.assertIsNone(RecordRequest.objects.get().approved)


class MedicalPrivacyTests(ClinicTestCase):
    def test_medical_details_only_in_downloaded_record(self):
        visit = self.hold()
        booking.mark_paid(payments.start_payment(visit, 'online'), 'pay_1')
        booking.send_to_nurse(visit)
        record = MedicalRecord.objects.create(appointment=visit, diagnosis='Angina', treatment='Bed rest')
        record.prescriptions.create(medicine='Aspirin', dosage='75 mg', frequency='Daily', duration='30 days')
        self.client.force_login(self.asha.user)
        page = self.client.get(reverse('my_visits'))
        doc = Document(BytesIO(self.client.get(reverse('my_record')).content))
        text = ' '.join([p.text for p in doc.paragraphs] + [c.text for t in doc.tables for r in t.rows for c in r.cells])
        for detail in ('Chest pain', 'Angina', 'Bed rest', 'Aspirin'):
            self.assertNotContains(page, detail)
            self.assertIn(detail, text)


class BillsTests(ClinicTestCase):
    def test_due_then_paid_and_private(self):
        visit = self.hold()
        self.client.force_login(self.asha.user)
        self.assertContains(self.client.get(reverse('bills')), 'Pay now')
        booking.mark_paid(payments.start_payment(visit, 'online'), 'pay_88')
        page = self.client.get(reverse('bills'))
        self.assertContains(page, 'pay_88')
        self.assertNotContains(page, 'Pay now')
        self.client.force_login(self.ravi.user)
        self.assertNotContains(self.client.get(reverse('bills')), 'pay_88')
        self.client.force_login(self.desk)
        self.assertEqual(self.client.get(reverse('bills')).status_code, 403)


class RazorpayTests(ClinicTestCase):
    @override_settings(RAZORPAY_KEY_ID='rzp_test_x', RAZORPAY_KEY_SECRET='secret')
    def test_order_amount_and_signature_with_real_keys(self):
        with mock.patch('clinic.payments.requests.post') as post:
            post.return_value.json.return_value = {'id': 'order_1'}
            payment = payments.start_payment(self.hold(), 'online')
        self.assertEqual(post.call_args.kwargs['json']['amount'], 50000)
        self.client.force_login(self.asha.user)
        self.assertEqual(self.post('simulate_payment', payment.pk).status_code, 404)
        self.post('payment_callback', payment.pk, razorpay_payment_id='pay_1', razorpay_signature='forged')
        payment.refresh_from_db()
        self.assertEqual(payment.status, 'created')
        self.post('payment_callback', payment.pk, razorpay_payment_id='pay_1',
                  razorpay_signature=payments.sign('order_1', 'pay_1'))
        payment.refresh_from_db()
        self.assertEqual(payment.status, 'paid')

    @override_settings(RAZORPAY_KEY_ID='rzp_test_x', RAZORPAY_KEY_SECRET='secret')
    def test_callback_needs_no_session_and_result_is_shown(self):
        payment = Payment.objects.create(appointment=self.hold(), method='online', amount=500, order_id='order_1')
        outsider = Client(enforce_csrf_checks=True)
        url = reverse('payment_callback', args=[payment.pk])
        self.assertIn('failed=1', outsider.post(url, {'error[code]': 'BAD_REQUEST_ERROR'}).url)
        self.assertIn('failed=1', outsider.post(url, {'razorpay_payment_id': 'p', 'razorpay_order_id': 'order_2',
                                                      'razorpay_signature': payments.sign('order_2', 'p')}).url)
        outsider.post(url, {'razorpay_payment_id': 'p', 'razorpay_signature': payments.sign('order_1', 'p')})
        self.client.force_login(self.asha.user)
        self.assertContains(self.client.get(reverse('pay', args=[payment.pk]), follow=True), 'appointment is confirmed')

    @override_settings(RAZORPAY_KEY_ID='rzp_test_x', RAZORPAY_KEY_SECRET='secret')
    def test_returning_without_razorpays_reply_still_finds_the_payment(self):
        payment = Payment.objects.create(appointment=self.hold(), method='online', amount=500, order_id='order_1')
        url, item = reverse('payment_callback', args=[payment.pk]), {'id': 'pay_9', 'status': 'created', 'amount': 50000, 'currency': 'INR'}
        with mock.patch('clinic.payments.requests.get') as get:
            get.return_value.json.return_value = {'items': [item]}
            Client().get(url, follow=True)
            get.assert_not_called()  # nobody signed in, so nothing is asked or shown
            self.client.force_login(self.ravi.user)
            self.assertEqual(self.client.get(url, follow=True).status_code, 404)
            self.client.force_login(self.asha.user)
            self.assertContains(self.client.get(url, follow=True), 'has not received this payment')
            item['status'] = 'captured'
            self.assertContains(self.client.get(url, follow=True), 'appointment is confirmed')
        payment.refresh_from_db()
        self.assertEqual((payment.status, payment.gateway_payment_id), ('paid', 'pay_9'))

    @override_settings(RAZORPAY_KEY_ID='rzp_test_x', RAZORPAY_KEY_SECRET='secret')
    def test_check_payment_asks_razorpay(self):
        payment = Payment.objects.create(appointment=self.hold(), method='online', amount=500, order_id='order_1')
        self.client.force_login(self.asha.user)
        item = {'id': 'pay_9', 'status': 'created', 'amount': 50000, 'currency': 'INR'}
        with mock.patch('clinic.payments.requests.get') as get:
            get.return_value.json.return_value = {'items': [item]}
            self.post('check_payment', payment.pk)
            payment.refresh_from_db()
            self.assertEqual(payment.status, 'created')
            item['status'] = 'captured'
            self.post('check_payment', payment.pk)
        payment.refresh_from_db()
        self.assertEqual((payment.status, payment.appointment.status), ('paid', S.CONFIRMED))

    @override_settings(DEBUG=False)
    def test_no_simulation_in_production(self):
        with self.assertRaises(payments.GatewayError):
            payments.start_payment(self.hold(), 'online')

    def webhook(self, order_id, amount=50000, secret='hook'):
        body = json.dumps({'event': 'payment.captured', 'payload': {'payment': {'entity': {
            'id': 'pay_h', 'order_id': order_id, 'amount': amount, 'currency': 'INR'}}}}).encode()
        return self.client.post(reverse('razorpay_webhook'), body, content_type='application/json',
                                headers={'X-Razorpay-Signature': payments._hmac(secret, body)})

    def test_webhook(self):
        payment = payments.start_payment(self.hold(), 'online')
        self.assertEqual(self.webhook(payment.order_id, secret='wrong').status_code, 400)
        self.webhook(payment.order_id, amount=100)
        payment.refresh_from_db()
        self.assertEqual(payment.status, 'created')
        for _ in range(2):
            self.assertEqual(self.webhook(payment.order_id).status_code, 200)
        payment.refresh_from_db()
        self.assertEqual((payment.status, payment.appointment.status), ('paid', S.CONFIRMED))


class ReceptionTests(ClinicTestCase):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.desk)

    def walk_in(self, **extra):
        self.post('walk_in', name='Old Raju', dob='1950-05-05', phone='9811111111',
                  doctor=self.doctor.pk, reason='Cough', **extra)
        return Appointment.objects.filter(kind='walk_in').first()

    def test_walk_in_cash(self):
        visit = self.walk_in()
        for _ in range(2):
            self.post('visit_action', visit.pk, 'cash')
        payment = visit.payments.get()
        visit.refresh_from_db()
        self.assertEqual((visit.status, payment.amount, payment.received_by), (S.CONFIRMED, 500, self.desk))
        self.assertContains(self.client.get(reverse('reception')), 'Old Raju')

    def test_walk_in_upi(self):
        visit = self.walk_in()
        self.client.get(reverse('start_payment', args=[visit.pk]))
        self.post('simulate_payment', visit.payments.get().pk, outcome='success')
        visit.refresh_from_db()
        self.assertEqual((visit.status, visit.payments.get().method), (S.CONFIRMED, 'upi'))

    def test_paid_online_bookings_appear_without_searching(self):
        tomorrow = booking.hold_slot(self.ravi, self.doctor, MONDAY + timedelta(days=1), time(9), 'Cough')
        today = self.hold()
        page = self.client.get(reverse('reception'))
        self.assertContains(page, 'No online bookings yet')  # not paid
        for visit in (tomorrow, today):
            booking.mark_paid(payments.start_payment(visit, 'online'), f'pay_{visit.pk}')
        page = self.client.get(reverse('reception'))
        self.assertEqual(list(page.context['online']), [today, tomorrow])
        self.assertContains(page, self.ravi.uid)
        self.assertContains(page, 'Tuesday 22 December')
        self.assertContains(page, '>Send to nurse<', count=1)  # only on the day itself
        self.post('visit_action', today.pk, 'send-to-nurse')
        page = self.client.get(reverse('reception'))
        self.assertEqual(list(page.context['online']), [today, tomorrow])  # still listed, now with the nurse
        self.assertNotContains(page, '>Send to nurse<')
        self.assertContains(page, 'With staff nurse')

    def test_walk_ins_are_listed_once_paid_until_the_day_ends(self):
        visit = self.walk_in()
        page = self.client.get(reverse('reception'))
        self.assertEqual((list(page.context['walk_ins']), list(page.context['unpaid'])), ([], [visit]))
        self.post('visit_action', visit.pk, 'cash')
        for status, label in (('confirmed', 'Send to nurse'), ('waiting', 'With staff nurse'), ('doctor', 'With doctor'), ('lab', 'lab'), ('completed', 'Closed')):
            Appointment.objects.filter(pk=visit.pk).update(status=status)
            page = self.client.get(reverse('reception'))
            self.assertEqual((list(page.context['walk_ins']), list(page.context['unpaid'])), ([visit], []))
            self.assertEqual(list(page.context['online']), [])
            self.assertContains(page, label)
        Appointment.objects.filter(pk=visit.pk).update(status='cancelled')
        self.assertEqual(list(self.client.get(reverse('reception')).context['walk_ins']), [])

    def test_walk_in_card(self):
        visit = self.walk_in()
        self.assertContains(self.client.get(reverse('patient', args=[visit.patient.uid])), 'Card payment')
        self.client.get(reverse('start_payment', args=[visit.pk]), {'method': 'upi'})
        page = self.client.get(reverse('start_payment', args=[visit.pk]), {'method': 'card'}, follow=True)
        self.assertContains(page, 'Take card payment')
        self.assertEqual([k for k, on in page.context['checkout']['method'].items() if on], ['card'])
        page = self.client.post(reverse('simulate_payment', args=[visit.payments.get(method='card').pk]),
                                {'outcome': 'success'}, follow=True)
        self.assertContains(page, 'Serial number W1')
        paid = visit.payments.get(status='paid')
        self.assertEqual((paid.method, paid.amount, paid.received_by), ('card', 500, self.desk))

    @override_settings(RAZORPAY_KEY_ID='rzp_test_x', RAZORPAY_KEY_SECRET='secret')
    def test_paid_card_is_found_before_taking_money_again(self):
        for retry in ('cash', 'upi'):
            visit = booking.create_walk_in(self.ravi, self.doctor, 'Cough')
            Payment.objects.create(appointment=visit, method='card', amount=500, order_id=f'order_{retry}')
            with mock.patch('clinic.payments.requests') as http:
                http.get.return_value.json.return_value = {
                    'items': [{'id': 'pay_1', 'status': 'captured', 'amount': 50000, 'currency': 'INR'}]}
                if retry == 'cash':
                    self.post('visit_action', visit.pk, 'cash')
                else:
                    self.client.get(reverse('start_payment', args=[visit.pk]), {'method': 'upi'})
                http.post.assert_not_called()
            visit.refresh_from_db()
            self.assertEqual((visit.status, visit.payments.get().method), (S.CONFIRMED, 'card'))

    def test_returning_patient_is_not_duplicated(self):
        self.walk_in()
        self.walk_in()
        self.assertEqual(Patient.objects.filter(phone='9811111111').count(), 1)

    def test_send_to_nurse_shows_details_then_goes_to_nurse(self):
        visit = self.hold()
        booking.mark_paid(payments.start_payment(visit, 'online'), 'pay_1')
        page = self.client.get(reverse('reception'), {'q': self.asha.uid}, follow=True)
        for text in ('Dr. A', 'Chest pain', 'paid ₹500', 'Send to nurse'):
            self.assertContains(page, text)
        self.post('visit_action', visit.pk, 'send-to-nurse')
        visit.refresh_from_db()
        self.assertEqual(visit.status, S.WAITING)
        self.assertEqual(self.post('visit_action', visit.pk, 'complete').status_code, 404)  # only the doctor closes

    def test_record_document(self):
        visit = self.walk_in()
        self.post('visit_action', visit.pk, 'cash')
        self.post('visit_action', visit.pk, 'send-to-nurse')
        record = MedicalRecord.objects.create(appointment=visit, diagnosis='Bronchitis', treatment='Rest')
        record.prescriptions.create(medicine='Amoxicillin', dosage='500 mg', frequency='Twice a day', duration='5 days')
        response = self.client.get(reverse('patient_record', args=[visit.patient.uid]))
        doc = Document(BytesIO(response.content))
        text = '\n'.join([p.text for p in doc.paragraphs] + [c.text for t in doc.tables for r in t.rows for c in r.cells])
        for expected in (visit.patient.uid, 'Bronchitis', 'Amoxicillin', 'Rs. 500'):
            self.assertIn(expected, text)

    def queue(self, *arrivals):
        """arrivals: (label, kind, slot, (hour, minute) of arrival) -> labels in calling order."""
        visits = []
        for label, kind, slot, (h, m) in arrivals:
            visits.append(Appointment(reason=label, kind=kind, date=MONDAY, start_time=slot,
                                      checked_in_at=timezone.make_aware(datetime(2026, 12, 21, h, m))))
        return [v.reason for v in order_queue(visits)]

    def test_booked_patient_beats_walk_in_from_five_minutes_before(self):
        booked = ('booked', 'online', time(10), (10, 0))
        self.assertEqual(self.queue(booked, ('walk-in', 'walk_in', None, (9, 50))), ['walk-in', 'booked'])
        self.assertEqual(self.queue(('walk-in', 'walk_in', None, (9, 55)), booked), ['booked', 'walk-in'])

    def test_early_and_late_booked_patients(self):
        walk_in = ('walk-in', 'walk_in', None, (9, 50))
        self.assertEqual(self.queue(('early', 'online', time(10), (9, 30)), walk_in), ['walk-in', 'early'])
        self.assertEqual(self.queue(('late', 'online', time(9, 30), (10, 0)), walk_in), ['walk-in', 'late'])

    def test_serial_numbers_run_separately(self):
        tokens = []
        for _ in range(2):
            visit = booking.create_walk_in(self.ravi, self.doctor, 'Cough')
            self.post('visit_action', visit.pk, 'cash')
            visit.refresh_from_db()
            tokens.append(visit.token)
        booked = self.hold()
        booking.mark_paid(payments.start_payment(booked, 'online'), 'pay_1')
        self.assertContains(self.client.post(reverse('visit_action', args=[booked.pk, 'send-to-nurse']), follow=True), 'B1')
        self.assertEqual(tokens, ['W1', 'W2'])


@override_settings(MEDIMO_URL='http://localhost:3000', MEDIMO_SECRET='s' * 40)
class MedimoTests(ClinicTestCase):
    REF = '01a29f29-0000-7000-8000-000000000001'

    def visit(self, **changes):
        return {'ref': self.REF, 'start': '2026-12-21T04:45:00.000Z', 'reason': 'Palpitations at night',
                'doctor': {'name': 'Dr. A', 'specialty': 'Cardiologist'},
                'patient': {'id': 'MS0000007', 'name': 'Meera Nair', 'dob': '1991-02-03', 'phone': '+91 98765 43210'},
                'payment': {'amount': 500, 'order_id': 'order_1', 'payment_id': 'pay_1', 'paid_at': '2026-12-21T02:00:00Z'},
                **changes}

    def call(self, name, data, secret=None, age=0):
        path, body, sent_at = reverse(name), json.dumps(data), str(int(time_module.time()) - age)
        with override_settings(**({'MEDIMO_SECRET': secret} if secret else {})):
            signature = medimo.sign('api', f'{path}.{sent_at}.{body}')
        return self.client.post(path, body, content_type='application/json',
                                headers={'X-Medimo-Time': sent_at, 'X-Medimo-Signature': signature})

    def link(self, patient='MS0000007', page='visits', nonce='n1', ttl=60):
        body = base64.urlsafe_b64encode(json.dumps(
            {'patient': patient, 'page': page, 'nonce': nonce, 'exp': time_module.time() + ttl}).encode()).decode().rstrip('=')
        return f"{reverse('medimo_enter')}?token={body}.{medimo.sign('enter', body)}"

    def test_paid_booking_appears_at_reception_once(self):
        for _ in range(2):
            answer = self.call('medimo_sync', {'visits': [self.visit()]}).json()
        self.assertEqual(answer['visits'][self.REF], {'status': 'confirmed', 'start': '2026-12-21T10:15:00+05:30'})
        visit = Appointment.objects.get()
        self.assertEqual((visit.patient.uid, visit.patient.phone, visit.start_time), ('MS0000007', '9876543210', time(10, 15)))
        self.assertEqual((visit.paid_payment.amount, visit.paid_payment.gateway_payment_id), (500, 'pay_1'))
        self.client.force_login(self.desk)
        for page in (reverse('reception'), reverse('reception') + '?q=ms0000007'):
            self.assertContains(self.client.get(page, follow=True), 'Meera Nair')

    def test_whole_visit_moves_and_medimo_hears_where_it_is(self):
        self.call('medimo_sync', {'visits': [self.visit()]})
        visit = Appointment.objects.get()
        self.client.force_login(self.desk)
        self.post('visit_action', visit.pk, 'send-to-nurse')
        self.assertEqual(self.call('medimo_sync', {'visits': [self.visit()]}).json()['visits'][self.REF]['status'], 'waiting')

    def test_unsigned_altered_or_old_messages_are_refused(self):
        data = {'visits': [self.visit()]}
        self.assertEqual(self.client.post(reverse('medimo_sync'), '{}', content_type='application/json').status_code, 403)
        self.assertEqual(self.call('medimo_sync', data, secret='x' * 40).status_code, 403)
        self.assertEqual(self.call('medimo_sync', data, age=120).status_code, 403)
        self.assertFalse(Appointment.objects.exists())
        with override_settings(MEDIMO_URL='', MEDIMO_SECRET=''):
            self.assertEqual(self.client.post(reverse('medimo_sync')).status_code, 404)

    def test_time_already_taken_here_keeps_the_payment_and_asks_for_a_new_slot(self):
        booking.hold_slot(self.asha, self.doctor, MONDAY, time(10), 'Chest pain')
        self.assertEqual(self.call('medimo_busy', {'doctor': self.visit()['doctor']}).json(),
                         {'busy': [['2026-12-21T10:00:00+05:30', '2026-12-21T10:30:00+05:30']]})
        answer = self.call('medimo_sync', {'visits': [self.visit(start='2026-12-21T04:30:00Z')]}).json()
        self.assertEqual(answer['visits'][self.REF]['status'], 'needs_slot')
        self.assertTrue(Appointment.objects.get(medimo_ref=self.REF).paid_payment)

    def test_unknown_doctor_is_reported_not_guessed(self):
        answer = self.call('medimo_sync', {'visits': [self.visit(doctor={'name': 'Dr. Z', 'specialty': 'Skin'})]}).json()
        self.assertEqual((answer['unknown_doctor'], Appointment.objects.count()), ([self.REF], 0))

    def test_patient_opens_only_their_own_record_and_each_link_works_once(self):
        self.call('medimo_sync', {'visits': [self.visit()]})
        link = self.link()
        page = self.client.get(link, follow=True)
        self.assertContains(page, 'MS0000007')
        self.assertContains(page, 'Back to my appointments')
        self.assertNotContains(page, 'Log out')
        for bad in (link, self.link(nonce='n2', ttl=-1), self.link(nonce='n3')[:-1] + 'x',
                    self.link(self.asha.uid, nonce='n4'), self.link('MS9999999', nonce='n5')):
            browser = Client()
            self.assertRedirects(browser.get(bad), 'http://localhost:3000/patient', fetch_redirect_response=False)
            self.assertNotIn('_auth_user_id', browser.session)

    def test_registration_and_booking_happen_in_medimo_only(self):
        for name, there in (('home', ''), ('register', '/'), ('book', '/patient/book'), ('bills', '/patient/records')):
            self.assertRedirects(self.client.get(reverse(name)), 'http://localhost:3000' + there, fetch_redirect_response=False)
        self.client.force_login(self.asha.user)
        self.post('book', doctor=self.doctor.pk, date='2026-12-21', start='10:00', reason='Cough')
        self.assertFalse(Appointment.objects.exists())
