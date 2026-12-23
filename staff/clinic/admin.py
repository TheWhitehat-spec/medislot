from django.contrib import admin
from django.contrib.auth.admin import UserAdmin
from django.contrib.auth.forms import AdminUserCreationForm

from .models import Appointment, Doctor, LabTest, LabTestType, MedicalRecord, Patient, Payment, PharmacyOrder, Prescription, RecordRequest, User, Vitals


class PhoneUserCreationForm(AdminUserCreationForm):
    class Meta:
        model = User
        fields = ('phone', 'role')


@admin.register(User)
class PhoneUserAdmin(UserAdmin):
    add_form = PhoneUserCreationForm
    ordering = ['phone']
    list_display = ['phone', 'employee_id', 'role', 'is_active']
    readonly_fields = ['employee_id']
    list_filter = ['role', 'is_active']
    search_fields = ['phone', 'employee_id']
    fieldsets = [(None, {'fields': ['phone', 'employee_id', 'password', 'role', 'is_active', 'is_staff', 'is_superuser']})]
    add_fieldsets = [(None, {'fields': ['phone', 'role', 'usable_password', 'password1', 'password2']})]


@admin.register(Doctor)
class DoctorAdmin(admin.ModelAdmin):
    list_display = ['name', 'specialty', 'active', 'user']


@admin.register(Patient)
class PatientAdmin(admin.ModelAdmin):
    list_display = ['uid', 'name', 'dob', 'phone']
    search_fields = ['uid', 'name', 'phone']
    readonly_fields = ['uid', 'allergies_checked_at', 'allergies_checked_by']
    raw_id_fields = ['user']


@admin.register(Appointment)
class AppointmentAdmin(admin.ModelAdmin):
    list_display = ['patient', 'doctor', 'date', 'start_time', 'kind', 'status']
    list_filter = ['status', 'kind', 'doctor', 'date']
    search_fields = ['patient__uid', 'patient__name']
    autocomplete_fields = ['patient']


@admin.register(Payment)
class PaymentAdmin(admin.ModelAdmin):
    list_display = ['id', 'appointment', 'purpose', 'method', 'amount', 'status', 'paid_at']
    list_filter = ['purpose', 'method', 'status']

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False


class PrescriptionInline(admin.TabularInline):
    model = Prescription
    extra = 1


@admin.register(MedicalRecord)
class MedicalRecordAdmin(admin.ModelAdmin):
    list_display = ['appointment', 'updated_at']
    search_fields = ['appointment__patient__uid', 'appointment__patient__name']
    autocomplete_fields = ['appointment']
    inlines = [PrescriptionInline]


@admin.register(Vitals)
class VitalsAdmin(admin.ModelAdmin):
    list_display = ['appointment', 'recorded_by', 'recorded_at']
    autocomplete_fields = ['appointment']


@admin.register(LabTest)
class LabTestAdmin(admin.ModelAdmin):
    list_display = ['name', 'appointment', 'price', 'progress', 'ordered_at']
    readonly_fields = ['price', 'payment']
    search_fields = ['name', 'appointment__patient__uid', 'appointment__patient__name']
    autocomplete_fields = ['appointment']


@admin.register(LabTestType)
class LabTestTypeAdmin(admin.ModelAdmin):
    list_display = ['name', 'price', 'active']
    list_editable = ['price', 'active']


@admin.register(PharmacyOrder)
class PharmacyOrderAdmin(admin.ModelAdmin):
    list_display = ['appointment', 'status', 'total', 'created_at']
    list_filter = ['status']
    readonly_fields = ['appointment', 'total', 'payment']


@admin.register(RecordRequest)
class RecordRequestAdmin(admin.ModelAdmin):
    """Answered on the Overview page. Kept here to look back on."""
    list_display = ['created_at', 'doctor', 'patient', 'reason', 'approved', 'decided_by', 'decided_at']
    list_filter = ['approved']

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
