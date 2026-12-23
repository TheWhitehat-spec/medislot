import os

from django.core.management.base import BaseCommand
from django.db.models import Q

from clinic.models import Doctor, LabTestType, User

# Placeholder names: edit them in /admin/.
DOCTORS = [
    ('Dr. Ananya Reddy', 'General Physician', 'PHYSICIAN'),
    ('Dr. Vikram Menon', 'Cardiologist', 'CARDIOLOGIST'),
    ('Dr. Sara Thomas', 'Pulmonologist', 'PULMONOLOGIST'),
]

# Sample prices: replace with the clinic's own in /admin/ under Lab test prices.
LAB_PRICES = [('ECG', 300), ('Complete blood count', 400), ('Blood sugar', 150), ('Chest X-ray', 500), ('Lipid profile', 600)]


class Command(BaseCommand):
    help = 'Create the three doctors and the staff accounts named in .env. Safe to run again.'

    def handle(self, *args, **options):
        for name, specialty, prefix in DOCTORS:
            doctor = Doctor.objects.filter(specialty=specialty).first() or Doctor.objects.create(name=name, specialty=specialty)
            user = self._staff(prefix, User.Role.DOCTOR)
            if user and not doctor.user:
                doctor.user = user
                doctor.save(update_fields=['user'])
        for name, price in LAB_PRICES:
            LabTestType.objects.get_or_create(name=name, defaults={'price': price})
        for role in (User.Role.LAB, User.Role.PHARMACY, User.Role.NURSE, User.Role.RECEPTION, User.Role.ADMIN):
            self._staff(role.name, role)
        self.stdout.write(self.style.SUCCESS('Seed complete.'))

    def _staff(self, prefix, role):
        """Return the account if it was created now, otherwise None."""
        phone, password = os.environ.get(f'{prefix}_PHONE'), os.environ.get(f'{prefix}_PASSWORD')
        if not (phone and password):
            self.stdout.write(f'Skipped {prefix.lower()}: set {prefix}_PHONE and {prefix}_PASSWORD in .env.')
        elif not User.objects.filter(Q(phone=phone) | Q(removed_phone=phone)).exists():
            create = User.objects.create_superuser if role == User.Role.ADMIN else User.objects.create_user
            return create(phone, password, role=role)
