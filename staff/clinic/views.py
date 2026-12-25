import json
import secrets
from functools import wraps

from django.conf import settings
from django.contrib import messages
from django.contrib.auth.decorators import login_required
from django.contrib.auth.views import LoginView
from django.core.exceptions import PermissionDenied
from django.db import transaction
from django.db.models import Q
from django.http import Http404, HttpResponse, HttpResponseBadRequest
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import reverse
from django.utils import timezone
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET, require_POST, require_http_methods

from . import booking, lab_billing, payments
from .access import at_counter, staff_only
from .forms import SlotForm, StaffLoginForm, VisitForm, WalkInForm
from .medimo import PATIENT_MARK
from .models import Appointment, Doctor, LabTest, Patient, Payment, User
from .receipts import receipt_content
from .records import build_record
from .waiting_room import join

S = Appointment.Status
Purpose = Payment.Purpose
DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'


def patient_required(view):
    @wraps(view)
    @never_cache
    def wrapped(request, *args, **kwargs):
        if not request.user.is_authenticated:
            # Medimo knows whether they are signed in, and sends them straight back if so.
            return redirect(f'{settings.MEDIMO_URL}/patient/records' if settings.MEDIMO_URL else 'staff_login')
        patient = Patient.objects.filter(user=request.user).first()
        if not patient:
            raise PermissionDenied
        return view(request, patient, *args, **kwargs)
    return wrapped


reception_required = staff_only(User.Role.RECEPTION)


# Accounts

class StaffLogin(LoginView):
    template_name = 'clinic/login.html'
    authentication_form = StaffLoginForm

    def dispatch(self, request, *args, **kwargs):
        # Always home, never ?next=: a page this role may not open would send them back here forever.
        if request.user.is_authenticated:
            return redirect('start')
        return super().dispatch(request, *args, **kwargs)

    def form_valid(self, form):
        response = super().form_valid(form)
        response.delete_cookie(PATIENT_MARK)  # signing out of Medimo must not sign this person out
        return response


HOME = {
    User.Role.PATIENT: 'my_visits', User.Role.RECEPTION: 'reception', User.Role.NURSE: 'nurse_room',
    User.Role.DOCTOR: 'doctor_room', User.Role.LAB: 'lab_queue', User.Role.PHARMACY: 'pharmacy_queue',
    User.Role.ADMIN: 'overview',
}


@never_cache
@login_required(login_url='staff_login')
def start(request):
    """Everyone's own first page after signing in."""
    return redirect(HOME[request.user.role])


@never_cache
def home(request):
    if settings.MEDIMO_URL and not request.user.is_authenticated:
        return redirect(settings.MEDIMO_URL)
    return redirect('start')


@never_cache
@require_GET
def board(request):
    """The screen at the gate. Open to everyone, and names no patients."""
    sign, doctors = booking.notice_board()
    return render(request, 'clinic/board.html', {'sign': sign, 'doctors': doctors, 'today': timezone.localdate()})


# Patient

@patient_required
def my_visits(request, patient):
    visits = patient.appointments.exclude(status=S.CANCELLED).select_related(
        'doctor', 'pharmacy_order').prefetch_related('lab_tests')
    return render(request, 'clinic/my_visits.html', {
        'patient': patient, 'referred': booking.referred_doctors(patient), 'visits': [(v, next_steps(v)) for v in visits]})


def next_steps(visit):
    """What the patient should do now. Names no tests or medicines."""
    tests, steps = visit.lab_tests.all(), []
    room = f"{visit.doctor.name}'s room"
    if visit.status == S.CONFIRMED and visit.date == timezone.localdate():
        steps.append(f'Your serial number is {visit.token}. Please wait at reception.' if visit.token
                     else 'Go to reception when you arrive.')
    elif visit.status == S.WAITING:
        steps.append(f'Your serial number is {visit.token}. The staff nurse will call you.')
    elif visit.status == S.DOCTOR:
        reports = any(t.result_at for t in tests)
        steps.append(f'Your lab reports are ready. Please go back to {room}.' if reports else f'Please go to {room}.')
    elif visit.status == S.LAB:
        due = lab_billing.amount_due(visit)
        steps.append(f'Please go to the lab. ₹{due} to pay there, or under Bills.' if due
                     else 'The lab is working on your tests.')
    if any(t.place == LabTest.Place.OUTSIDE and not t.printed_at for t in tests):
        steps.append('Collect your lab test list from the staff nurse. Bring your patient card.')
    order = getattr(visit, 'pharmacy_order', None)
    if order and order.status in order.ACTIVE:
        steps.append('Your prescription is at the clinic pharmacy. Show your patient card there.')
    return steps


@patient_required
@require_GET
def bills(request, patient):
    return render(request, 'clinic/bills.html', {
        'lab_due': lab_billing.bills_due(appointment__patient=patient),
        'due': patient.appointments.filter(status=S.PENDING).select_related('doctor'),
        'paid': Payment.objects.filter(appointment__patient=patient, status=Payment.Status.PAID).select_related(
            'appointment__doctor').prefetch_related('lab_tests').order_by('-paid_at', '-pk'),
    })


@patient_required
@require_GET
def my_record(request, patient):
    return _record_response(patient)


def _record_response(patient):
    response = HttpResponse(build_record(patient), content_type=DOCX)
    response['Content-Disposition'] = f'attachment; filename="medical-record-{patient.uid}.docx"'
    return response


@login_required
@never_cache
@require_GET
def receipt(request, pk):
    """For the patient, the counter that took the money, or the administrator. Only exists once paid."""
    payment = get_object_or_404(
        Payment.objects.select_related('appointment__patient', 'appointment__doctor'),
        pk=pk, status=Payment.Status.PAID)
    if at_counter(request.user, payment.purpose):
        back = _counter_url(payment.appointment, payment.purpose)
    elif request.user.role == User.Role.ADMIN:
        back = reverse('overview')
    elif payment.appointment.patient.user_id == request.user.pk:
        back = reverse('bills')
    else:
        raise Http404
    return render(request, 'clinic/receipt.html', {'receipt': receipt_content(payment), 'back': back})


# Payments, shared by patients and the three counters

def _may_pay(user, appointment, purpose):
    if at_counter(user, purpose):
        return purpose != Purpose.CONSULTATION or appointment.kind == Appointment.Kind.WALK_IN
    # Patients pay for bookings in Medimo, and for walk-ins and medicines at the counter.
    return purpose == Purpose.LAB and appointment.patient.user_id == user.pk


def _counter_url(appointment, purpose):
    if purpose == Purpose.CONSULTATION:
        return reverse('patient', args=[appointment.patient.uid])
    return reverse('lab_file' if purpose == Purpose.LAB else 'pharmacy_file', args=[appointment.pk])


def _after_payment(request, appointment, purpose):
    return redirect(_counter_url(appointment, purpose) if at_counter(request.user, purpose) else 'bills')


def _payment_or_404(request, pk):
    payment = get_object_or_404(Payment.objects.select_related('appointment__patient', 'appointment__doctor'),
                                pk=pk, order_id__isnull=False)
    if not _may_pay(request.user, payment.appointment, payment.purpose):
        raise Http404
    return payment


@login_required
@never_cache
def start_payment(request, pk, purpose=Purpose.CONSULTATION):
    """Open a Razorpay order. Counters choose UPI or card with ?method=."""
    appointment = get_object_or_404(Appointment.objects.select_related('patient'), pk=pk)
    if purpose not in Purpose.values or not _may_pay(request.user, appointment, purpose):
        raise Http404
    method, taken_by = Payment.Method.ONLINE, None
    if at_counter(request.user, purpose):
        taken_by = request.user
        method = Payment.Method.CARD if request.GET.get('method') == Payment.Method.CARD else Payment.Method.UPI
    try:
        # An earlier order may have been paid without us hearing. Never charge twice for it.
        for earlier in payments.open_payments(appointment, purpose):
            if payments.reconcile(earlier):
                return redirect('pay', earlier.pk)
        if purpose == Purpose.CONSULTATION:
            payment = payments.start_payment(appointment, method, taken_by)
        else:
            payment = payments.start_bill_payment(appointment, purpose, method, taken_by)
    except payments.GatewayError as exc:
        messages.error(request, str(exc))
        return _after_payment(request, appointment, purpose)
    return redirect('pay', payment.pk)


BILL_PAID = {
    Purpose.LAB: ('You can do the tests now.', 'The lab can now do your tests.'),
    Purpose.PHARMACY: ('Hand over the medicines.', ''),
}
CHECKOUT_METHODS = ['upi', 'card', 'netbanking', 'wallet', 'emi', 'paylater']


@login_required
@never_cache
def pay(request, pk):
    payment = _payment_or_404(request, pk)
    if 'returned' in request.GET:
        return _check_with_razorpay(request, payment)
    appointment, purpose = payment.appointment, payment.purpose
    at_desk = at_counter(request.user, purpose)
    bill = payments.BILLING.get(purpose)
    if bill:
        if payment.status == Payment.Status.PAID:
            messages.success(request, f'Payment verified. {BILL_PAID[purpose][0 if at_desk else 1]}')
            return _after_payment(request, appointment, purpose)
        if not bill.is_current(payment):
            return redirect(f"{reverse('start_bill_payment', args=[appointment.pk, purpose])}?method={payment.method}")
    elif appointment.status != S.PENDING:
        if appointment.token:
            messages.success(request, f'Payment verified. Serial number {appointment.token}. Click Send to nurse when they can go in.')
        return _after_payment(request, appointment, purpose)
    if 'failed' in request.GET:
        messages.error(request, 'The payment did not go through, so nothing is confirmed yet. You can try again below.')
    checkout = {
        'key': settings.RAZORPAY_KEY_ID, 'order_id': payment.order_id, 'amount': payment.amount * 100,
        'currency': 'INR', 'name': settings.CLINIC_NAME,
        # Test and medicine names are medical details, so Razorpay is only told the kind of bill.
        'description': payment.get_purpose_display() if bill else f'Consultation with {appointment.doctor.name}',
        # Bank and OTP pages open in this tab, then return here. Popups are often blocked.
        'callback_url': request.build_absolute_uri(reverse('payment_callback', args=[payment.pk])),
        'redirect': True,
        'prefill': {'name': appointment.patient.name, 'contact': f'+91{appointment.patient.phone}'},
    }
    if at_desk:
        checkout['method'] = {name: name == payment.method for name in CHECKOUT_METHODS}
    return render(request, 'clinic/pay.html', {
        'lines': bill.lines(payment) if bill else None,
        'payment': payment, 'appointment': appointment, 'checkout': checkout,
        'simulated': payments.is_simulated(), 'at_desk': at_desk,
        'back': _counter_url(appointment, purpose) if at_desk else reverse('bills'),
    })


def _check_with_razorpay(request, payment):
    """Ask Razorpay itself whether this was paid, then show the outcome on the pay page."""
    try:
        if not payments.reconcile(payment):
            messages.warning(request, 'Razorpay has not received this payment. If you did pay, wait a minute and check again.')
    except payments.GatewayError as exc:
        messages.error(request, str(exc))
    return redirect('pay', payment.pk)


def _settle(payment, payment_id, signature):
    """Confirm a payment if its signature is genuine, then show the outcome on the pay page."""
    if payments.signature_is_valid(payment.order_id, payment_id, signature):
        booking.mark_paid(payment, payment_id)
        return redirect('pay', payment.pk)
    return redirect(f"{reverse('pay', args=[payment.pk])}?failed=1")


@csrf_exempt
@require_http_methods(['GET', 'POST'])
def payment_callback(request, pk):
    """Razorpay sends the browser here after the bank page.

    It is a cross-site POST, so there is no session or CSRF token. The signature is
    what proves it is genuine, checked against the order ID in our own database.
    A browser can also arrive without that reply (a GET, such as a reload), even though
    the money was taken. The pay page then asks Razorpay.
    """
    payment = get_object_or_404(Payment, pk=pk, order_id__isnull=False)
    if request.method == 'GET':
        return redirect(f"{reverse('pay', args=[payment.pk])}?returned=1")
    return _settle(payment, request.POST.get('razorpay_payment_id', ''), request.POST.get('razorpay_signature', ''))


@login_required
@require_POST
def check_payment(request, pk):
    return _check_with_razorpay(request, _payment_or_404(request, pk))


@login_required
@require_POST
def simulate_payment(request, pk):
    if not payments.is_simulated():
        raise Http404
    payment = _payment_or_404(request, pk)
    payment_id = f'pay_sim_{secrets.token_hex(8)}'
    signature = 'bad-signature' if request.POST.get('outcome') == 'fail' else payments.sign(payment.order_id, payment_id)
    return _settle(payment, payment_id, signature)


@csrf_exempt
@require_POST
def razorpay_webhook(request):
    if not payments.webhook_is_valid(request.body, request.headers.get('X-Razorpay-Signature')):
        return HttpResponseBadRequest('invalid signature')
    try:
        event = json.loads(request.body)
        if event['event'] != 'payment.captured':
            return HttpResponse('ignored')
        entity = event['payload']['payment']['entity']
        order_id, payment_id = entity['order_id'], entity['id']
        amount, currency = entity['amount'], entity['currency']
    except (ValueError, KeyError, TypeError):
        return HttpResponseBadRequest('unexpected payload')
    payment = Payment.objects.filter(order_id=order_id).first() if order_id else None
    if payment and (amount, currency) == (payment.amount * 100, 'INR'):
        booking.mark_paid(payment, payment_id)
    return HttpResponse('ok')


# Reception

@reception_required
def reception(request):
    query = request.GET.get('q', '').strip()
    results = None
    if query:
        exact = Patient.objects.filter(uid=query.upper()).first()
        if exact:
            return redirect('patient', exact.uid)
        results = Patient.objects.filter(Q(phone=query) | Q(name__icontains=query)).order_by('name')[:30]

    today = timezone.localdate()
    visits = Appointment.objects.select_related('patient', 'doctor', 'vitals').order_by('id')
    paid = visits.filter(status__in=[S.CONFIRMED, *Appointment.IN_CLINIC, S.COMPLETED])  # listed all day, with where they are
    return render(request, 'clinic/reception.html', {
        'sign': booking.notice_board()[0], 'query': query, 'results': results, 'doctors': Doctor.objects.filter(active=True), 'today': today,
        'walk_ins': paid.filter(date=today, kind=Appointment.Kind.WALK_IN),
        'online': paid.filter(date__gte=today, kind=Appointment.Kind.ONLINE).order_by('date', 'start_time', 'doctor'),
        'unpaid': visits.filter(date=today, status=S.PENDING, kind=Appointment.Kind.WALK_IN),
        'needs_slot': visits.filter(status=S.NEEDS_SLOT),
    })


@reception_required
def walk_in(request):
    form = WalkInForm(request.POST or None)
    duplicates = []
    if request.method == 'POST' and form.is_valid():
        d = form.cleaned_data
        duplicates = Patient.objects.filter(phone=d['phone'], dob=d['dob'])
        if not duplicates or request.POST.get('confirm_new'):
            try:
                with transaction.atomic():
                    patient = Patient.objects.create(name=d['name'], dob=d['dob'], phone=d['phone'])
                    booking.create_walk_in(patient, d['doctor'], d['reason'])
                messages.success(request, f'Patient ID {patient.uid} created. Take the payment to add them to the queue.')
                return redirect('patient', patient.uid)
            except booking.BookingError as exc:
                form.add_error('doctor', str(exc))
    return render(request, 'clinic/walk_in.html', {'form': form, 'duplicates': duplicates})


@reception_required
def patient_detail(request, uid):
    patient = get_object_or_404(Patient, uid=uid)
    form = VisitForm(request.POST or None)
    if request.method == 'POST' and form.is_valid():
        try:
            booking.create_walk_in(patient, form.cleaned_data['doctor'], form.cleaned_data['reason'])
            messages.success(request, 'Visit added. Take the payment to add them to the queue.')
            return redirect('patient', uid)
        except booking.BookingError as exc:
            form.add_error('doctor', str(exc))
    visits = patient.appointments.exclude(status=S.CANCELLED).select_related(
        'doctor', 'vitals').prefetch_related('payments')
    return render(request, 'clinic/patient.html', {
        'patient': patient, 'visits': visits, 'form': form, 'today': timezone.localdate(),
        'days': booking.online_dates(), 'referred': booking.referred_doctors(patient), 'times': booking.slot_times(),
    })


@reception_required
@require_GET
def patient_card(request, uid):
    return render(request, 'clinic/card.html', {'patient': get_object_or_404(Patient, uid=uid)})


@reception_required
@require_GET
def patient_record(request, uid):
    return _record_response(get_object_or_404(Patient, uid=uid))


@reception_required
@require_POST
def visit_action(request, pk, action):
    appointment = get_object_or_404(Appointment.objects.select_related('patient'), pk=pk)
    try:
        if action == 'send-to-nurse':
            booking.send_to_nurse(appointment)
            messages.success(request, f'{appointment.patient.name} is sent to the staff nurse. Serial number {appointment.token}.')
        elif action == 'back-to-reception':
            booking.back_to_reception(appointment)
            messages.success(request, f'{appointment.patient.name} is back at reception.')
        elif action == 'cancel':
            booking.cancel_unpaid_walk_in(appointment)
            messages.success(request, 'Unpaid visit cancelled.')
        elif action == 'cash':
            if payments.already_paid(appointment, Purpose.CONSULTATION):
                raise booking.BookingError('This was already paid through Razorpay. Do not take cash.')
            _take_cash(request, appointment)
            messages.success(request, f'Cash recorded. Serial number {appointment.token}. Click Send to nurse when they can go in.')
        elif action == 'reschedule':
            form = SlotForm(request.POST)
            if not form.is_valid():
                raise booking.BookingError('Choose a day and a time.')
            booking.reschedule(appointment, form.cleaned_data['date'], form.cleaned_data['start'])
            messages.success(request, 'New slot confirmed.')
        else:
            raise Http404
    except booking.BookingError as exc:
        messages.error(request, str(exc))
    if request.POST.get('next') == 'reception':
        return redirect('reception')
    return redirect('patient', appointment.patient.uid)


@transaction.atomic
def _take_cash(request, appointment):
    # Claim the visit first so a double click cannot record the cash twice.
    if appointment.kind != Appointment.Kind.WALK_IN or not join(appointment, S.PENDING, S.CONFIRMED):
        raise booking.BookingError('This visit is not awaiting payment.')
    Payment.objects.create(
        appointment=appointment, method=Payment.Method.CASH, status=Payment.Status.PAID,
        amount=settings.CONSULTATION_FEE, received_by=request.user, paid_at=timezone.now())
