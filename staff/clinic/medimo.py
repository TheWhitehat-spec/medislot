"""Medimo is the patient side of MediSlot: it registers patients, books their times and takes the online fee.

It hands each paid booking to this app, asks which times are taken here, and passes patients through to
their record and bills. Everything it sends is signed with MEDIMO_SECRET.
"""
import base64
import hashlib
import hmac
import json
import re
import time
from datetime import datetime

from django.conf import settings
from django.contrib.auth import login
from django.core.cache import cache
from django.db import IntegrityError, transaction
from django.http import Http404, HttpResponseForbidden, JsonResponse
from django.shortcuts import redirect
from django.utils import timezone
from django.utils.dateparse import parse_date, parse_datetime
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET, require_POST

from .booking import SLOT_LENGTH, referred_doctors
from .models import Appointment, Doctor, Patient, Payment, User

S = Appointment.Status
MAX_AGE = 60  # seconds a signed message or link stays valid
MEDIMO_COOKIE = '__Host-ms_session'  # the patient's own sign-in on Medimo
PATIENT_MARK = 'clinic_patient'  # tells Medimo's sign-out that this browser also has a session here


def sign(purpose, text):
    return hmac.new(settings.MEDIMO_SECRET.encode(), f'{purpose}.{text}'.encode(), hashlib.sha256).hexdigest()


def _signed_post(view):
    """Only Medimo's server may call these. Without MEDIMO_SECRET they do not exist."""
    @csrf_exempt
    @require_POST
    def wrapped(request):
        if not settings.MEDIMO_SECRET:
            raise Http404
        sent_at, body = request.headers.get('X-Medimo-Time', ''), request.body.decode('utf-8', 'replace')
        genuine = hmac.compare_digest(sign('api', f'{request.path}.{sent_at}.{body}').encode(),
                                      request.headers.get('X-Medimo-Signature', '').encode())
        if not genuine or not sent_at.isdigit() or abs(time.time() - int(sent_at)) > MAX_AGE:
            return HttpResponseForbidden()
        return JsonResponse(view(json.loads(body)))
    return wrapped


def _doctor(named):
    """Same name and specialty, or the only doctor with that specialty. None if it is not clear who."""
    doctors = Doctor.objects.filter(specialty=named['specialty']).order_by('-active')
    return doctors.filter(name=named['name']).first() or (doctors.get() if doctors.count() == 1 else None)


def _patient(p):
    found = Patient.objects.filter(uid=p['id']).first()
    if found:
        return found
    # Signs in through Medimo only: no password here, and the ID stands in for the unique mobile number.
    user = User(phone=p['id'], role=User.Role.PATIENT)
    user.set_unusable_password()
    user.save()
    return Patient.objects.create(uid=p['id'], user=user, name=p['name'][:100], dob=parse_date(p['dob']),
                                  phone=re.sub(r'\D', '', p['phone'])[-10:])


def receive(visit):
    """Create the appointment for a paid booking, once. Returns None if its doctor is not known here."""
    known = Appointment.objects.filter(medimo_ref=visit['ref']).first()
    if known:
        return known
    doctor = _doctor(visit['doctor'])
    if not doctor:
        return None
    start = timezone.localtime(parse_datetime(visit['start']))
    paid = visit['payment']
    with transaction.atomic():
        appointment = Appointment(
            patient=_patient(visit['patient']), doctor=doctor, kind=Appointment.Kind.ONLINE, status=S.CONFIRMED,
            reason=visit['reason'], date=start.date(), start_time=start.time(), medimo_ref=visit['ref'])
        try:
            with transaction.atomic():
                appointment.save()
        except IntegrityError:
            # The time was taken here in the meantime. The money is in, so reception gives a new time.
            appointment.status = S.NEEDS_SLOT
            appointment.save()
        Payment.objects.create(
            appointment=appointment, method=Payment.Method.ONLINE, status=Payment.Status.PAID, amount=paid['amount'],
            order_id=paid['order_id'], gateway_payment_id=paid['payment_id'], medimo_receipt=paid['receipt'],
            paid_at=parse_datetime(paid['paid_at']))
    return appointment


def _starts_at(appointment):
    return timezone.make_aware(datetime.combine(appointment.date, appointment.start_time))


@_signed_post
def sync(data):
    """Take in paid bookings and answer with where each visit is now."""
    visits, unknown = {}, []
    for visit in data['visits']:
        appointment = receive(visit)
        if appointment:
            visits[visit['ref']] = {'status': appointment.status, 'start': _starts_at(appointment).isoformat()}
        else:
            unknown.append(visit['ref'])
    return {'visits': visits, 'unknown_doctor': unknown}


@_signed_post
def busy(data):
    """Times one doctor is taken on this side, so Medimo does not offer them. None: no new bookings at all."""
    doctor = _doctor(data['doctor'])
    if not doctor or not doctor.active:
        return {'busy': None}
    taken = Appointment.objects.filter(
        doctor=doctor, date__gte=timezone.localdate(), start_time__isnull=False, status__in=Appointment.OCCUPYING)
    return {'busy': [[start.isoformat(), (start + SLOT_LENGTH).isoformat()]
                     for a in taken for start in [_starts_at(a)]]}


@_signed_post
def referrals(data):
    """For each of these doctors: has a doctor here referred the patient to them?"""
    patient = Patient.objects.filter(uid=data['patient']).first()
    referred = referred_doctors(patient) if patient else []
    return {'referred': [_doctor(d) in referred for d in data['doctors']]}


PAGES = {'visits': 'my_visits', 'bills': 'bills'}


@never_cache
@require_GET
def enter(request):
    """A patient already signed in to Medimo opens their record or bills. Each link works once, for a minute,
    and only in the browser that asked for it: anywhere else it would replace the sign-in of whoever opened it."""
    if not settings.MEDIMO_SECRET:
        raise Http404
    body, _, signature = request.GET.get('token', '').partition('.')
    back = redirect(f'{settings.MEDIMO_URL}/patient')
    if not hmac.compare_digest(sign('enter', body).encode(), signature.encode()):
        return back
    token = json.loads(base64.urlsafe_b64decode(body + '=' * (-len(body) % 4)))
    browser = hashlib.sha256(request.COOKIES.get(MEDIMO_COOKIE, '').encode()).hexdigest()
    if token['browser'] != browser or token['exp'] < time.time() or not cache.add(f"medimo-enter:{token['nonce']}", 1, MAX_AGE * 2):
        return back
    patient = Patient.objects.filter(uid=token['patient'], user__isnull=False).select_related('user').first()
    if not patient or not patient.user.from_medimo:
        return back
    login(request, patient.user, backend='django.contrib.auth.backends.ModelBackend')
    request.session.set_expiry(30 * 60)
    response = redirect(PAGES.get(token['page'], 'my_visits'))
    response.set_cookie(PATIENT_MARK, '1', httponly=True, samesite='Lax')
    return response
