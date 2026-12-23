"""What a payment receipt says. static/clinic/receipt.js draws it as an image."""
from django.conf import settings
from django.utils import timezone

from .models import Appointment, Payment
from .payments import BILLING


def _stamp(moment):
    return f'{moment:%d %b %Y, %I:%M %p}'


def receipt_content(payment):
    visit, patient = payment.appointment, payment.appointment.patient
    if visit.status == Appointment.Status.NEEDS_SLOT:
        when = 'New time to be given by reception'
    elif visit.start_time:
        when = f'{visit.date:%d %b %Y}, {visit.start_time:%I:%M %p}'
    else:
        when = f'{visit.date:%d %b %Y} (walk-in)'
    rows = [
        ['Receipt number', payment.receipt_no],
        ['Paid on', _stamp(timezone.localtime(payment.paid_at))],
        ['Patient', patient.name],
        ['Patient ID', patient.uid],
        ['Doctor', f'{visit.doctor.name}, {visit.doctor.specialty}'],
        ['Appointment', when],
        ['Payment method', payment.get_method_display()],
    ]
    consultation = payment.purpose == Payment.Purpose.CONSULTATION
    if not consultation:
        # Lab and pharmacy staff see these too, so they carry no doctor or medical detail beyond the items.
        rows[4:6] = [['Bill for', payment.get_purpose_display()], ['Visit', f'{visit.date:%d %b %Y}']]
        rows += [list(line) for line in BILLING[payment.purpose].lines(payment)]
    if payment.gateway_payment_id:
        rows.append(['Razorpay payment ID', payment.gateway_payment_id])
    return {
        'clinic': settings.CLINIC_NAME,
        'amount': f'\u20b9{payment.amount}',
        'rows': rows,
        'note': 'The advance booking fee is non-refundable.' if visit.kind == Appointment.Kind.ONLINE and consultation else '',
        'filename': f'receipt-{payment.receipt_no}.png',
    }
