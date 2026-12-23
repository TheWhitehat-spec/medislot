"""Lab tests are billed per visit: everything unpaid is paid together."""
from datetime import timedelta
from itertools import groupby

from django.db import transaction
from django.utils import timezone

from .booking import BookingError
from .models import LabTest, Payment

# A Razorpay order older than this is replaced by a new one.
ORDER_LIFETIME = timedelta(minutes=15)
# Tests cannot be cancelled while someone may still be paying for them.
PAYING_WINDOW = timedelta(minutes=30)


def unpaid(**filters):
    return LabTest.objects.filter(place=LabTest.Place.CLINIC, price__gt=0, payment=None, **filters)


def total(tests):
    return sum(t.price for t in tests)


def by_visit(tests):
    """[(visit, its tests)] for a query of lab tests."""
    tests = tests.select_related('appointment__patient', 'appointment__doctor').order_by('appointment_id', 'id')
    groups = [list(group) for _, group in groupby(tests, key=lambda t: t.appointment_id)]
    return [(group[0].appointment, group) for group in groups]


def bills_due(**filters):
    """[{visit, tests, total}] for every visit with unpaid tests."""
    return [{'visit': visit, 'tests': tests, 'total': total(tests)} for visit, tests in by_visit(unpaid(**filters))]


def amount_due(appointment):
    return total(unpaid(appointment=appointment))


def attach(payment):
    payment.lab_tests.set(unpaid(appointment=payment.appointment_id))


def lines(payment):
    return [(t.name, f'₹{t.price}') for t in payment.lab_tests.all()]


def is_current(payment):
    """False once tests were added, cancelled or paid another way, or the order is old."""
    ids = set(unpaid(appointment=payment.appointment_id).values_list('pk', flat=True))
    return (payment.created_at > timezone.now() - ORDER_LIFETIME
            and ids == set(payment.lab_tests.values_list('pk', flat=True)))


@transaction.atomic
def take_cash(appointment, expected_total, received_by):
    tests = list(unpaid(appointment=appointment))
    if not tests:
        raise BookingError('There are no unpaid lab tests for this visit.')
    if str(total(tests)) != expected_total:
        raise BookingError('The lab tests have just changed. Check the new total and try again.')
    payment = Payment.objects.create(
        appointment=appointment, purpose=Payment.Purpose.LAB, method=Payment.Method.CASH, status=Payment.Status.PAID,
        amount=total(tests), received_by=received_by, paid_at=timezone.now())
    payment.lab_tests.set(tests)
    # Rolls everything back if another payment settled one of these a moment ago.
    if LabTest.objects.filter(pk__in=[t.pk for t in tests], payment=None).update(payment=payment) != len(tests):
        raise BookingError('These lab tests have just been paid.')


def _untouched(tests):
    """IDs of those `tests` that are not paid for, being paid for, reported or printed."""
    tests = tests.filter(payment=None, result_at=None, printed_at=None)
    paying = Payment.objects.filter(
        purpose=Payment.Purpose.LAB, status=Payment.Status.CREATED, created_at__gt=timezone.now() - PAYING_WINDOW)
    return list(tests.exclude(orders__in=paying).values_list('pk', flat=True))


def cancel(tests):
    """Delete those of `tests` that nobody has acted on. Returns how many."""
    ids = _untouched(tests)
    LabTest.objects.filter(pk__in=ids, payment=None).delete()
    return len(ids)


def decline(tests):
    """The patient will not do these here. The doctor decides again: outside lab, or cancel."""
    return LabTest.objects.filter(pk__in=_untouched(tests), payment=None).update(place='')
