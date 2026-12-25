import re
import secrets
from datetime import timedelta

from django.contrib.auth.base_user import BaseUserManager
from django.contrib.auth.models import AbstractUser
from django.core.exceptions import ValidationError
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import IntegrityError, models, transaction
from django.db.models import Q
from django.utils import timezone


def normalise_phone(raw):
    """Return a bare 10-digit Indian mobile number, or raise ValidationError."""
    digits = re.sub(r'[\s\-()]', '', raw or '')
    digits = re.sub(r'^(\+91|91(?=\d{10}$)|0(?=\d{10}$))', '', digits)
    if not re.fullmatch(r'[6-9][0-9]{9}', digits):
        raise ValidationError('Enter a valid 10-digit mobile number.')
    return digits


class UserManager(BaseUserManager):
    def create_user(self, phone, password=None, **extra):
        user = self.model(phone=normalise_phone(phone), **extra)
        user.set_password(password)
        user.save(using=self._db)
        return user

    def create_superuser(self, phone, password=None, **extra):
        extra.update(is_staff=True, is_superuser=True, role=User.Role.ADMIN)
        return self.create_user(phone, password, **extra)


class User(AbstractUser):
    class Role(models.TextChoices):
        PATIENT = 'patient', 'Patient'
        DOCTOR = 'doctor', 'Doctor'
        NURSE = 'nurse', 'Staff nurse'
        RECEPTION = 'reception', 'Receptionist'
        LAB = 'lab', 'Lab technician'
        PHARMACY = 'pharmacy', 'Pharmacist'
        ADMIN = 'admin', 'Administrator'

    ID_PREFIX = {Role.DOCTOR: 'DOC', Role.NURSE: 'NUR', Role.RECEPTION: 'REC', Role.LAB: 'LAB',
                 Role.PHARMACY: 'PHA', Role.ADMIN: 'ADM'}

    username = None
    employee_id = models.CharField(
        'employee ID', max_length=10, unique=True, null=True, blank=True, editable=False)  # staff log in with this
    phone = models.CharField('mobile number', max_length=10, unique=True)
    role = models.CharField(max_length=10, choices=Role.choices, default=Role.PATIENT)
    # A removed account keeps its row, so old payments still show who took them.
    removed_at = models.DateTimeField(null=True, blank=True, editable=False)
    removed_phone = models.CharField(max_length=10, blank=True, editable=False)

    USERNAME_FIELD = 'phone'
    REQUIRED_FIELDS = []
    objects = UserManager()

    def __str__(self):
        return self.employee_id or self.phone

    @property
    def from_medimo(self):
        """Registered by Medimo: their patient ID (MS0000001) is stored in place of a mobile number."""
        return self.role == self.Role.PATIENT and self.phone.startswith('MS')

    def save(self, *args, **kwargs):
        if self.employee_id or self.role == self.Role.PATIENT:
            return super().save(*args, **kwargs)
        for _ in range(10):
            self.employee_id = self._next_employee_id()
            try:
                with transaction.atomic():
                    return super().save(*args, **kwargs)
            except IntegrityError:
                taken = User.objects.filter(employee_id=self.employee_id).exists()
                self.employee_id = None
                if not taken:
                    raise
        raise RuntimeError('Could not assign an employee ID.')

    def _next_employee_id(self):
        """DOC001, DOC002... Removed accounts keep theirs, so an ID is never given out twice."""
        prefix = self.ID_PREFIX[self.role]
        used = User.objects.filter(employee_id__startswith=prefix).values_list('employee_id', flat=True)
        return f'{prefix}{max((int(e[len(prefix):]) for e in used), default=0) + 1:03}'


class Doctor(models.Model):
    name = models.CharField(max_length=100)
    specialty = models.CharField(max_length=100)
    active = models.BooleanField(default=True)
    user = models.OneToOneField(
        User, null=True, blank=True, on_delete=models.SET_NULL, limit_choices_to={'role': 'doctor'},
        verbose_name='login account', related_name='doctor')
    held_on = models.DateField(null=True, editable=False)  # the day the doctor clicked Hold patients, until released

    @property
    def sending(self):
        """The light at reception: green if True, red if False. Every day starts green."""
        return self.held_on != timezone.localdate()

    def __str__(self):
        return f'{self.name} ({self.specialty})'


class Patient(models.Model):
    """One person's lifelong clinic record. `user` is empty for walk-in patients.

    Phone is deliberately not unique: families often share one number.
    """
    # Five digits when registered here; MS and seven digits when registered by Medimo.
    uid = models.CharField('patient ID', max_length=12, unique=True, editable=False)
    user = models.OneToOneField(User, null=True, blank=True, on_delete=models.SET_NULL)
    name = models.CharField(max_length=100)
    dob = models.DateField('date of birth')
    phone = models.CharField('mobile number', max_length=10, db_index=True)
    # The staff nurse asks at every visit. Blank with a date means none known; no date means nobody has asked.
    allergies = models.CharField(max_length=300, blank=True)
    allergies_checked_at = models.DateTimeField(null=True, blank=True)
    allergies_checked_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f'{self.uid} {self.name}'

    @property
    def age(self):
        today = timezone.localdate()
        return today.year - self.dob.year - ((today.month, today.day) < (self.dob.month, self.dob.day))

    @property
    def allergy_note(self):
        asked = self.allergies_checked_at and timezone.localdate(self.allergies_checked_at)
        when = f' (asked {asked.day} {asked:%b %Y})' if asked else ''
        if self.allergies:
            return f'Allergies: {self.allergies}{when}'
        return f'No known allergies{when}' if asked else 'Allergies: not asked yet'

    def save(self, *args, **kwargs):
        if self.uid:
            return super().save(*args, **kwargs)
        for _ in range(50):
            self.uid = str(10000 + secrets.randbelow(90000))
            if Patient.objects.filter(uid=self.uid).exists():
                continue
            try:
                with transaction.atomic():
                    return super().save(*args, **kwargs)
            except IntegrityError:
                if not Patient.objects.filter(uid=self.uid).exists():
                    self.uid = ''
                    raise
        self.uid = ''
        raise RuntimeError('No free 5-digit patient IDs could be found.')


class Appointment(models.Model):
    class Kind(models.TextChoices):
        ONLINE = 'online', 'Online booking'
        WALK_IN = 'walk_in', 'Walk-in'

    class Status(models.TextChoices):
        PENDING = 'pending', 'Awaiting payment'
        CONFIRMED = 'confirmed', 'Confirmed'
        WAITING = 'waiting', 'With staff nurse'
        DOCTOR = 'doctor', 'With doctor'
        LAB = 'lab', 'At the lab'
        COMPLETED = 'completed', 'Closed'
        NEEDS_SLOT = 'needs_slot', 'Paid, needs new slot'
        CANCELLED = 'cancelled', 'Cancelled'

    OCCUPYING = [Status.PENDING, Status.CONFIRMED, Status.WAITING, Status.DOCTOR, Status.LAB, Status.COMPLETED]
    IN_CLINIC = [Status.WAITING, Status.DOCTOR, Status.LAB]

    patient = models.ForeignKey(Patient, on_delete=models.PROTECT, related_name='appointments')
    doctor = models.ForeignKey(Doctor, on_delete=models.PROTECT, related_name='appointments')
    kind = models.CharField(max_length=10, choices=Kind.choices)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.PENDING)
    reason = models.TextField('clinical requirement', max_length=2000)
    date = models.DateField()
    start_time = models.TimeField(null=True, blank=True)  # empty for walk-ins
    created_at = models.DateTimeField(auto_now_add=True)
    checked_in_at = models.DateTimeField(null=True, blank=True)
    serial = models.PositiveIntegerField(null=True, blank=True)  # set on joining the waiting room
    closed_at = models.DateTimeField(null=True, blank=True)
    medimo_ref = models.UUIDField(null=True, blank=True, unique=True, editable=False)  # the booking's ID in Medimo

    class Meta:
        ordering = ['-date', '-start_time', '-id']
        constraints = [
            # The real guard against double booking. NULL start times never collide.
            models.UniqueConstraint(
                fields=['doctor', 'date', 'start_time'],
                condition=Q(status__in=['pending', 'confirmed', 'waiting', 'doctor', 'lab', 'completed']),
                name='one_booking_per_doctor_slot',
            ),
            models.UniqueConstraint(fields=['doctor', 'date', 'kind', 'serial'], name='unique_waiting_room_serial'),
        ]

    def __str__(self):
        return f'{self.patient} with {self.doctor} on {self.date}'

    @property
    def token(self):
        """Serial number as called out: B1, B2 for bookings; W1, W2 for walk-ins."""
        if self.serial is None:
            return ''
        return f"{'W' if self.kind == self.Kind.WALK_IN else 'B'}{self.serial}"

    @property
    def paid_payment(self):
        """The payment for the consultation itself, not for lab tests."""
        return next((p for p in self.payments.all()
                     if p.status == Payment.Status.PAID and p.purpose == Payment.Purpose.CONSULTATION), None)


class Payment(models.Model):
    class Purpose(models.TextChoices):
        CONSULTATION = 'consult', 'Consultation'
        LAB = 'lab', 'Lab tests'
        PHARMACY = 'pharmacy', 'Medicines'

    class Method(models.TextChoices):
        ONLINE = 'online', 'Razorpay (online)'
        UPI = 'upi', 'Razorpay UPI'
        CARD = 'card', 'Razorpay card'
        CASH = 'cash', 'Cash'

    class Status(models.TextChoices):
        CREATED = 'created', 'Started'
        PAID = 'paid', 'Paid'

    appointment = models.ForeignKey(Appointment, on_delete=models.PROTECT, related_name='payments')
    purpose = models.CharField(max_length=10, choices=Purpose.choices, default=Purpose.CONSULTATION)
    lab_tests = models.ManyToManyField('LabTest', blank=True, related_name='orders')  # what a lab payment covers
    method = models.CharField(max_length=10, choices=Method.choices)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.CREATED)
    amount = models.PositiveIntegerField(help_text='Rupees')
    order_id = models.CharField(max_length=64, unique=True, null=True, blank=True)
    gateway_payment_id = models.CharField(max_length=64, blank=True)
    medimo_receipt = models.CharField(max_length=20, blank=True)  # the number Medimo already gave the patient
    received_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL)
    created_at = models.DateTimeField(auto_now_add=True)
    paid_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ['id']

    @property
    def receipt_no(self):
        return self.medimo_receipt or str(self.pk)


class MedicalRecord(models.Model):
    class Outcome(models.TextChoices):
        ADMISSION = 'admission', 'Refer for admission'
        HOSPITAL = 'hospital', 'Refer to another hospital'
        DOCTOR = 'doctor', 'Refer to another doctor here'

    appointment = models.OneToOneField(Appointment, on_delete=models.PROTECT, related_name='record')
    clinical_notes = models.TextField(blank=True)
    diagnosis = models.TextField(blank=True)
    treatment = models.TextField(blank=True)
    outcome = models.CharField('referral', max_length=10, choices=Outcome.choices, blank=True)
    refer_to = models.ForeignKey(
        Doctor, null=True, blank=True, on_delete=models.SET_NULL, related_name='+', verbose_name='doctor here')
    referral_details = models.TextField(blank=True, help_text='Where to, and the reason.')
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'Record for {self.appointment}'

    @property
    def referral(self):
        return f"{self.get_outcome_display()}{f': {self.refer_to}' if self.refer_to else ''}. {self.referral_details}"


class Prescription(models.Model):
    record = models.ForeignKey(MedicalRecord, on_delete=models.CASCADE, related_name='prescriptions')
    medicine = models.CharField(max_length=150)
    dosage = models.CharField(max_length=100, help_text='e.g. 500 mg')
    frequency = models.CharField(max_length=100, help_text='e.g. twice a day after food')
    duration = models.CharField(max_length=100, help_text='e.g. 5 days')
    # Filled in by the pharmacy. A quantity of 0 means it was not supplied.
    quantity = models.PositiveIntegerField(null=True, blank=True, validators=[MaxValueValidator(10000)])
    unit_price = models.DecimalField(
        'price each (₹)', max_digits=8, decimal_places=2, null=True, blank=True, validators=[MinValueValidator(0)])

    def __str__(self):
        return self.medicine

    @property
    def line_total(self):
        return (self.quantity or 0) * (self.unit_price or 0)


def _between(low, high):
    """Wide limits that catch typing mistakes, not unusual patients."""
    return [MinValueValidator(low), MaxValueValidator(high)]


class Vitals(models.Model):
    appointment = models.OneToOneField(Appointment, on_delete=models.PROTECT, related_name='vitals')
    systolic = models.PositiveSmallIntegerField('BP upper (mmHg)', null=True, blank=True, validators=_between(40, 300))
    diastolic = models.PositiveSmallIntegerField('BP lower (mmHg)', null=True, blank=True, validators=_between(20, 200))
    pulse = models.PositiveSmallIntegerField('Pulse (per minute)', null=True, blank=True, validators=_between(20, 300))
    temperature = models.DecimalField(
        'Temperature (°F)', max_digits=4, decimal_places=1, null=True, blank=True, validators=_between(80, 115))
    spo2 = models.PositiveSmallIntegerField('Oxygen, SpO2 (%)', null=True, blank=True, validators=_between(30, 100))
    weight = models.DecimalField(
        'Weight (kg)', max_digits=4, decimal_places=1, null=True, blank=True, validators=_between(0.5, 400))
    recorded_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL)
    recorded_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name_plural = 'vitals'

    @property
    def readings(self):
        """[(label, value with unit)] for whatever was measured."""
        pairs = [
            ('BP', self.systolic and f'{self.systolic}/{self.diastolic} mmHg'),
            ('Pulse', self.pulse and f'{self.pulse}/min'),
            ('Temperature', self.temperature and f'{self.temperature} °F'),
            ('SpO2', self.spo2 and f'{self.spo2}%'),
            ('Weight', self.weight and f'{self.weight} kg'),
        ]
        return [(label, value) for label, value in pairs if value]


class LabTestType(models.Model):
    """The clinic's price list. Changing a price does not affect tests already ordered."""
    name = models.CharField(max_length=150, unique=True)
    price = models.PositiveIntegerField(help_text='Rupees. 0 means free.')
    active = models.BooleanField(default=True)

    class Meta:
        ordering = ['name']
        verbose_name = 'lab test price'

    def __str__(self):
        return f'{self.name} (₹{self.price})'


class LabTest(models.Model):
    """Ordered by a doctor, then done in the clinic's lab or printed for a lab outside.

    `result` is the technician's draft; `result_at` is set when it is sent to the doctor.
    """
    class Place(models.TextChoices):
        CLINIC = 'clinic', 'Clinic lab'
        OUTSIDE = 'outside', 'Outside lab'

    appointment = models.ForeignKey(Appointment, on_delete=models.PROTECT, related_name='lab_tests')
    name = models.CharField('test', max_length=150)
    price = models.PositiveIntegerField(default=0)  # copied from the price list when ordered
    payment = models.ForeignKey(
        Payment, null=True, blank=True, on_delete=models.PROTECT, related_name='settled_tests')  # set once paid
    instructions = models.CharField(max_length=300, blank=True)
    ordered_at = models.DateTimeField(auto_now_add=True)
    place = models.CharField(max_length=10, choices=Place.choices, blank=True)  # empty until the doctor decides
    offered_here = models.BooleanField(default=True)  # False if it is not on the clinic's price list
    printed_at = models.DateTimeField(null=True, blank=True)
    result = models.TextField(blank=True, max_length=5000)
    result_at = models.DateTimeField(null=True, blank=True)
    result_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL)

    class Meta:
        ordering = ['id']

    def __str__(self):
        return self.name

    @property
    def is_settled(self):
        return self.price == 0 or self.payment_id is not None

    @property
    def progress(self):
        if self.result_at:
            return 'Result ready'
        if self.place == self.Place.OUTSIDE:
            return 'Outside lab, list printed' if self.printed_at else 'Outside lab, collect list from nurse'
        if self.place == self.Place.CLINIC:
            return 'At the lab' if self.is_settled else 'At the lab, to pay'
        return 'Not sent yet'


class PharmacyOrder(models.Model):
    """Created when a doctor closes a visit that has medicines."""
    class Status(models.TextChoices):
        NEW = 'new', 'Waiting for patient'
        OPEN = 'open', 'ID checked'
        BILLED = 'billed', 'To pay'
        PAID = 'paid', 'Paid, hand over medicines'
        DONE = 'done', 'Medicines given'
        DECLINED = 'declined', 'Not bought here'

    ACTIVE = [Status.NEW, Status.OPEN, Status.BILLED, Status.PAID]

    appointment = models.OneToOneField(Appointment, on_delete=models.PROTECT, related_name='pharmacy_order')
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.NEW)
    total = models.PositiveIntegerField(null=True, blank=True, help_text='Rupees, rounded')
    payment = models.ForeignKey(Payment, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ['id']

    @property
    def medicines(self):
        return self.appointment.record.prescriptions.order_by('id')


class RecordRequest(models.Model):
    """A doctor's emergency reason for opening a record after the visit closed, and the administrator's answer."""
    OPEN_FOR = timedelta(hours=1)

    patient = models.ForeignKey(Patient, on_delete=models.PROTECT, related_name='record_requests')
    doctor = models.ForeignKey(User, on_delete=models.PROTECT, related_name='record_requests')
    reason = models.TextField(max_length=500)
    created_at = models.DateTimeField(auto_now_add=True)
    approved = models.BooleanField(null=True)  # empty until the administrator answers
    decided_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    decided_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ['id']
        constraints = [models.UniqueConstraint(
            fields=['patient', 'doctor'], condition=Q(approved=None), name='one_waiting_record_request')]

    def __str__(self):
        return f'{self.doctor} for {self.patient.uid}'

    @property
    def open_until(self):
        return self.decided_at + self.OPEN_FOR
