"""Slot calendar and the appointment lifecycle."""
from datetime import datetime, time, timedelta

from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from . import waiting_room
from .models import Appointment, Doctor, LabTest, MedicalRecord, Payment

S = Appointment.Status
FIRST_SLOT, CLOSING = time(9), time(17)
LUNCH_START, LUNCH_END = time(13), time(14)
SLOT_LENGTH = timedelta(minutes=30)
ONLINE_DAYS = 3  # Monday, Tuesday and Wednesday. Walk-ins have the rest of the week.
SUNDAY = 6


class BookingError(Exception):
    """Message is safe to show to the user."""


def slot_times():
    slots, cursor = [], datetime.combine(datetime.min, FIRST_SLOT)
    while cursor.time() < CLOSING:
        if not LUNCH_START <= cursor.time() < LUNCH_END:
            slots.append(cursor.time())
        cursor += SLOT_LENGTH
    return slots


def online_dates(today=None):
    """The online consultation days still ahead, this week and next."""
    today = today or timezone.localdate()
    monday = today - timedelta(days=today.weekday())
    days = [monday + timedelta(weeks=week, days=i) for week in range(2) for i in range(ONLINE_DAYS)]
    return [d for d in days if d >= today]


def takes_walk_ins(doctor):
    """Thursday to Saturday always. On an online day, until every time still ahead is booked."""
    now = timezone.localtime()
    if now.weekday() >= ONLINE_DAYS:
        return now.weekday() != SUNDAY
    booked = set(Appointment.objects.filter(
        doctor=doctor, date=now.date(), kind=Appointment.Kind.ONLINE, status__in=Appointment.OCCUPYING,
    ).values_list('start_time', flat=True))
    return not booked or any(t > now.time() and t not in booked for t in slot_times())


def notice_board():
    """What the board at the gate says now, and which doctors a walk-in can see."""
    now = timezone.localtime()
    if now.weekday() == SUNDAY or now.time() >= CLOSING:
        return 'Closed', []
    doctors = [d for d in Doctor.objects.filter(active=True) if takes_walk_ins(d)]
    return ('Open for walk-ins' if doctors else 'Online consultations only'), doctors


def referred_doctors(patient):
    """Doctors here this patient was referred to and has no visit with since."""
    records = MedicalRecord.objects.filter(
        appointment__patient=patient, appointment__status=S.COMPLETED, refer_to__active=True).select_related('appointment', 'refer_to')
    return [r.refer_to for r in records if not patient.appointments.filter(
        doctor=r.refer_to, created_at__gte=r.appointment.closed_at).exclude(status=S.CANCELLED).exists()]


def check_slot(date, start):
    if date not in online_dates():
        raise BookingError('Online consultations are on Monday, Tuesday and Wednesday, this week or next.')
    if start not in slot_times():
        raise BookingError('That is not a consultation slot.')
    if timezone.make_aware(datetime.combine(date, start)) <= timezone.now():
        raise BookingError('That slot has already started. Choose a later one.')


def create_walk_in(patient, doctor, reason):
    today = timezone.localdate()
    if not takes_walk_ins(doctor):
        raise BookingError('The clinic is closed on Sunday.' if today.weekday() == SUNDAY else
                           f'{doctor.name} is fully booked online today, so there are no walk-ins. Choose another doctor.')
    other = patient.appointments.filter(
        date__gte=today, status__in=[S.CONFIRMED, *Appointment.IN_CLINIC, S.COMPLETED]).exclude(doctor=doctor).first()
    if other and doctor not in referred_doctors(patient):
        raise BookingError(f'{patient.name} already has an appointment with {other.doctor.name} on {other.date:%d %b}. '
                           f'Seeing {doctor.name} as well needs a referral from the doctor.')
    return Appointment.objects.create(
        patient=patient, doctor=doctor, reason=reason,
        kind=Appointment.Kind.WALK_IN, date=today,
    )


@transaction.atomic
def mark_paid(payment, gateway_payment_id):
    """Record a verified payment and move its appointment on. Bookings are paid in Medimo and never come here.

    Safe to call twice: the browser callback and the webhook may both arrive.
    """
    if not Payment.objects.filter(pk=payment.pk, status=Payment.Status.CREATED).update(
            status=Payment.Status.PAID, gateway_payment_id=gateway_payment_id, paid_at=timezone.now()):
        return
    if payment.purpose == Payment.Purpose.LAB:
        LabTest.objects.filter(orders=payment, payment=None).update(payment=payment)
    elif payment.purpose == Payment.Purpose.PHARMACY:
        from .pharmacy import settle  # pharmacy builds on this module
        settle(payment)
    else:
        appointment = Appointment.objects.get(pk=payment.appointment_id)
        if appointment.status in (S.PENDING, S.CANCELLED):
            waiting_room.join(appointment, appointment.status, S.CONFIRMED)  # reception sends them to the nurse


def reschedule(appointment, date, start):
    if appointment.status != S.NEEDS_SLOT:
        raise BookingError('Only paid bookings that lost their slot can be moved.')
    check_slot(date, start)
    try:
        with transaction.atomic():
            appointment.date, appointment.start_time, appointment.status = date, start, S.CONFIRMED
            appointment.save(update_fields=['date', 'start_time', 'status'])
    except IntegrityError:
        raise BookingError('That slot is taken. Please choose another.')


def send_to_nurse(appointment):
    """Reception's button. Walk-ins keep the arrival time and serial number from when they paid."""
    if appointment.date != timezone.localdate():
        raise BookingError(f'This appointment is for {appointment.date:%d %b %Y}, not today.')
    if appointment.serial is None:
        sent = waiting_room.join(appointment, S.CONFIRMED)
    else:
        sent = Appointment.objects.filter(pk=appointment.pk, status=S.CONFIRMED).update(status=S.WAITING)
    if not sent:
        raise BookingError('Only paid patients who are still at reception can be sent to the nurse.')


def back_to_reception(appointment):
    """Undo send_to_nurse, until the nurse has saved a reading.

    Walk-ins keep their place, since they are here. A booked patient may have been sent
    before arriving, so their arrival and serial number are recorded afresh next time.
    """
    reset = {} if appointment.kind == Appointment.Kind.WALK_IN else {'serial': None, 'checked_in_at': None}
    if not Appointment.objects.filter(pk=appointment.pk, status=S.WAITING, vitals=None).update(status=S.CONFIRMED, **reset):
        raise BookingError('The staff nurse has already started with this patient, so they cannot be moved back.')


def cancel_unpaid_walk_in(appointment):
    if not Appointment.objects.filter(
        pk=appointment.pk, kind=Appointment.Kind.WALK_IN, status=S.PENDING
    ).filter(~Q(payments__status=Payment.Status.PAID)).update(status=S.CANCELLED):
        raise BookingError('Only unpaid walk-in visits can be cancelled.')
