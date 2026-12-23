"""Joining the waiting room, and who the doctor sees next."""
from datetime import datetime, timedelta

from django.db import IntegrityError, transaction
from django.db.models import Max
from django.utils import timezone

from .models import Appointment

# A booked patient goes ahead of walk-ins who came up to this long before them.
BOOKED_HEAD_START = timedelta(minutes=5)


def join(appointment, from_status, to_status=Appointment.Status.WAITING):
    """Record the patient's arrival, give them the next serial number and move the visit on.

    Booked patients and walk-ins have separate series, per doctor and day.
    Returns False if the visit was no longer in `from_status`.
    """
    series = Appointment.objects.filter(
        doctor=appointment.doctor_id, date=appointment.date, kind=appointment.kind)
    for _ in range(10):
        serial = (series.aggregate(last=Max('serial'))['last'] or 0) + 1
        try:
            with transaction.atomic():
                joined = Appointment.objects.filter(pk=appointment.pk, status=from_status).update(
                    status=to_status, checked_in_at=timezone.now(), serial=serial)
        except IntegrityError:
            continue  # another desk took this number at the same moment
        if joined:
            appointment.refresh_from_db()
        return bool(joined)
    raise RuntimeError('Could not assign a serial number.')


def queue_key(appointment):
    """Sort key for one doctor's waiting room; the smallest key is seen first.

    Walk-ins count from arrival. Booked patients count from their slot, or from
    arrival if they are late, minus the head start. Ties go to the booking.
    """
    arrived = appointment.checked_in_at
    if appointment.kind == Appointment.Kind.WALK_IN:
        return arrived, 1, appointment.pk or 0
    slot = timezone.make_aware(datetime.combine(appointment.date, appointment.start_time))
    return max(arrived, slot) - BOOKED_HEAD_START, 0, appointment.pk or 0


def order_queue(appointments):
    return sorted(appointments, key=queue_key)
