"""Slot calendar and the appointment lifecycle."""
from datetime import datetime, time, timedelta

from django.conf import settings
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from . import waiting_room
from .models import Appointment, LabTest, Payment

S = Appointment.Status
FIRST_SLOT, CLOSING = time(9), time(17)
LUNCH_START, LUNCH_END = time(13), time(14)
SLOT_LENGTH = timedelta(minutes=30)
BOOKING_DAYS = 5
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


def bookable_dates(today=None):
    """Today and the next four days, never past this week's Saturday.

    On Sunday this is empty: the clinic is shut and next week is not open yet.
    """
    today = today or timezone.localdate()
    days = [today + timedelta(days=i) for i in range(BOOKING_DAYS)]
    return [d for d in days if d.isocalendar()[:2] == today.isocalendar()[:2] and d.weekday() != SUNDAY]


def slot_has_started(date, start):
    return timezone.make_aware(datetime.combine(date, start)) <= timezone.now()


def availability(doctor, date):
    """[(start time, 'free' | 'taken' | 'past')] for one doctor and day."""
    taken = set(
        Appointment.objects.filter(doctor=doctor, date=date, status__in=Appointment.OCCUPYING)
        .exclude(status=S.PENDING, hold_expires_at__lte=timezone.now())
        .values_list('start_time', flat=True)
    )
    return [
        (t, 'past' if slot_has_started(date, t) else 'taken' if t in taken else 'free')
        for t in slot_times()
    ]


def next_free(doctor):
    """(date, start time) of the first slot a patient could book now, or None."""
    return next(((day, start) for day in bookable_dates() for start, state in availability(doctor, day)
                 if state == 'free'), None)


def check_slot(date, start):
    if date not in bookable_dates():
        raise BookingError('That day is not open for booking.')
    if start not in slot_times():
        raise BookingError('That is not a consultation slot.')
    if slot_has_started(date, start):
        raise BookingError('That slot has already started. Choose a later one.')


def release_expired_holds():
    Appointment.objects.filter(
        kind=Appointment.Kind.ONLINE, status=S.PENDING, hold_expires_at__lte=timezone.now()
    ).update(status=S.EXPIRED)


def hold_slot(patient, doctor, date, start, reason):
    """Reserve a slot while the patient pays. A new hold replaces their previous one."""
    check_slot(date, start)
    release_expired_holds()
    try:
        with transaction.atomic():
            patient.appointments.filter(kind=Appointment.Kind.ONLINE, status=S.PENDING).update(status=S.EXPIRED)
            return Appointment.objects.create(
                patient=patient, doctor=doctor, date=date, start_time=start, reason=reason,
                kind=Appointment.Kind.ONLINE,
                hold_expires_at=timezone.now() + timedelta(minutes=settings.SLOT_HOLD_MINUTES),
            )
    except IntegrityError:
        raise BookingError('Someone just took that slot. Please choose another.')


def create_walk_in(patient, doctor, reason):
    return Appointment.objects.create(
        patient=patient, doctor=doctor, reason=reason,
        kind=Appointment.Kind.WALK_IN, date=timezone.localdate(),
    )


@transaction.atomic
def mark_paid(payment, gateway_payment_id='', received_by=None):
    """Record a verified payment and move its appointment on.

    Safe to call twice: the browser callback and the webhook may both arrive.
    """
    changed = Payment.objects.filter(pk=payment.pk, status=Payment.Status.CREATED).update(
        status=Payment.Status.PAID, gateway_payment_id=gateway_payment_id, paid_at=timezone.now(),
        **({'received_by': received_by} if received_by else {}),
    )
    appointment = Appointment.objects.get(pk=payment.appointment_id)
    if payment.purpose == Payment.Purpose.LAB:
        if changed:
            LabTest.objects.filter(orders=payment, payment=None).update(payment=payment)
        return appointment
    if payment.purpose == Payment.Purpose.PHARMACY:
        from .pharmacy import settle  # pharmacy builds on this module
        if changed:
            settle(payment)
        return appointment
    if not changed or appointment.status not in (S.PENDING, S.EXPIRED, S.CANCELLED):
        return appointment

    if appointment.kind == Appointment.Kind.WALK_IN:
        waiting_room.join(appointment, appointment.status, S.CONFIRMED)  # reception sends them to the nurse
        return appointment

    # Money can arrive after the hold lapsed. Keep the slot if it is still free;
    # otherwise keep the payment and let reception pick a new time.
    lapsed = appointment.status == S.EXPIRED
    if not (lapsed and slot_has_started(appointment.date, appointment.start_time)):
        try:
            with transaction.atomic():
                appointment.status = S.CONFIRMED
                appointment.save(update_fields=['status'])
            return appointment
        except IntegrityError:
            pass
    appointment.status = S.NEEDS_SLOT
    appointment.save(update_fields=['status'])
    return appointment


def reschedule(appointment, date, start):
    if appointment.status != S.NEEDS_SLOT:
        raise BookingError('Only paid bookings that lost their slot can be moved.')
    check_slot(date, start)
    release_expired_holds()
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
