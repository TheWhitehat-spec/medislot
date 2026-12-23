from django.conf import settings


def clinic(request):
    return {'CLINIC_NAME': settings.CLINIC_NAME, 'FEE': settings.CONSULTATION_FEE, 'MEDIMO_URL': settings.MEDIMO_URL}
