"""The pharmacy counter: price a prescription, take payment, hand over medicines."""
from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal

from django.db import transaction
from django.utils import timezone

from .booking import BookingError
from .models import Payment, PharmacyOrder, Prescription

PS = PharmacyOrder.Status
ORDER_LIFETIME = timedelta(minutes=15)


def _move(order, from_statuses, to_status, **fields):
    moved = PharmacyOrder.objects.filter(pk=order.pk, status__in=from_statuses).update(status=to_status, **fields)
    if not moved:
        raise BookingError('This prescription has moved on. Check its current status.')
    order.refresh_from_db()


def confirm_id(order, uid):
    if uid.strip().upper() != order.appointment.patient.uid:
        raise BookingError('That ID does not match this patient. Check the card.')
    _move(order, [PS.NEW], PS.OPEN)


def last_price(medicine, dosage):
    """What this medicine was sold for last time, to save typing it again."""
    sold = Prescription.objects.filter(
        medicine__iexact=medicine, dosage__iexact=dosage, quantity__gt=0,
        record__appointment__pharmacy_order__status__in=[PS.PAID, PS.DONE]).order_by('-id').first()
    return sold and sold.unit_price


@transaction.atomic
def make_bill(order, formset):
    formset.save()
    exact = sum((m.line_total for m in order.medicines), Decimal(0))
    total = int(exact.quantize(Decimal(1), rounding=ROUND_HALF_UP))
    if total < 1:
        raise BookingError('The bill is empty. If the patient is not buying here, choose "Not buying here".')
    _move(order, [PS.OPEN, PS.BILLED], PS.BILLED, total=total)


@transaction.atomic
def take_cash(order, expected_total, received_by):
    payment = Payment.objects.create(
        appointment=order.appointment, purpose=Payment.Purpose.PHARMACY, method=Payment.Method.CASH,
        status=Payment.Status.PAID, amount=order.total or 0, received_by=received_by, paid_at=timezone.now())
    if str(order.total) != expected_total or not settle(payment):
        raise BookingError('This bill has changed or is already paid. Check it and try again.')
    order.refresh_from_db()


def settle(payment):
    """Mark the bill paid, if the amount is still what the bill says."""
    return PharmacyOrder.objects.filter(
        appointment=payment.appointment_id, status=PS.BILLED, total=payment.amount,
    ).update(status=PS.PAID, payment=payment)


def hand_over(order):
    _move(order, [PS.PAID], PS.DONE, finished_at=timezone.now())


def decline(order):
    _move(order, [PS.NEW, PS.OPEN, PS.BILLED], PS.DECLINED, finished_at=timezone.now())


# The same interface as lab_billing, used by payments.start_bill_payment.

def amount_due(appointment):
    order = PharmacyOrder.objects.filter(appointment=appointment, status=PS.BILLED).first()
    return order.total if order else 0


def attach(payment):
    pass


def lines(payment):
    rows, exact = [], Decimal(0)
    for m in Prescription.objects.filter(record__appointment=payment.appointment_id, quantity__gt=0).order_by('id'):
        rows.append((f'{m.medicine} {m.dosage}', f'{m.quantity} × ₹{m.unit_price} = ₹{m.line_total}'))
        exact += m.line_total
    if exact != payment.amount:
        rows.append(('Rounding', f'₹{payment.amount - exact:+.2f}'.replace('₹+', '+₹').replace('₹-', '-₹')))
    return rows


def is_current(payment):
    return (payment.created_at > timezone.now() - ORDER_LIFETIME
            and amount_due(payment.appointment_id) == payment.amount)
