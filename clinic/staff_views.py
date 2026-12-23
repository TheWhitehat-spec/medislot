"""Nurse, doctor, lab and pharmacy screens. A visit's status decides whose screen it is on."""
from itertools import groupby

from django.conf import settings
from django.contrib import messages
from django.db import transaction
from django.db.models import Q
from django.http import Http404
from django.shortcuts import get_object_or_404, redirect, render
from django.utils import timezone
from django.views.decorators.http import require_GET, require_POST

from . import flow, lab_billing, payments, pharmacy, record_access
from .access import staff_only
from .booking import BookingError
from .allergies import clashes
from .forms import BillFormSet, ConsultationForm, NewLabTestFormSet, PrescriptionFormSet, VitalsForm
from .models import Appointment, Doctor, LabTest, MedicalRecord, Patient, Payment, PharmacyOrder, RecordRequest, User, Vitals
from .records import VISITS
from .waiting_room import order_queue

S = Appointment.Status
PS = PharmacyOrder.Status
Purpose = Payment.Purpose
Place = LabTest.Place
nurse_only, doctor_only = staff_only(User.Role.NURSE), staff_only(User.Role.DOCTOR)
lab_only, pharmacy_only = staff_only(User.Role.LAB), staff_only(User.Role.PHARMACY)


# Staff nurse

def _outside_lists(**filters):
    """[(visit, tests)] for tests the patient will do at another lab."""
    tests = LabTest.objects.filter(place=Place.OUTSIDE, **filters).select_related(
        'appointment__patient', 'appointment__doctor').order_by('appointment_id', 'id')
    return [(group[0].appointment, group) for group in
            (list(g) for _, g in groupby(tests, key=lambda t: t.appointment_id))]


@nurse_only
@require_GET
def nurse_room(request):
    waiting = order_queue(Appointment.objects.filter(date=timezone.localdate(), status=S.WAITING).select_related(
        'patient', 'doctor', 'vitals'))
    doctors_seen = set()
    for visit in waiting:
        visit.is_next = visit.doctor_id not in doctors_seen
        doctors_seen.add(visit.doctor_id)
    return render(request, 'clinic/nurse_room.html', {
        'doctors': Doctor.objects.filter(active=True), 'waiting': waiting,
        'to_print': len(_outside_lists(printed_at=None))})


@nurse_only
def record_vitals(request, pk):
    visit = get_object_or_404(
        Appointment.objects.select_related('patient', 'doctor'), pk=pk, date=timezone.localdate(), status=S.WAITING)
    vitals = Vitals.objects.filter(appointment=visit).first() or Vitals(appointment=visit)
    form = VitalsForm(request.POST or None, instance=vitals, patient=visit.patient)
    if request.method == 'POST' and form.is_valid():
        form.save(by=request.user)
        messages.success(request, f'Vital checks saved for {visit.patient.name}. You can now forward them to the doctor.')
        return redirect('nurse_room')
    return render(request, 'clinic/vitals.html', {'visit': visit, 'patient': visit.patient, 'form': form})


@nurse_only
@require_POST
def forward_visit(request, pk):
    visit = get_object_or_404(Appointment.objects.select_related('patient', 'doctor'), pk=pk, date=timezone.localdate())
    try:
        flow.forward_to_doctor(visit)
        messages.success(request, f"Check-in complete. Guide {visit.patient.name} to {visit.doctor.name}'s room.")
    except BookingError as exc:
        messages.error(request, str(exc))
    return redirect('nurse_room')


@nurse_only
def outside_tests(request):
    """Lists for outside labs. The ID must be read from the patient's card, so it is not shown here."""
    if request.method == 'POST':
        visit = get_object_or_404(Appointment.objects.select_related('patient'), pk=_number(request.POST.get('visit')))
        if request.POST.get('uid', '').strip().upper() != visit.patient.uid:
            messages.error(request, f'That ID does not belong to {visit.patient.name}. Check the card.')
            return redirect('outside_tests')
        visit.lab_tests.filter(place=Place.OUTSIDE, printed_at=None).update(printed_at=timezone.now())
        return redirect('outside_slip', visit.pk)
    return render(request, 'clinic/outside_tests.html', {
        'waiting': _outside_lists(printed_at=None),
        'printed': _outside_lists(printed_at__date=timezone.localdate())})


@nurse_only
@require_GET
def outside_slip(request, pk):
    lists = _outside_lists(appointment=pk, printed_at__isnull=False)
    if not lists:
        raise Http404
    visit, tests = lists[0]
    return render(request, 'clinic/outside_slip.html', {'visit': visit, 'patient': visit.patient, 'tests': tests})


def _number(text):
    if not (text and text.isascii() and text.isdigit()):
        raise Http404
    return int(text)


# Doctor

@doctor_only
@require_POST
def doctor_light(request):
    """Hold or Send patients: only changes the light at reception."""
    if request.POST.get('light') not in ('hold', 'send'):
        raise Http404
    get_object_or_404(Doctor, user=request.user)
    Doctor.objects.filter(user=request.user).update(
        held_on=timezone.localdate() if request.POST['light'] == 'hold' else None)
    return redirect('doctor_room')


@doctor_only
@require_GET
def doctor_room(request):
    doctor = Doctor.objects.filter(user=request.user).first()
    today = timezone.localdate()
    visits = list(Appointment.objects.filter(doctor=doctor).filter(
        # Lab work can take days, so these two are not limited to today.
        Q(status__in=[S.DOCTOR, S.LAB]) | Q(date=today, status__in=[S.WAITING, S.CONFIRMED])
        | Q(status=S.COMPLETED, closed_at__date=today),
    ).select_related('patient', 'vitals').prefetch_related('lab_tests')) if doctor else []
    at = {status: [v for v in visits if v.status == status] for status in S.values}
    ready = order_queue(at[S.DOCTOR])
    for visit in ready:
        visit.reports_ready = any(t.result_at for t in visit.lab_tests.all())
    return render(request, 'clinic/doctor_room.html', {
        'doctor': doctor, 'ready': ready, 'today': today, 'others': [
            ('With staff nurse', order_queue(at[S.WAITING]), False),
            ('At the lab', at[S.LAB], True),
            ('Walk-ins at reception', order_queue(v for v in at[S.CONFIRMED] if not v.start_time), False),
            ('Booked, not arrived', sorted((v for v in at[S.CONFIRMED] if v.start_time), key=lambda v: v.start_time), False),
            ('Closed today', at[S.COMPLETED], True),
        ]})


@doctor_only
def consultation(request, pk):
    visit = get_object_or_404(
        Appointment.objects.select_related('patient', 'doctor'), pk=pk, doctor__user=request.user,
        status__in=[S.DOCTOR, S.LAB, S.COMPLETED])
    if not record_access.may_open(request.user, visit.patient):
        return _locked(request, visit.patient)
    action = request.POST.get('action', '')
    if action == 'reopen':
        try:
            flow.reopen(visit)
            messages.success(request, 'Appointment reopened.')
        except BookingError as exc:
            messages.error(request, str(exc))
        return redirect('consultation', visit.pk)
    if request.method == 'POST' and visit.status == S.COMPLETED:
        messages.error(request, 'This appointment is closed, so nothing was saved. Reopen it to make changes.')
        return redirect('consultation', visit.pk)

    record = MedicalRecord.objects.filter(appointment=visit).first() or MedicalRecord(appointment=visit)
    order = PharmacyOrder.objects.filter(appointment=visit).first()
    form = ConsultationForm(request.POST or None, instance=record, completing=action == 'close')
    # Once the pharmacy has the prescription, changing it here would not reach them.
    medicines = None if order else PrescriptionFormSet(request.POST or None, instance=record, prefix='rx')
    new_tests = NewLabTestFormSet(
        request.POST or None, instance=visit, queryset=LabTest.objects.none(), prefix='lab',
    ) if visit.status == S.DOCTOR else None
    parts = [part for part in (form, medicines, new_tests) if part is not None]
    if request.method == 'POST' and all([part.is_valid() for part in parts]):
        with transaction.atomic():
            saved = form.save()
            if medicines is not None:
                medicines.instance = saved
                medicines.save()
            if new_tests is not None:
                new_tests.save()
                chosen = {t for t in request.POST.getlist('cancel_test') if t.isascii() and t.isdigit()}
                if lab_billing.cancel(visit.lab_tests.filter(pk__in=chosen)) < len(chosen):
                    messages.warning(request, 'A test was not cancelled, because it is being paid for or already done.')
        return _consultation_action(request, visit, action)
    history = visit.patient.appointments.filter(status=S.COMPLETED).exclude(pk=visit.pk).select_related(
        'doctor', 'record', 'vitals').prefetch_related('record__prescriptions', 'lab_tests')
    return render(request, 'clinic/consultation.html', {
        'visit': visit, 'patient': visit.patient, 'form': form, 'medicines': medicines, 'new_tests': new_tests,
        'record': record, 'order': order, 'history': history,
        'clashes': clashes(record) if record.pk and visit.status != S.COMPLETED else [],
        'invalid': any(not part.is_valid() for part in parts) if request.method == 'POST' else False,
        'closed_today': visit.closed_at and timezone.localdate(visit.closed_at) == timezone.localdate()})


def _consultation_action(request, visit, action):
    """The notes are already saved, so a refused action never loses what was typed."""
    name = visit.patient.name
    try:
        if action == 'lab':
            flow.send_to_lab(visit)
            messages.success(request, f'File sent to the lab technician. Ask {name} to go to the lab.')
            return redirect('doctor_room')
        if action == 'print':
            flow.print_for_outside(visit)
            messages.success(request, f'Test list sent to the staff nurse. Ask {name} to collect it there. '
                                      'You can close this appointment now.')
        elif action == 'close':
            to_pharmacy = flow.close(visit, request.POST.getlist('allergy_ok'))
            messages.success(request, f'Appointment with {name} closed.'
                             + (' The prescription is with the pharmacy.' if to_pharmacy else ''))
            return redirect('doctor_room')
        else:
            messages.success(request, 'Notes saved.')
    except BookingError as exc:
        messages.error(request, f'Notes saved, but: {exc}')
    return redirect('consultation', visit.pk)


# A record by patient ID, to read only. record_access.py decides when it opens.

def _visits(patient):
    return patient.appointments.filter(status__in=VISITS).select_related(
        'doctor', 'record', 'vitals').prefetch_related('record__prescriptions', 'lab_tests')


def _locked(request, patient):
    return render(request, 'clinic/record_locked.html', {
        'patient': patient, 'asked': RecordRequest.objects.filter(doctor=request.user, patient=patient).last()})


@doctor_only
@require_GET
def find_record(request):
    uid = request.GET.get('q', '').strip().upper()
    if Patient.objects.filter(uid=uid).exists():
        return redirect('doctor_record', uid)
    messages.error(request, f'No patient has the ID {uid}.' if uid else 'Enter a patient ID.')
    return redirect('doctor_room')


@doctor_only
@require_GET
def doctor_record(request, uid):
    patient = get_object_or_404(Patient, uid=uid)
    if not record_access.may_open(request.user, patient):
        return _locked(request, patient)
    visits = _visits(patient)
    return render(request, 'clinic/doctor_record.html', {
        'patient': patient, 'visits': visits, 'tests': [t for v in visits for t in v.lab_tests.all()],
        'medicines': [m for v in visits if hasattr(v, 'record') for m in v.record.prescriptions.all()],
        'approval': None if record_access.in_clinic(patient) else record_access.approval(request.user, patient)})


@doctor_only
@require_POST
def request_record(request, uid):
    patient = get_object_or_404(Patient, uid=uid)
    reason = request.POST.get('reason', '').strip()[:500]
    if not reason:
        messages.error(request, 'Give the administrator a reason.')
    elif not record_access.may_open(request.user, patient):
        record_access.ask_administrator(request.user, patient, reason)
    return redirect('doctor_record', uid)


# Lab technician: patient ID, name and tests only

@lab_only
@require_GET
def lab_queue(request):
    visits = Appointment.objects.filter(status=S.LAB).select_related('patient').prefetch_related(
        'lab_tests').order_by('checked_in_at', 'id')
    rows = []
    for visit in visits:
        tests = [t for t in visit.lab_tests.all() if t.place == Place.CLINIC and not t.result_at]
        rows.append((visit, tests, sum(t.price for t in tests if not t.is_settled)))
    sent = LabTest.objects.filter(place=Place.CLINIC, result_at__date=timezone.localdate()).select_related(
        'appointment__patient').order_by('appointment_id', 'id')
    return render(request, 'clinic/lab_queue.html', {'rows': rows, 'sent': [
        (group[0].appointment, group) for group in
        (list(g) for _, g in groupby(sent, key=lambda t: t.appointment_id))]})


@lab_only
def lab_file(request, pk):
    visit = get_object_or_404(
        Appointment.objects.filter(lab_tests__place=Place.CLINIC).select_related('patient').distinct(), pk=pk)
    if request.method == 'POST':
        try:
            if visit.status != S.LAB:
                raise BookingError('This file is no longer at the lab.')
            if _lab_action(request, visit):
                return redirect('lab_queue')
        except BookingError as exc:
            messages.error(request, str(exc))
        return redirect('lab_file', visit.pk)
    tests = visit.lab_tests.filter(place=Place.CLINIC)
    return render(request, 'clinic/lab_file.html', {
        'visit': visit, 'patient': visit.patient, 'at_lab': visit.status == S.LAB,
        'pending': tests.filter(result_at=None), 'done': tests.filter(result_at__isnull=False),
        'total': lab_billing.amount_due(visit), 'purpose': Purpose.LAB,
        'paid': visit.payments.filter(purpose=Purpose.LAB, status=Payment.Status.PAID)})


def _lab_action(request, visit):
    """Returns True when the file has left the lab."""
    action, name = request.POST.get('action'), visit.patient.name
    if action == 'cash':
        if payments.already_paid(visit, Purpose.LAB):
            messages.warning(request, 'This was already paid through Razorpay. Do not take cash.')
            return False
        lab_billing.take_cash(visit, request.POST.get('total', ''), request.user)
        messages.success(request, 'Cash recorded. You can do the tests now.')
    elif action == 'decline':
        if payments.already_paid(visit, Purpose.LAB):
            raise BookingError('This was already paid through Razorpay, so it cannot be declined here.')
        flow.decline_lab(visit)
        messages.success(request, f'Tests returned to the doctor. Ask {name} to go back to the doctor.')
        return visit.status != S.LAB
    elif action in ('save', 'send'):
        for test in flow.pending_lab_tests(visit):
            text = request.POST.get(f'result-{test.pk}', test.result).strip()
            if len(text) > 5000:
                raise BookingError(f'The result for {test.name} is too long.')
            if test.is_settled and text != test.result:
                LabTest.objects.filter(pk=test.pk, result_at=None).update(result=text)
        if action == 'send':
            flow.return_from_lab(visit, request.user)
            messages.success(request, f'Reports sent to the doctor. Ask {name} to go back to the doctor.')
            return True
        messages.success(request, 'Results saved. Not sent to the doctor yet.')
    else:
        raise Http404
    return False


# Pharmacy

@pharmacy_only
def pharmacy_queue(request):
    active = PharmacyOrder.objects.filter(status__in=PharmacyOrder.ACTIVE).select_related('appointment__patient')
    if request.method == 'POST':
        uid = request.POST.get('uid', '').strip().upper()
        orders = list(active.filter(appointment__patient__uid=uid))
        for order in orders:
            if order.status == PS.NEW:
                pharmacy.confirm_id(order, uid)
        if len(orders) == 1:
            return redirect('pharmacy_file', orders[0].appointment_id)
        if orders:
            messages.success(request, 'This patient has more than one prescription. Open each one below.')
        else:
            messages.error(request, f'No prescription is waiting for patient ID {uid or "(blank)"}.')
        return redirect('pharmacy_queue')
    return render(request, 'clinic/pharmacy_queue.html', {
        'new': active.filter(status=PS.NEW), 'open': active.exclude(status=PS.NEW),
        'finished': PharmacyOrder.objects.filter(finished_at__date=timezone.localdate()).select_related(
            'appointment__patient').order_by('-finished_at')})


@pharmacy_only
def pharmacy_file(request, pk):
    order = get_object_or_404(
        PharmacyOrder.objects.exclude(status=PS.NEW).select_related('appointment__patient', 'payment'), appointment=pk)
    editable = order.status in (PS.OPEN, PS.BILLED)
    action = request.POST.get('action', '')
    formset = None
    if editable:
        formset = BillFormSet(request.POST if action == 'bill' else None, queryset=order.medicines, prefix='bill')
        for form in formset:
            if form.instance.unit_price is None:
                form.initial['unit_price'] = pharmacy.last_price(form.instance.medicine, form.instance.dosage)
    if request.method == 'POST' and (action != 'bill' or (formset is not None and formset.is_valid())):
        try:
            if _pharmacy_action(request, order, action, formset):
                return redirect('pharmacy_queue')
        except BookingError as exc:
            messages.error(request, str(exc))
        return redirect('pharmacy_file', pk)
    return render(request, 'clinic/pharmacy_file.html', {
        'order': order, 'visit': order.appointment, 'patient': order.appointment.patient, 'formset': formset,
        'medicines': order.medicines, 'total': order.total if order.status == PS.BILLED else 0,
        'purpose': Purpose.PHARMACY})


def _pharmacy_action(request, order, action, formset):
    """Returns True when this patient is finished at the pharmacy."""
    visit, name = order.appointment, order.appointment.patient.name
    if action in ('bill', 'cash', 'decline') and payments.already_paid(visit, Purpose.PHARMACY):
        messages.warning(request, 'This was already paid through Razorpay. Hand over the medicines.')
        return False
    if action == 'bill':
        if formset is None:
            raise BookingError('This bill can no longer be changed.')
        pharmacy.make_bill(order, formset)
        messages.success(request, f'Tell {name} the total is ₹{order.total}, then take the payment.')
    elif action == 'cash':
        pharmacy.take_cash(order, request.POST.get('total', ''), request.user)
        messages.success(request, 'Cash recorded. Hand over the medicines and the receipt.')
    elif action == 'hand-over':
        pharmacy.hand_over(order)
        messages.success(request, f'Medicines given to {name}.')
        return True
    elif action == 'decline':
        pharmacy.decline(order)
        messages.success(request, f'{name} is not buying here.')
        return True
    else:
        raise Http404
    return False
