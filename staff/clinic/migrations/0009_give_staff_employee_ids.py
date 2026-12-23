from collections import Counter

from django.db import migrations

PREFIX = {'doctor': 'DOC', 'nurse': 'NUR', 'reception': 'REC', 'lab': 'LAB', 'pharmacy': 'PHA', 'admin': 'ADM'}


def give_ids(apps, schema_editor):
    counts = Counter()
    for user in apps.get_model('clinic', 'User').objects.exclude(role='patient').order_by('pk'):
        counts[user.role] += 1
        user.employee_id = f'{PREFIX[user.role]}{counts[user.role]:03}'
        user.save(update_fields=['employee_id'])


class Migration(migrations.Migration):
    dependencies = [('clinic', '0008_employee_ids')]
    operations = [migrations.RunPython(give_ids, migrations.RunPython.noop)]
