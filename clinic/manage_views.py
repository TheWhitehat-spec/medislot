"""The administrator's office: the day's money and appointments, and staff accounts."""
from django.contrib import messages
from django.contrib.auth import update_session_auth_hash
from django.db import transaction
from django.db.models import Count, Q, Sum
from django.shortcuts import get_object_or_404, redirect, render
from django.utils import timezone
from django.utils.dateparse import parse_date
from django.views.decorators.http import require_GET, require_POST

from . import record_access
from .access import staff_only
from .forms import PasswordPairForm, StaffForm
from .models import Appointment, Doctor, Payment, PharmacyOrder, RecordRequest, User

S = Appointment.Status
Method, Purpose = Payment.Method, Payment.Purpose
admin_only = staff_only(User.Role.ADMIN)
METHODS = [(Method.CASH, 'Cash'), (Method.UPI, 'UPI'), (Method.CARD, 'Card'), (Method.ONLINE, 'Paid online')]


@admin_only
@require_GET
def overview(request):
    today = timezone.localdate()
    try:
        day = parse_date(request.GET.get('date', '')) or today
    except ValueError:
        day = today
    paid = Payment.objects.filter(status=Payment.Status.PAID, paid_at__date=day)
    sums = {(r['purpose'], r['method']): r['total'] for r in paid.values('purpose', 'method').annotate(
        total=Sum('amount')).order_by()}
    counters = []
    for label, purpose, methods in (
        ('Online bookings', Purpose.CONSULTATION, [Method.ONLINE]),
        ('Reception', Purpose.CONSULTATION, [Method.CASH, Method.UPI, Method.CARD]),
        ('Lab technician', Purpose.LAB, Method.values),
        ('Pharmacy', Purpose.PHARMACY, Method.values),
    ):
        amounts = [sums.get((purpose, m), 0) if m in methods else 0 for m, _ in METHODS]
        counters.append((label, amounts, sum(amounts)))
    closed = Appointment.objects.filter(status=S.COMPLETED, closed_at__date=day)
    online, walk_in = Count('pk', filter=Q(kind='online')), Count('pk', filter=Q(kind='walk_in'))
    now = Appointment.objects.filter(date=today)
    return render(request, 'clinic/overview.html', {
        'day': day, 'today': today, 'methods': [label for _, label in METHODS], 'counters': counters,
        'column_totals': [sum(row[1][i] for row in counters) for i in range(len(METHODS))],
        'grand_total': sum(row[2] for row in counters),
        'closed': closed.aggregate(online=online, walk_in=walk_in, total=Count('pk')),
        'by_doctor': closed.values('doctor__name', 'doctor__specialty').annotate(
            online=online, walk_in=walk_in, total=Count('pk')).order_by('doctor__name'),
        'stages': [
            ('Booked, not arrived', now.filter(status=S.CONFIRMED, kind=Appointment.Kind.ONLINE).count()),
            ('Paid walk-ins at reception', now.filter(status=S.CONFIRMED, kind=Appointment.Kind.WALK_IN).count()),
            ('With staff nurse', now.filter(status=S.WAITING).count()),
            ('With doctor', Appointment.objects.filter(status=S.DOCTOR).count()),
            ('At the lab', Appointment.objects.filter(status=S.LAB).count()),
            ('At the pharmacy', PharmacyOrder.objects.filter(status__in=PharmacyOrder.ACTIVE).count()),
        ],
        'record_requests': RecordRequest.objects.filter(approved=None).select_related('patient', 'doctor__doctor'),
        # Money that arrived for a bill already settled or changed: someone may be owed a refund.
        'to_check': Payment.objects.filter(status=Payment.Status.PAID).filter(
            Q(purpose=Purpose.LAB, settled_tests=None)
            | Q(purpose=Purpose.PHARMACY) & ~Q(pk__in=PharmacyOrder.objects.exclude(payment=None).values('payment')),
        ).select_related('appointment__patient').order_by('-paid_at'),
    })


@admin_only
@require_POST
def answer_request(request, pk):
    asked = get_object_or_404(RecordRequest.objects.select_related('patient'), pk=pk)
    approved = request.POST.get('answer') == 'approve'
    if not record_access.decide(pk, request.user, approved):
        messages.error(request, 'This request was already answered.')
    elif approved:
        messages.success(request, f'Record {asked.patient.uid} is open to that doctor for one hour.')
    else:
        messages.success(request, 'Request declined.')
    return redirect('overview')


@admin_only
def staff_list(request):
    form = StaffForm(request.POST or None)
    if request.method == 'POST' and form.is_valid():
        d = form.cleaned_data
        with transaction.atomic():
            if d['role'] == User.Role.ADMIN:
                user = User.objects.create_superuser(d['phone'], d['password'], first_name=d['name'])
            else:
                user = User.objects.create_user(d['phone'], d['password'], role=d['role'], first_name=d['name'])
                if d['role'] == User.Role.DOCTOR:
                    doctor = Doctor.objects.filter(
                        user=None, name__iexact=d['name'], specialty__iexact=d['specialty']).first()
                    doctor = doctor or Doctor(name=d['name'], specialty=d['specialty'])
                    doctor.user, doctor.active = user, True
                    doctor.save()
        messages.success(request, f"Account created for {d['name']}. Their employee ID is {user.employee_id}. They log in with it under Staff.")
        return redirect('staff_list')
    return render(request, 'clinic/staff_list.html', {
        'form': form, 'staff': User.objects.exclude(role=User.Role.PATIENT).filter(
            removed_at=None).select_related('doctor').order_by('employee_id')})


@admin_only
def staff_detail(request, pk):
    person = get_object_or_404(
        User.objects.exclude(role=User.Role.PATIENT).filter(removed_at=None).select_related('doctor'), pk=pk)
    action = request.POST.get('action')
    form = PasswordPairForm(request.POST if action == 'password' else None)
    if action == 'password' and form.is_valid():
        person.set_password(form.cleaned_data['password'])
        person.save(update_fields=['password'])  # this also logs them out everywhere
        if person == request.user:
            update_session_auth_hash(request, person)
        messages.success(request, 'Password changed.')
        return redirect('staff_detail', pk)
    if action in ('disable', 'enable', 'remove'):
        if person == request.user:
            messages.error(request, 'You cannot disable or remove your own account.')
            return redirect('staff_detail', pk)
        _set_access(person, action)
        messages.success(request, {'disable': 'Account disabled. They can no longer log in.',
                                   'enable': 'Account enabled.', 'remove': 'Account removed.'}[action])
        return redirect('staff_list') if action == 'remove' else redirect('staff_detail', pk)
    doctor = getattr(person, 'doctor', None)
    return render(request, 'clinic/staff_detail.html', {
        'person': person, 'form': form, 'doctor': doctor,
        'upcoming': doctor.appointments.filter(
            Q(status=S.CONFIRMED, date__gte=timezone.localdate()) | Q(status__in=Appointment.IN_CLINIC),
        ).select_related('patient').order_by('date', 'start_time') if doctor else []})


@transaction.atomic
def _set_access(person, action):
    person.is_active = action == 'enable'
    if action == 'remove':
        # The row stays for payment history, but the number is free for a new account.
        person.removed_at, person.removed_phone, person.phone = timezone.now(), person.phone, f'x{person.pk}'
        person.set_unusable_password()
    person.save()
    # Patients cannot book a doctor who cannot log in.
    Doctor.objects.filter(user=person).update(active=person.is_active)
