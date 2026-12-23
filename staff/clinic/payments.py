"""Razorpay: create orders and verify signatures.

With no keys and DEBUG on, a simulated gateway stands in. It signs with a local
secret and goes through the same verification code as a real payment.
"""
import hashlib
import hmac
import secrets

import requests
from django.conf import settings

from . import booking, lab_billing, pharmacy
from .models import Appointment, Payment

ORDERS_URL = 'https://api.razorpay.com/v1/orders'
SIMULATED_SECRET = 'simulated-gateway'


class GatewayError(Exception):
    """Message is safe to show to the user."""


def is_simulated():
    return settings.DEBUG and not (settings.RAZORPAY_KEY_ID or settings.RAZORPAY_KEY_SECRET)


def _hmac(secret, body):
    return hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def _matches(secret, body, signature):
    return bool(secret) and hmac.compare_digest(_hmac(secret, body).encode(), (signature or '').encode())


def sign(order_id, payment_id):
    secret = SIMULATED_SECRET if is_simulated() else settings.RAZORPAY_KEY_SECRET
    return _hmac(secret, f'{order_id}|{payment_id}'.encode())


def signature_is_valid(order_id, payment_id, signature):
    secret = SIMULATED_SECRET if is_simulated() else settings.RAZORPAY_KEY_SECRET
    return bool(payment_id) and _matches(secret, f'{order_id}|{payment_id}'.encode(), signature)


def webhook_is_valid(body, signature):
    return _matches(settings.RAZORPAY_WEBHOOK_SECRET, body, signature)


def _create_order(amount, receipt):
    if is_simulated():
        return f'order_sim_{secrets.token_hex(8)}'
    if not (settings.RAZORPAY_KEY_ID and settings.RAZORPAY_KEY_SECRET):
        raise GatewayError('Online payment is not set up yet. Please contact the clinic.')
    try:
        response = requests.post(
            ORDERS_URL,
            auth=(settings.RAZORPAY_KEY_ID, settings.RAZORPAY_KEY_SECRET),
            json={'amount': amount * 100, 'currency': 'INR', 'receipt': receipt, 'payment_capture': 1},
            timeout=15,
        )
        response.raise_for_status()
        return response.json()['id']
    except (requests.RequestException, KeyError, ValueError) as exc:
        raise GatewayError('We could not reach the payment service. Please try again.') from exc


def find_captured(payment):
    """Ask Razorpay whether this order was paid. Returns the payment ID or None."""
    if is_simulated():
        return None
    try:
        response = requests.get(
            f'{ORDERS_URL}/{payment.order_id}/payments',
            auth=(settings.RAZORPAY_KEY_ID, settings.RAZORPAY_KEY_SECRET), timeout=15)
        response.raise_for_status()
        items = response.json()['items']
    except (requests.RequestException, KeyError, ValueError) as exc:
        raise GatewayError('We could not reach the payment service. Please try again.') from exc
    for item in items:
        if (item.get('status'), item.get('amount'), item.get('currency')) == ('captured', payment.amount * 100, 'INR'):
            return item['id']
    return None


def start_payment(appointment, method, received_by=None):
    """Return the open Razorpay payment for this appointment, creating it if needed."""
    if appointment.status != Appointment.Status.PENDING:
        raise GatewayError('This appointment is not awaiting payment.')
    existing = appointment.payments.filter(
        purpose=Payment.Purpose.CONSULTATION, method=method, status=Payment.Status.CREATED).first()
    if existing:
        return existing
    order_id = _create_order(settings.CONSULTATION_FEE, f'appt-{appointment.pk}')
    return Payment.objects.create(
        appointment=appointment, method=method, amount=settings.CONSULTATION_FEE, order_id=order_id,
        received_by=received_by,
    )


BILLING = {Payment.Purpose.LAB: lab_billing, Payment.Purpose.PHARMACY: pharmacy}


def start_bill_payment(appointment, purpose, method, received_by=None):
    """Return a Razorpay payment for this visit's lab or pharmacy bill."""
    billing = BILLING[purpose]
    amount = billing.amount_due(appointment)
    if not amount:
        raise GatewayError('There is nothing to pay on this bill.')
    for payment in open_payments(appointment, purpose).filter(method=method):
        if billing.is_current(payment):
            return payment
    payment = Payment.objects.create(
        appointment=appointment, purpose=purpose, method=method, amount=amount,
        order_id=_create_order(amount, f'{purpose}-{appointment.pk}'), received_by=received_by)
    if purpose == Payment.Purpose.LAB:
        lab_billing.attach(payment)
    return payment


def open_payments(appointment, purpose):
    return appointment.payments.filter(
        purpose=purpose, status=Payment.Status.CREATED, order_id__isnull=False).order_by('-id')


def reconcile(payment):
    """Pick up a payment that succeeded but whose reply never reached us."""
    if payment.status == Payment.Status.PAID:
        return True
    payment_id = find_captured(payment)
    if payment_id:
        booking.mark_paid(payment, payment_id)
    return bool(payment_id)


def already_paid(appointment, purpose):
    """Before taking cash: did an earlier Razorpay attempt actually go through?"""
    try:
        return any(reconcile(p) for p in open_payments(appointment, purpose))
    except GatewayError:
        return False
