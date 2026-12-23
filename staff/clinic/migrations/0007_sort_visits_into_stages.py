from datetime import datetime, time

from django.db import migrations
from django.utils import timezone


def sort_visits(apps, schema_editor):
    """Before this, every patient in the clinic was simply 'waiting' and all tests were done here."""
    Appointment, LabTest = apps.get_model('clinic', 'Appointment'), apps.get_model('clinic', 'LabTest')
    LabTest.objects.update(place='clinic')
    waiting = Appointment.objects.filter(status='waiting')
    waiting.filter(lab_tests__in=LabTest.objects.filter(result_at=None)).update(status='lab')
    waiting.filter(vitals__isnull=False).update(status='doctor')
    for visit in Appointment.objects.filter(status='completed', closed_at=None):
        # The closing time was never recorded; the day is what matters.
        visit.closed_at = visit.checked_in_at or timezone.make_aware(datetime.combine(visit.date, visit.start_time or time(12)))
        visit.save(update_fields=['closed_at'])


class Migration(migrations.Migration):
    dependencies = [('clinic', '0006_care_stages')]
    operations = [migrations.RunPython(sort_visits, migrations.RunPython.noop)]
