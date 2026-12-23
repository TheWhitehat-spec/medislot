import os
from datetime import date, datetime, time, timedelta

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.utils import timezone

from clinic.models import Appointment, Doctor, MedicalRecord, Patient, Payment, User


class Command(BaseCommand):
    help = 'Create a test patient with one past visit (development only). Safe to run again.'

    @transaction.atomic
    def handle(self, *args, **options):
        if not settings.DEBUG:
            raise CommandError('Test patients are only for development (DEBUG=1).')
        phone, password = os.environ.get('PATIENT_PHONE'), os.environ.get('PATIENT_PASSWORD')
        if not (phone and password):
            raise CommandError('Set PATIENT_PHONE and PATIENT_PASSWORD in .env.')
        doctor = Doctor.objects.filter(specialty='General Physician').first()
        if not doctor:
            raise CommandError('Run "manage.py seed" first.')
        user = User.objects.filter(phone=phone).first()
        if user:
            patient = Patient.objects.get(user=user)
        else:
            user = User.objects.create_user(phone, password)
            patient = Patient.objects.create(user=user, name='Demo Patient', dob=date(1992, 6, 15), phone=phone)
            day = timezone.localdate() - timedelta(days=1)
            while day.weekday() == 6 or Appointment.objects.filter(doctor=doctor, date=day, start_time=time(11)).exists():
                day -= timedelta(days=1)
            visit = Appointment.objects.create(
                patient=patient, doctor=doctor, kind=Appointment.Kind.ONLINE, status=Appointment.Status.COMPLETED,
                closed_at=timezone.make_aware(datetime.combine(day, time(11, 30))), date=day, start_time=time(11), reason='Fever and sore throat for three days')
            Payment.objects.create(appointment=visit, method=Payment.Method.ONLINE, status=Payment.Status.PAID,
                                   amount=settings.CONSULTATION_FEE, gateway_payment_id='pay_demo', paid_at=timezone.now())
            record = MedicalRecord.objects.create(
                appointment=visit, diagnosis='Viral fever (sample data)', treatment='Rest and fluids (sample data)')
            record.prescriptions.create(medicine='Paracetamol', dosage='500 mg',
                                        frequency='Twice a day after food', duration='3 days')
        self.stdout.write(f'{patient.name}: patient ID {patient.uid}, mobile {phone}')
