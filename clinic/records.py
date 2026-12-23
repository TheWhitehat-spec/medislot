"""Builds a patient's medical history as a Word document."""
from io import BytesIO

from django.conf import settings
from django.utils import timezone
from docx import Document
from docx.shared import Pt

from .models import Appointment

VISITS = [*Appointment.IN_CLINIC, Appointment.Status.COMPLETED]


def _table(doc, rows, header=False):
    table = doc.add_table(rows=0, cols=len(rows[0]))
    table.style = 'Table Grid'
    for i, row in enumerate(rows):
        for cell, value in zip(table.add_row().cells, row):
            run = cell.paragraphs[0].add_run(str(value))
            run.bold = header and i == 0
    return table


def _labelled(doc, label, text):
    p = doc.add_paragraph()
    p.add_run(f'{label}: ').bold = True
    p.add_run(text or 'Not recorded')


def _new_document(title):
    doc = Document()
    doc.styles['Normal'].font.name = 'Calibri'
    doc.styles['Normal'].font.size = Pt(11)
    doc.core_properties.title = title
    doc.core_properties.author = settings.CLINIC_NAME
    doc.add_heading(settings.CLINIC_NAME, 0)
    doc.add_heading(title, 1)
    return doc


def _finish(doc, patient):
    doc.sections[0].footer.paragraphs[0].text = (
        f'Patient ID {patient.uid}. Generated {timezone.localtime():%d %b %Y, %I:%M %p}.')
    out = BytesIO()
    doc.save(out)
    return out.getvalue()


def build_record(patient):
    doc = _new_document('Medical record')
    _table(doc, [
        ['Patient ID', patient.uid], ['Name', patient.name],
        ['Date of birth', f'{patient.dob:%d %b %Y} (age {patient.age})'], ['Mobile', patient.phone],
        ['Allergies', patient.allergy_note.removeprefix('Allergies: ')],
    ])

    visits = patient.appointments.filter(status__in=VISITS).select_related('doctor', 'record', 'vitals').prefetch_related(
        'payments', 'record__prescriptions', 'lab_tests')
    doc.add_heading('Visits', 1)
    if not visits:
        doc.add_paragraph('No visits recorded yet.')
    for visit in visits:
        doc.add_heading(f'{visit.date:%d %b %Y}: {visit.doctor.name}, {visit.doctor.specialty}', 2)
        _labelled(doc, 'Clinical requirement', visit.reason)
        vitals = getattr(visit, 'vitals', None)
        if vitals:
            _labelled(doc, 'Vitals', ', '.join(f'{label} {value}' for label, value in vitals.readings))
        record = getattr(visit, 'record', None)
        _labelled(doc, 'Clinical notes', record and record.clinical_notes)
        _labelled(doc, 'Diagnosis', record and record.diagnosis)
        _labelled(doc, 'Treatment', record and record.treatment)
        if record and record.outcome:
            _labelled(doc, 'Referral', f'{record.get_outcome_display()}. {record.referral_details}')
        medicines = list(record.prescriptions.all()) if record else []
        if medicines:
            doc.add_paragraph().add_run('Prescription').bold = True
            _table(doc, [['Medicine', 'Dosage', 'Frequency', 'Duration']] + [
                [m.medicine, m.dosage, m.frequency, m.duration] for m in medicines], header=True)
            doc.add_paragraph()
        tests = list(visit.lab_tests.all())
        if tests:
            doc.add_paragraph().add_run('Lab tests').bold = True
            _table(doc, [['Test', 'Result']] + [
                [t.name, t.result if t.result_at else
                 'Done at an outside lab' if t.place == t.Place.OUTSIDE else 'Result not received yet'] for t in tests], header=True)
            doc.add_paragraph()
        paid = visit.paid_payment
        if paid:
            _labelled(doc, 'Payment', f'Rs. {paid.amount}, {paid.get_method_display()}, receipt {paid.pk}')

    return _finish(doc, patient)
