"""When a doctor may open a patient's record.

The patient gives the doctor their ID, and it opens the record while they have an open visit in the clinic.
After that, the doctor gives the administrator a reason, and approval opens it for that doctor for an hour.
"""
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from .models import Appointment, RecordRequest

S = Appointment.Status


def in_clinic(patient):
    return patient.appointments.filter(
        Q(status__in=[S.DOCTOR, S.LAB]) | Q(status=S.WAITING, date=timezone.localdate())).exists()


def approval(doctor, patient):
    """The approval this doctor is using now, if any."""
    return RecordRequest.objects.filter(
        doctor=doctor, patient=patient, approved=True, decided_at__gt=timezone.now() - RecordRequest.OPEN_FOR).last()


def may_open(doctor, patient):
    return in_clinic(patient) or approval(doctor, patient) is not None


def ask_administrator(doctor, patient, reason):
    """Returns False if this doctor is already waiting for an answer about this patient."""
    try:
        with transaction.atomic():
            RecordRequest.objects.create(doctor=doctor, patient=patient, reason=reason)
    except IntegrityError:
        return False
    return True


def decide(pk, administrator, approved):
    """Returns False if it was already answered."""
    return bool(RecordRequest.objects.filter(pk=pk, approved=None).update(
        approved=approved, decided_by=administrator, decided_at=timezone.now()))
