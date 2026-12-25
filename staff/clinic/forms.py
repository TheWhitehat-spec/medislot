from django import forms
from django.contrib.auth.forms import AuthenticationForm
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from . import throttle
from .models import Appointment, Doctor, LabTest, LabTestType, MedicalRecord, Prescription, User, Vitals, normalise_phone

TOO_MANY = 'Too many attempts. Please wait 15 minutes and try again.'


class StaffLoginForm(AuthenticationForm):
    username = forms.CharField(label='Employee ID', max_length=20, widget=forms.TextInput(
        attrs={'autocomplete': 'username', 'autofocus': True, 'autocapitalize': 'characters', 'placeholder': 'e.g. DOC001'}))

    def clean_username(self):
        employee_id = self.cleaned_data['username'].replace(' ', '').upper()
        if employee_id.lstrip('+').isdigit():
            raise ValidationError('Enter your employee ID, not a mobile number.')
        return employee_id

    def clean(self):
        employee_id = self.cleaned_data.get('username')
        if not employee_id:
            return self.cleaned_data
        if throttle.is_blocked('login', employee_id):
            raise ValidationError(TOO_MANY)
        # An unknown ID still goes through the password check, so it takes as long as a wrong password.
        self.cleaned_data['username'] = User.objects.filter(
            employee_id=employee_id).values_list('phone', flat=True).first() or ''
        try:
            data = super().clean()
        except ValidationError:
            throttle.record_failure('login', employee_id)
            raise ValidationError('That employee ID and password do not match.')
        throttle.clear('login', employee_id)
        return data


class VisitForm(forms.Form):
    doctor = forms.ModelChoiceField(
        Doctor.objects.filter(active=True), empty_label='Choose a doctor',
        help_text='Ask about heart or lung problems first. Everyone else sees the general physician, unless fully occupied.')
    reason = forms.CharField(label='Clinical requirement', max_length=2000, widget=forms.Textarea(attrs={'rows': 4}))


class SlotForm(forms.Form):
    date = forms.DateField()
    start = forms.TimeField()


class WalkInForm(VisitForm):
    name = forms.CharField(label='Full name', max_length=100, widget=forms.TextInput(attrs={'autocomplete': 'name'}))
    dob = forms.DateField(label='Date of birth', widget=forms.DateInput(format='%Y-%m-%d', attrs={'type': 'date'}))
    phone = forms.CharField(label='Mobile number', max_length=16, widget=forms.TextInput(
        attrs={'type': 'tel', 'autocomplete': 'tel', 'inputmode': 'tel'}))

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.fields['dob'].widget.attrs['max'] = timezone.localdate().isoformat()

    def clean_dob(self):
        dob, today = self.cleaned_data['dob'], timezone.localdate()
        if dob > today:
            raise ValidationError('Date of birth cannot be in the future.')
        if dob.year < today.year - 120:
            raise ValidationError('Check the year of birth.')
        return dob

    def clean_phone(self):
        return normalise_phone(self.cleaned_data['phone'])


class ConsultationForm(forms.ModelForm):
    class Meta:
        model = MedicalRecord
        fields = ['clinical_notes', 'diagnosis', 'treatment', 'outcome', 'refer_to', 'referral_details']
        widgets = {'clinical_notes': forms.Textarea(attrs={'rows': 4}), 'diagnosis': forms.Textarea(attrs={'rows': 2}),
                   'treatment': forms.Textarea(attrs={'rows': 2}), 'referral_details': forms.Textarea(attrs={'rows': 2})}

    def __init__(self, *args, completing=False, **kwargs):
        super().__init__(*args, **kwargs)
        self.completing = completing
        self.fields['outcome'].choices = [('', 'No referral'), *MedicalRecord.Outcome.choices]
        self.fields['refer_to'].queryset = Doctor.objects.filter(active=True).exclude(pk=self.instance.appointment.doctor_id)
        self.fields['refer_to'].empty_label = 'Only for a referral to another doctor here'

    def clean(self):
        data = super().clean()
        to_doctor = data.get('outcome') == MedicalRecord.Outcome.DOCTOR
        if not to_doctor:
            data['refer_to'] = None
        if self.completing:
            if not (data.get('clinical_notes') or data.get('diagnosis')):
                self.add_error('clinical_notes', 'Write clinical notes or a diagnosis before closing.')
            if data.get('outcome') and not data.get('referral_details'):
                self.add_error('referral_details', 'Say where the patient is referred and why.')
            if to_doctor and not data.get('refer_to'):
                self.add_error('refer_to', 'Choose the doctor.')
        return data


# Rows left completely empty are ignored; a half-filled row is an error.
PrescriptionFormSet = forms.inlineformset_factory(
    MedicalRecord, Prescription, fields=['medicine', 'dosage', 'frequency', 'duration'], extra=1, can_delete=True)


class NewLabTestForm(forms.ModelForm):
    test_type = forms.ModelChoiceField(
        LabTestType.objects.filter(active=True), label='Test', empty_label='Choose a test', required=False)
    other = forms.CharField(label='Or a test we do not offer', max_length=150, required=False)

    class Meta:
        model = LabTest
        fields = ['instructions']

    def clean(self):
        data = super().clean()
        chosen, other = data.get('test_type'), data.get('other')
        if bool(chosen) == bool(other):
            raise ValidationError('Choose a test from the list or type another one, not both.')
        test = self.instance
        test.name, test.price, test.offered_here = (chosen.name, chosen.price, True) if chosen else (other, 0, False)
        return data


# New tests only. Ordered ones are listed separately, since a nurse may be working on them.
NewLabTestFormSet = forms.inlineformset_factory(
    Appointment, LabTest, form=NewLabTestForm, extra=1, can_delete=False)


class VitalsForm(forms.ModelForm):
    class Meta:
        model = Vitals
        fields = ['systolic', 'diastolic', 'pulse', 'temperature', 'spo2', 'weight']

    allergy = forms.ChoiceField(
        label='Is the patient allergic to anything?', widget=forms.RadioSelect,
        choices=[('has', 'Yes'), ('none', 'No known allergies'), ('unasked', 'Could not ask')],
        error_messages={'required': 'Ask the patient about allergies, then choose an answer.'})
    allergies = forms.CharField(label='Allergic to what, and what happens?', max_length=300, required=False, widget=forms.TextInput(
        attrs={'placeholder': 'e.g. Penicillin (rash)', 'autocomplete': 'off'}))

    def __init__(self, *args, patient, **kwargs):
        super().__init__(*args, **kwargs)
        self.patient = patient
        self.initial['allergies'] = patient.allergies
        asked = patient.allergies_checked_at
        if asked and timezone.localdate(asked) == timezone.localdate():  # an older answer has to be asked again
            self.initial['allergy'] = 'has' if patient.allergies else 'none'

    @property
    def readings(self):
        return [self[name] for name in self.Meta.fields]

    def save(self, by):
        with transaction.atomic():
            self.instance.recorded_by = by
            if self.cleaned_data['allergy'] != 'unasked':  # otherwise what we already know stays
                self.patient.allergies = self.cleaned_data['allergies']
                self.patient.allergies_checked_at, self.patient.allergies_checked_by = timezone.now(), by
                self.patient.save(update_fields=['allergies', 'allergies_checked_at', 'allergies_checked_by'])
            return super().save()

    def clean(self):
        data = super().clean()
        answer, what = data.get('allergy'), data.get('allergies', '')
        if answer == 'has' and (not what or what.lower().strip(' .') in ('no', 'none', 'nil', 'na', 'n/a', 'nothing')):
            self.add_error('allergies', 'Write what the patient is allergic to, or choose No known allergies.')
        elif answer == 'none' and what:
            self.add_error('allergies', 'Clear this box if the patient has no allergies, or choose Yes.')
        elif answer == 'unasked' and what != self.patient.allergies:
            self.add_error('allergies', 'Choose Yes to save this.')
        if self.errors:
            return data
        if not any(data.get(name) for name in self.Meta.fields):
            raise ValidationError('Enter at least one reading.')
        upper, lower = data.get('systolic'), data.get('diastolic')
        if bool(upper) != bool(lower):
            self.add_error('diastolic' if upper else 'systolic', 'Enter both blood pressure numbers.')
        elif upper and upper <= lower:
            self.add_error('systolic', 'The upper number must be higher than the lower one.')
        return data


class BillItemForm(forms.ModelForm):
    class Meta:
        model = Prescription
        fields = ['quantity', 'unit_price']

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.fields['quantity'].required = True

    def clean(self):
        data = super().clean()
        if data.get('quantity') and data.get('unit_price') is None and 'unit_price' not in self.errors:
            self.add_error('unit_price', 'Enter the price.')
        return data


BillFormSet = forms.modelformset_factory(Prescription, form=BillItemForm, extra=0)


class PasswordPairForm(forms.Form):
    password = forms.CharField(widget=forms.PasswordInput(attrs={'autocomplete': 'new-password'}),
                               help_text='At least 8 characters, not only numbers.')
    password2 = forms.CharField(label='Retype password', widget=forms.PasswordInput(attrs={'autocomplete': 'new-password'}))

    def clean(self):
        data = super().clean()
        password = data.get('password')
        if password:
            try:
                validate_password(password)
            except ValidationError as exc:
                self.add_error('password', exc)  # this also takes it out of `data`
            if password != data.get('password2'):
                self.add_error('password2', 'The passwords do not match.')
        return data


class StaffForm(PasswordPairForm):
    name = forms.CharField(max_length=100)
    phone = forms.CharField(label='Mobile number', max_length=16, widget=forms.TextInput(attrs={'type': 'tel'}))
    role = forms.ChoiceField(choices=[c for c in User.Role.choices if c[0] != User.Role.PATIENT])
    specialty = forms.CharField(max_length=100, required=False, help_text='Doctors only, e.g. Cardiologist')
    field_order = ['name', 'phone', 'role', 'specialty', 'password', 'password2']

    def clean_phone(self):
        phone = normalise_phone(self.cleaned_data['phone'])
        if User.objects.filter(phone=phone).exists():
            raise ValidationError('An account with this number already exists.')
        return phone

    def clean(self):
        data = super().clean()
        if data.get('role') == User.Role.DOCTOR and not data.get('specialty'):
            self.add_error('specialty', "Enter the doctor's specialty.")
        return data
