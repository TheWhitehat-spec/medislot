"""Moves a visit between the nurse, the doctor, the lab and closing.

Every move is a conditional update on the current status, so a double click or two
people acting at once cannot move a visit twice or skip a stage.
"""
from django.db import transaction
from django.utils import timezone

from . import lab_billing
from .allergies import clashes
from .booking import BookingError
from .models import Appointment, Doctor, LabTest, MedicalRecord, PharmacyOrder, Vitals

S = Appointment.Status
Place = LabTest.Place


def _move(visit, from_status, to_status, **fields):
    moved = Appointment.objects.filter(pk=visit.pk, status=from_status).update(status=to_status, **fields)
    if moved:
        visit.status = to_status
        if from_status == S.DOCTOR and not Appointment.objects.filter(doctor=visit.doctor_id, status=S.DOCTOR).exists():
            Doctor.objects.filter(pk=visit.doctor_id).update(held_on=None)  # nobody left inside: light back to green
    return bool(moved)


def forward_to_doctor(visit):
    if not Vitals.objects.filter(appointment=visit).exists():
        raise BookingError('Save the vital checks before forwarding the patient.')
    if not _move(visit, S.WAITING, S.DOCTOR):
        raise BookingError('This patient has already been forwarded.')


@transaction.atomic
def send_to_lab(visit):
    tests = visit.lab_tests.filter(place='')
    if not tests:
        raise BookingError('Add at least one test before sending the patient to the lab.')
    missing = [t.name for t in tests if not t.offered_here]
    if missing:
        raise BookingError(f"Our lab does not do: {', '.join(missing)}. Cancel it here, or print the list for an outside lab.")
    if not _move(visit, S.DOCTOR, S.LAB):
        raise BookingError('This patient is not with you at the moment.')
    tests.update(place=Place.CLINIC)


def print_for_outside(visit):
    if not visit.lab_tests.filter(place='').update(place=Place.OUTSIDE):
        raise BookingError('Add at least one test before printing the list.')


def pending_lab_tests(visit):
    return visit.lab_tests.filter(place=Place.CLINIC, result_at=None)


@transaction.atomic
def return_from_lab(visit, technician):
    """Release every report to the doctor together."""
    tests = pending_lab_tests(visit)
    if any(not t.is_settled for t in tests):
        raise BookingError('The tests are not paid for yet.')
    if any(not t.result for t in tests):
        raise BookingError('Enter a result for every test first.')
    if not _move(visit, S.LAB, S.DOCTOR):
        raise BookingError('This file is not at the lab.')
    tests.update(result_at=timezone.now(), result_by=technician)


@transaction.atomic
def decline_lab(visit):
    if not lab_billing.decline(pending_lab_tests(visit)):
        raise BookingError('These tests are paid for, or a payment is in progress. If it is not paid, try again in 30 minutes.')
    if not pending_lab_tests(visit).exists():
        _move(visit, S.LAB, S.DOCTOR)


@transaction.atomic
def close(visit, confirmed=()):
    """Close the appointment. Returns True if a prescription went to the pharmacy.

    `confirmed` names the medicines the doctor wants despite the patient's allergy list.
    """
    record = MedicalRecord.objects.filter(appointment=visit).first()
    unconfirmed = [c for c in clashes(record) if c['name'] not in confirmed] if record else []
    if unconfirmed:
        raise BookingError(f"{', '.join(c['name'] for c in unconfirmed)} may match this patient's allergies ({visit.patient.allergies}). "
                           'Change the prescription, or tick the box above the buttons to confirm it.')
    if visit.lab_tests.filter(place='').exists():
        raise BookingError('Decide where the lab tests will be done: send them to our lab, or print the list.')
    if not _move(visit, S.DOCTOR, S.COMPLETED, closed_at=timezone.now()):
        if visit.status == S.LAB:
            raise BookingError('The lab has not sent the reports yet, so this appointment cannot be closed.')
        raise BookingError('This appointment cannot be closed now.')
    if record and record.prescriptions.exists():
        order, _ = PharmacyOrder.objects.get_or_create(appointment=visit)
        return order.status in PharmacyOrder.ACTIVE
    return False


@transaction.atomic
def reopen(visit):
    """Same-day correction. Medicines stay locked if the pharmacy has already started."""
    if not visit.closed_at or timezone.localdate(visit.closed_at) != timezone.localdate():
        raise BookingError('Only appointments closed today can be reopened.')
    if not _move(visit, S.COMPLETED, S.DOCTOR, closed_at=None):
        raise BookingError('This appointment is not closed.')
    PharmacyOrder.objects.filter(appointment=visit, status=PharmacyOrder.Status.NEW).delete()
