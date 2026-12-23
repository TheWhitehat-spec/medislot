"""Medimo for doctors: answers questions about one patient's record.

Medimo picks the known words out of a question, finds the lines of the record that match, and quotes them with
a link to their visit. It runs on this computer with no AI service, so it costs nothing, sends nothing out and
cannot make anything up. To teach it a new word, add it to KINDS, VITALS or SAME below.
The last question is kept in memory for half an hour, so that "and before that?" works.
"""
import re
from dataclasses import dataclass, field, replace
from datetime import date, timedelta
from difflib import get_close_matches

from django.core.cache import cache
from django.utils import timezone

from . import allergies
from .drug_families import BRANDS, SAME_AS
from .models import Appointment

REMEMBER = 30 * 60
BUTTONS = {'summary': 'Summary', 'last visit': 'Last visit', 'medicines': 'Medicines', 'lab results': 'Lab results', 'vitals': 'Vitals'}

# What a question is about: kind of line -> words that mean it.
KINDS = {kind: set(words.split()) for kind, words in {
    'medicine': 'prescribe prescribes prescribing medicine medicines medication medications meds drug drugs tablet tablets pill pills prescription prescriptions prescribed dose dosage',
    'lab': 'lab labs laboratory test tests tested report reports result results investigation investigations scan scans',
    'vitals': 'vitals vital reading readings checks',
    'diagnosis': 'diagnosis diagnoses diagnosed disease diseases condition conditions illness problem problems',
    'treatment': 'treatment treatments treated therapy plan',
    'reason': 'reason reasons complaint complaints complained complaining symptom symptoms',
    'notes': 'notes note',
    'referral': 'referral referrals referred refer',
}.items()}
VITALS = {word: label for label, words in {
    'BP': 'bp pressure', 'Pulse': 'pulse heartbeat', 'Temperature': 'temperature temp', 'SpO2': 'spo2 oxygen saturation', 'Weight': 'weight weigh weighs weighed',
}.items() for word in words.split()}
MEASURES = {'BP': 'systolic', 'Pulse': 'pulse', 'Temperature': 'temperature', 'SpO2': 'spo2', 'Weight': 'weight'}
ALLERGY = 'allergy allergic allergies rash reaction reacted hives itching anaphylaxis intolerance intolerant swelling'
# Words that mean the same thing in a record, so asking for one also finds the others.
SAME = [set(words.split()) for words in (
    'sugar glucose hba1c diabetes diabetic', 'bp hypertension hypertensive', 'fever temperature febrile pyrexia', 'heart cardiac cardiologist', 'lung lungs pulmonologist',
    'hospital admission admitted referral',
    'cholesterol lipid ldl hdl triglyceride triglycerides', 'xray radiograph', 'cbc haemoglobin hemoglobin', 'ecg ekg electrocardiogram', ALLERGY,
    'family father mother parent parents brother sister son daughter grandfather grandmother',
    'vomit vomiting nausea', 'pain ache aching painful', 'breath breathless breathlessness breathing dyspnoea dyspnea', 'kidney renal',
    'liver hepatic', 'smoke smoker smoking tobacco', 'alcohol drinking drinks', 'surgery operation surgical', 'pregnant pregnancy',
    'asthma asthmatic', 'wheeze wheezing wheezy', 'anaemia anaemic anemia anemic', 'epilepsy epileptic seizure seizures', 'arthritis arthritic', 'obesity obese overweight',
    'thyroid hypothyroid hypothyroidism', 'thyroid hyperthyroid hyperthyroidism', 'depression depressed', 'anxiety anxious', 'constipation constipated',
    'dizzy dizziness giddy giddiness vertigo', 'tired tiredness fatigue', 'stomach abdomen abdominal gastric')]
PHRASES = {r'blood pressure': 'bp', r'heart rate|pulse rate': 'pulse', r'x[- ]?rays?': 'xray', r'complete blood count': 'cbc',
           r'spo ?2|o2 sat\w*': 'spo2', r'follow[- ]?ups?': 'followup', r'taxim[- ]?o': 'taximo',
           r'co[- ]?trimoxazole': 'cotrimoxazole'}
# What a brand contains, or the usual name of a medicine: from the list the allergy warning uses.
CONTENTS = {**{brand.replace(' ', ''): set(contains.split()) for brand, (contains, _) in BRANDS.items()}, **{name: {usual} for name, usual in SAME_AS.items()}}
WRITTEN = {brand.replace(' ', ''): brand for brand in BRANDS}  # taximo -> taxim o
MEDICINES = {*CONTENTS, *(name for contains in CONTENTS.values() for name in contains)}
CHANGE = set('change changed changes changing difference different compare compared comparison better worse improved improving trend trends'.split())
SUMMARY = set('summary summarise summarize summarised overview brief history everything record records'.split())
VISIT = set('visit visits visited appointment appointments consultation consultations came come seen saw'.split())
NEWEST, OLDEST = set('last latest recent recently newest current currently now today'.split()), set('first earliest oldest'.split())
EARLIER = set('before previous previously earlier prior'.split())
MONTHS = {name: i for i, names in enumerate(('january jan', 'february feb', 'march mar', 'april apr', 'may', 'june jun', 'july jul', 'august aug',
                                             'september sep sept', 'october oct', 'november nov', 'december dec'), 1) for name in names.split()}
NUMBERS = {'two': 2, 'three': 3, 'four': 4, 'five': 5, 'six': 6}
HELLO = set('hi hello hey thanks thank ok okay help good morning afternoon evening medimo'.split())
IGNORE = set('''a an the and or but of for to in on at by with from about into over any all some every each this that these those it its they them
their he him his she her hers we us our you your i me my mine is are was were be been being am do does did done has have had having will would
could can may might must should shall what whats when where which who whom whose why how many much often times time there here then than so if not no
yes please show tell give gave given get got getting find list see look check want need know say says said mention mentioned mentions recorded
known patient patients patients' person doctor doctors dr ever still taken take takes taking took use used using using put like also just only more most
other another since until during after ago date dates day days week weeks month months year years long far high low normal level levels value values
going happened happen feel feeling felt suffer suffering suffered suffers old name detail details information info clinic start started stop stopped
write wrote written go goes went gone two three four five six wrong think increase increased reduce reduced decrease safe safely ok advice advise recommend suggest best option about correct right current
medical anything something nothing else s t re ve ll d m type kind out up down as were made make'''.split())
ASKS_ADVICE = re.compile(
    r"\b(should|shall) (i|we|he|she|they|the patient)\b|\b(can|could|may) (i|we|he|she|they|the patient) (safely )?(give|prescribe|take|start|stop|use|increase|reduce|combine|switch)\b"
    r"|\b(can|could|may) (he|she|they|the patient) have\b"
    r"|\b(is|are) \w+( \w+)? (safe|ok|okay|suitable)\b|\bsafe (to|for)\b|\b(recommend|suggest|advise|interact\w*)\b|\bwhat('s| is) wrong\b|\bdo you think\b|\bdiagnose\b"
    r"|\bbest (medicine|drug|treatment|option)\b|\bwhat (can|do) (i|we) (give|prescribe|do)\b")
ASKS_ABOUT_GIVING = re.compile(r'\b(give|prescribe|take|start|safe|medicine|drug|combine|interact\w*|switch|use|have)\b')


@dataclass
class Fact:
    visit: Appointment
    kind: str
    label: str
    value: str

    @property
    def text(self):
        return self.value if self.kind == 'medicine' else f'{self.label} {self.value}' if self.kind == 'vitals' else f'{self.label}: {self.value}'


@dataclass
class Asked:
    """What a question comes down to."""
    kinds: set = field(default_factory=set)
    vitals: set = field(default_factory=set)
    words: list = field(default_factory=list)
    flags: set = field(default_factory=set)  # newest, oldest, earlier, change, summary, visit, why, who, count, hello
    since: date | None = None
    year: int | None = None
    month: int | None = None
    limit: int = 0
    doctors: set = field(default_factory=set)

    @property
    def subject(self):
        return bool(self.kinds or self.vitals or self.words)


def _line(text, *visits, heading=False):
    return {'text': text, 'visits': list(visits), 'heading': heading}


def _day(visit):
    return f'{visit.date:%d %b %Y}'.lstrip('0')


def _facts(visit):
    yield Fact(visit, 'reason', 'Reason for visit', visit.reason)
    record = getattr(visit, 'record', None)
    if record:
        for kind, label, value in (('diagnosis', 'Diagnosis', record.diagnosis), ('notes', 'Clinical notes', record.clinical_notes),
                                   ('treatment', 'Treatment', record.treatment)):
            if value.strip():
                yield Fact(visit, kind, label, value.strip())
        for m in record.prescriptions.all():
            yield Fact(visit, 'medicine', 'Medicine', f'{m.medicine} {m.dosage}, {m.frequency}, {m.duration}')
        if record.outcome:
            yield Fact(visit, 'referral', 'Referral', f'{record.get_outcome_display()}. {record.referral_details}'.strip())
    for test in visit.lab_tests.all():  # a result shows only once the lab has sent it
        yield Fact(visit, 'lab', test.name, test.result if test.result_at else f'no result yet ({test.progress.lower()})')
    if hasattr(visit, 'vitals'):
        for label, value in visit.vitals.readings:
            yield Fact(visit, 'vitals', label, value)


# Reading the question

def _tokens(text):
    text = text.lower().replace('’', "'")
    for phrase, word in PHRASES.items():
        text = re.sub(rf'\b(?:{phrase})\b', word, text)
    return re.findall(r'[a-z0-9]+', text)


def _stem(word):
    for indian, who in allergies.SPELLING:  # amoxycillin and amoxicillin
        word = word.replace(indian, who)
    for ending in ('ies', 'ing', 'es', 'ed', 's'):
        if word.endswith(ending) and len(word) - len(ending) >= 4:
            return word[:-len(ending)] + ('y' if ending == 'ies' else '')
    return word


def _alike(word):
    """The word, its other forms, and the words that mean the same."""
    found = {_stem(word)}
    contents = CONTENTS.get(word, {_stem(word)})  # a brand finds its ingredients, and an ingredient the brands that contain it
    found |= {_stem(w) for w in contents if w in MEDICINES} | {_stem(brand) for brand, inside in CONTENTS.items() if inside & contents}
    for group in SAME:
        if word in group or _stem(word) in {_stem(w) for w in group}:
            found |= {_stem(w) for w in group}
    return found


def _read(question, visits, patient, today):
    asked, text = Asked(), question.lower()
    tokens = _tokens(question)
    names = set(_tokens(patient.name))
    doctors = {}
    for visit in visits:
        for word in [*_tokens(visit.doctor.name), *_tokens(visit.doctor.specialty)]:
            if word not in IGNORE and len(word) > 2:
                doctors.setdefault(word, set()).add(visit.doctor_id)
    same = {_stem(w) for group in SAME for w in group}
    known = {*VITALS, *CHANGE, *SUMMARY, *VISIT, *NEWEST, *OLDEST, *EARLIER, *(w for words in KINDS.values() for w in words), *(w for g in SAME for w in g)}
    in_record = {w for visit in visits for fact in _facts(visit) for w in _tokens(fact.text)}
    if re.search(r'\bwhy\b|\breason for (giving|prescribing)\b', text):
        asked.flags.add('why')
    if re.search(r'\bwho\b|\bwhich doctors?\b', text):
        asked.flags.add('who')
    if re.search(r'\bhow (many|often)\b', text):
        asked.flags.add('count')
    period = re.search(r'\b(\d+|two|three|four|five|six|a|one)?\s*(day|week|month|year)s?\b', text)
    if period and re.search(r'\b(last|past|within|since)\b', text):
        n = period[1] or '1'
        n = NUMBERS.get(n) or (int(n) if n.isdigit() else 1)
        asked.since = today - timedelta(days=min(n, 100) * {'day': 1, 'week': 7, 'month': 31, 'year': 366}[period[2]])
    several = re.search(r'\b(?:last|latest|recent|past) (\d+|two|three|four|five|six)\b(?! (?:day|week|month|year))', text)
    if several:
        asked.limit = NUMBERS.get(several[1]) or min(int(several[1]), 100)
    for i, word in enumerate(tokens):
        if (word in names and word not in known) or (word in IGNORE and word != 'may'):
            continue
        if word.isdigit():
            if len(word) == 4 and word.startswith(('19', '20')):
                asked.year = int(word)
            continue
        if word in MONTHS and (word not in ('may', 'mar') or i and tokens[i - 1] in ('in', 'last', 'since', 'during')):
            asked.month = MONTHS[word]
            continue
        if word in IGNORE:  # "may" that is not the month
            continue
        if word not in known and word not in MEDICINES and _stem(word) not in same and word not in in_record and word not in doctors and word not in HELLO and len(word) > 4:
            word = next(iter(get_close_matches(word, known, 1, .85)), word)  # a spelling mistake in a common word
        if word in doctors and word not in in_record:
            asked.doctors |= doctors[word]
            continue
        kind = next((k for k, words in KINDS.items() if word in words), None)
        if kind:
            asked.kinds.add(kind)
        elif word in VITALS:
            asked.vitals.add(VITALS[word])
        elif word in EARLIER:
            asked.flags.add('earlier')
        elif word in NEWEST:
            asked.flags.add('newest')
        elif word in OLDEST:
            asked.flags.add('oldest')
        elif word in CHANGE:
            asked.flags.add('change')
        elif word in SUMMARY:
            asked.flags.add('summary')
        elif word in VISIT:
            asked.flags.add('visit')
        elif word in HELLO:
            asked.flags.add('hello')
        elif word not in asked.words:
            asked.words.append(word)
    if re.search(r'\b(any|ever|has|have|had)\b.*\bbefore\b(?! (that|this|then))', text):
        asked.flags.discard('earlier')  # "has she had it before?" asks about all visits, not the one before the last
    if asked.words and not set(tokens) & (KINDS['diagnosis'] - {'problem', 'problems'}):
        asked.kinds.discard('diagnosis')  # "stomach problems" may be in the notes only
    if asked.vitals:
        asked.kinds.discard('vitals')  # "bp readings" means BP only
    if 'BP' in asked.vitals and 'blood' in asked.words:
        asked.words.remove('blood')
    if asked.since or asked.limit:
        asked.flags.discard('newest')
    return asked


# Finding the lines

def _in_scope(visits, asked):
    return [v for v in visits if (not asked.since or v.date >= asked.since) and (not asked.year or v.date.year == asked.year)
              and (not asked.month or v.date.month == asked.month) and (not asked.doctors or v.doctor_id in asked.doctors)]


def _search_words(fact):
    """The visit's specialty counts as part of its reason, so "heart" finds what the cardiologist saw."""
    return {_stem(w) for w in _tokens(f'{fact.text} {fact.visit.doctor.specialty if fact.kind == "reason" else ""}')}


def _match(facts, words, guess=False):
    """(facts, note): those with every word, else those with any of them. The note says when it is not an exact match."""
    if not words:
        return facts, ''
    stems = [_search_words(f) for f in facts]
    everything, groups, note = set().union(*stems), [_alike(w) for w in words], ''
    for i, word in enumerate(words):
        if guess and not groups[i] & everything and len(word) > 4:
            close = get_close_matches(_stem(word), everything, 1, .84)
            if close:  # say so: two medicines can have almost the same name
                groups[i], note = {close[0]}, f'I did not find “{word}”. The closest word in the record is “{close[0]}”.'
    whole = [f for f, s in zip(facts, stems) if all(g & s for g in groups)]
    if whole:
        return whole, note
    part = [f for f, s in zip(facts, stems) if any(g & s for g in groups)]
    return part, note or (f'No single line mentions all of “{" ".join(words)}”. These mention part of it.' if part else '')


def _find(asked, facts):
    """The lines a question is about, looking in the closest place first."""
    if not asked.kinds and not asked.vitals:
        found, note = _match(facts, asked.words)
        return (found, note) if found and not note else _match(facts, asked.words, guess=True)
    chosen = [f for f in facts if f.kind in asked.kinds or (f.kind == 'vitals' and f.label in asked.vitals)]
    found, note = _match(chosen, asked.words)
    if found and not note:
        return found, ''
    about, partly = _match(facts, asked.words)
    if about and not partly and 'lab' not in asked.kinds:  # "treatment for diabetes": the treatment from visits about diabetes
        visits = {f.visit.pk for f in about}
        nearby = [f for f in chosen if f.visit.pk in visits]
        if nearby:
            return nearby, f'From the visits that mention “{" ".join(asked.words)}”:'
        return about, ''
    if found:
        return found, note
    found, note = _match(chosen, asked.words, guess=True)
    return (found, note) if found else _match(facts, asked.words, guess=True)


def _show(facts):
    """One line for each fact. Vital checks from the same visit share a line."""
    lines = []
    for fact in facts:
        if fact.kind == 'vitals' and lines and lines[-1]['kind'] == 'vitals' and lines[-1]['visits'] == [fact.visit]:
            lines[-1]['text'] += f', {fact.text}'
        else:
            lines.append({**_line(fact.text, fact.visit), 'kind': fact.kind})
    return lines


def _compare(label, new, old):
    shown = [dict(v.vitals.readings)[label] for v in (old, new)]
    by = getattr(new.vitals, MEASURES[label]) - getattr(old.vitals, MEASURES[label])
    moved = ' (no change)' if shown[0] == shown[1] else '' if label == 'BP' or not by else f" ({'up' if by > 0 else 'down'} {abs(by)})"
    return [_line(f'{label}: {shown[0]}, then {shown[1]}{moved}', new, old)]


def _changes(visits, only=()):
    """What moved between the two newest visits that have readings, and between the two newest prescriptions."""
    if only:  # one or two checks by name: from the first reading to the newest, then every reading
        lines = []
        for label in sorted(only):
            facts = [f for v in visits for f in _facts(v) if f.kind == 'vitals' and f.label == label]
            if len(facts) > 1:
                lines += _compare(label, facts[0].visit, facts[-1].visit)
            lines += _show(facts)
        return lines or [_line(f"No reading is recorded for {', '.join(sorted(only))}.")]
    lines = []
    measured = [v for v in visits if hasattr(v, 'vitals') and v.vitals.readings]
    for label in MEASURES:
        having = [v for v in measured if label in dict(v.vitals.readings)][:2]
        if len(having) == 2:
            lines += _compare(label, *having)
    given = [v for v in visits if hasattr(v, 'record') and v.record.prescriptions.all()][:2]
    if len(given) == 2:
        new, old = ({m.medicine.strip().lower(): m.medicine for m in v.record.prescriptions.all()} for v in given)
        for title, names in (('New medicine', [new[k] for k in new if k not in old]), ('Not prescribed again', [old[k] for k in old if k not in new])):
            if names:
                lines.append(_line(f"{title}: {', '.join(names)}", *given))
    return lines or [_line('There are not two visits to compare yet.')]


REACTION = 'The visits also mention a possible reaction:'


def _allergies(visits):
    """The nurse's answer, then anything in the notes that may be a reaction, in case the two disagree."""
    found, _ = _match([f for v in visits for f in _facts(v)], ['allergy'])
    return [_line(visits[0].patient.allergy_note), *([_line(REACTION), *_show(found)] if found else [])]


def _with_allergies(asked, lines, visits):
    """Puts the nurse's answer first when the question is about allergies or about something on that list."""
    allergy, listed = {_stem(w) for w in ALLERGY.split()}, {_stem(w) for w in _tokens(visits[0].patient.allergies)}
    about = [w for w in asked.words if _alike(w) & allergy]
    others = [w for w in asked.words if w not in about and not _alike(w) & listed]
    named = [WRITTEN.get(w, w) for w in asked.words if w not in about]
    why = allergies.reason(visits[0].patient.allergies, ' '.join(named)) if named else ''
    if why and why != allergies.LISTED:  # not on the list by name, but the same family or a brand of it
        found = [line for line in lines if line['visits']]
        lines = [line for line in lines if line.get('kind') != 'contents']  # the reason says it
        return [_line(visits[0].patient.allergy_note), _line(why), *(lines if found else [])]
    if about and len(about) == len(asked.words) and not asked.vitals:
        return _allergies(visits)
    if not about and len(others) == len(asked.words):
        return lines
    if not others and not any(line['visits'] for line in lines):
        lines = []  # the list answers it, so "I found nothing" would be wrong
    return [_line(visits[0].patient.allergy_note), *lines]


def _summary(visits):
    facts = [f for v in visits for f in _facts(v)]
    lines = [_line(f"{len(visits)} visit{'s' if len(visits) > 1 else ''}, {'from ' + _day(visits[-1]) + ' to ' if len(visits) > 1 else 'on '}{_day(visits[0])}.")]

    def section(title, found):
        if found:
            lines.extend([_line(title, heading=True), *found])

    section('Allergies', _allergies(visits))
    if visits[0].status != Appointment.Status.COMPLETED:
        section('This visit', _show([f for f in _facts(visits[0]) if f.kind in ('reason', 'vitals')]))
    diagnoses = {}
    for f in facts:
        if f.kind == 'diagnosis':
            diagnoses.setdefault(f.value.lower(), (f.value, []))[1].append(f.visit)
    section('Diagnoses', [_line(text, *seen) for text, seen in diagnoses.values()])
    section('Medicines last prescribed', _show(_newest([f for f in facts if f.kind == 'medicine'])))
    tests = {}
    for f in facts:
        if f.kind == 'lab':
            tests.setdefault(f.label.lower(), f)
    section('Latest lab results', _show(tests.values()))
    if len(visits) > 1:
        section('What changed', _changes(visits))
    section('Referrals', _show([f for f in facts if f.kind == 'referral']))
    return lines


def _newest(facts):
    return [f for f in facts if f.visit == facts[0].visit] if facts else []


def _help():
    return [_line('I can find anything written in this record. Try one of these:'),
            *(_line(example) for example in ('“When was the last sugar test?”', '“Has the patient had chest pain?”', '“What did the cardiologist prescribe?”',
                         '“How has the weight changed?”', '“Medicines in 2025”, then “why?” or “and before that?”'))]


# Answering

def _memory(doctor, patient):
    return f'medimo:{doctor.pk}:{patient.pk}'


def start_again(doctor, patient):
    cache.delete(_memory(doctor, patient))


def answer(doctor, patient, visits, question):
    """[{text, heading, visits}] for the doctor to read. Newest visit first."""
    visits, key = list(visits), _memory(doctor, patient)
    if not visits:
        return [_line('There are no visits in this record yet.')]
    if not _tokens(question) and question.strip():
        return [_line('I only understand English for now. Please type the question in English.')]
    if re.search(r'^\W*(thanks|thank you|ok|okay)( (medimo|very much|so much|a lot))*\W*$', question.lower()):
        return [_line('You are welcome, Doctor.')]
    if re.search(r'\bhow old\b|\bage\b', question.lower()):
        return [_line(f'The patient is {patient.age} years old.')]
    asked, before = _read(question, visits, patient, timezone.localdate()), cache.get(key)
    short = len(_tokens(question)) <= 4 or re.match(r'\s*(and|what about|how about)\b', question.lower())
    follows = before and short and not asked.subject and not asked.flags & {'summary', 'visit', 'hello', 'change'} and (
        asked.flags or asked.year or asked.month or asked.since or asked.doctors or asked.limit)
    scope = visits
    if follows:
        earlier_asked, shown = before
        asked = replace(asked, kinds=earlier_asked.kinds, vitals=earlier_asked.vitals, words=earlier_asked.words,
                        flags=asked.flags | (earlier_asked.flags & {'visit'}))
        if 'earlier' in asked.flags and shown[-1] in {v.pk for v in visits}:
            scope = visits[[v.pk for v in visits].index(shown[-1]) + 1:]
            asked.flags = (asked.flags - {'earlier'}) | {'newest'}
        elif asked.flags & {'why', 'who'}:
            scope = [v for v in visits if v.pk in shown]
    lines = _with_allergies(asked, _reply(asked, _in_scope(scope, asked), visits, follows), visits)
    if ASKS_ADVICE.search(question.lower()):
        lines = lines if asked.subject else []
        if ASKS_ABOUT_GIVING.search(question.lower()):
            lines += [line for line in _allergies(visits) if line not in lines]
            if lines[-1]['text'] == REACTION:  # those lines are already shown
                lines.pop()
        lines.insert(0, _line('That is for you to decide, so I will not guess. ' + (
            'This is what the record says:' if lines else 'I can show you what the record says.')))
    if re.search(r'\b(taking|takes|still|now|currently)\b', question.lower()) and any(line.get('kind') == 'medicine' for line in lines):
        lines.append(_line('This is what was prescribed. The record cannot show whether the patient still takes it.'))
    shown = list(dict.fromkeys(v.pk for line in lines for v in line['visits']))
    if shown:
        shown.sort(key=[v.pk for v in visits].index)
        cache.set(key, (asked, shown), REMEMBER)
    return lines


def _reply(asked, scope, visits, follows):
    flags = asked.flags
    if not scope:
        return [_line('There is nothing earlier in the record.' if follows and 'newest' in flags else 'There are no visits that match that.')]
    facts = [f for v in scope for f in _facts(v)]
    if 'change' in flags and not asked.words and not asked.kinds - {'vitals'}:
        return _changes(scope, asked.vitals)
    if not asked.subject:
        if 'summary' in flags:
            return _summary(scope)
        if 'who' in flags or 'visit' in flags or 'count' in flags:
            return _visit_lines(asked, scope)
        if asked.doctors and not flags:  # "what did the cardiologist say?"
            return [line for v in scope for line in [_line(f'{v.doctor.name}, {v.doctor.specialty}', v), *_show(_facts(v))]]
        if flags & {'newest', 'oldest', 'earlier'} or asked.year or asked.month or asked.since or asked.doctors or asked.limit:
            return _visit_lines(asked, scope)
        return _help()
    found, note = _find(asked, facts)
    if not found:
        what = ' '.join(WRITTEN.get(w, w) for w in asked.words) or ', '.join([*sorted(asked.kinds - {'vitals'}), *sorted(asked.vitals)]) or 'vitals'
        where = f'all {len(visits)} visits' if len(scope) == len(visits) > 1 else f'{len(scope)} of the {len(visits)} visits' if len(visits) > 1 else 'the only visit'
        return [_line(f'I looked through {where} and found nothing about “{what}”. That does not mean the answer is no.'), *_contents(asked.words)]
    # "last cholesterol" means the newest result, not the newest line that mentions cholesterol
    tests = [f for f in found if f.kind == 'lab' and all(_alike(w) & {_stem(t) for t in _tokens(f.label)} for w in asked.words)]
    if asked.words and tests and (flags & {'newest', 'earlier', 'oldest'} or asked.limit):
        found = tests
    # Found through what a brand contains: say so, and never name a doctor or a reason for the brand itself.
    missing = [w for w in asked.words if w in MEDICINES and not any(_stem(w) in _search_words(f) for f in found)]
    if missing:
        flags = flags - {'who', 'why', 'count'}
    elif flags & {'who', 'why', 'count'}:
        found = [f for f in found if all(_stem(w) in _search_words(f) for w in asked.words if w in MEDICINES)] or found
    if flags & {'newest', 'earlier'}:
        if 'earlier' in flags:  # "the previous test": the one before the newest
            found = [f for f in found if f.visit != found[0].visit]
            if not found:
                return [_line('There is nothing earlier in the record.')]
        found = _newest(found)
    elif 'oldest' in flags:
        found = [f for f in found if f.visit == found[-1].visit]
    elif asked.limit:
        keep = list(dict.fromkeys(f.visit.pk for f in found))[:asked.limit]
        found = [f for f in found if f.visit.pk in keep]
    seen = list(dict.fromkeys(f.visit for f in found))
    top = [*([_line(note)] if note else []), *_contents(missing)]
    if 'who' in flags:
        return [*top, *(_line(f'{v.doctor.name}, {v.doctor.specialty}', v) for v in seen)]
    if 'why' in flags:
        return [*top, *_show([f for v in seen for f in _facts(v) if f.kind in ('reason', 'diagnosis')])]
    if 'count' in flags:
        top.append(_line(f"Found in {len(seen)} visit{'s' if len(seen) > 1 else ''}:"))
    return [*top, *_show(found)]


def _contents(words):
    brands = {brand.replace(' ', ''): (brand, contains) for brand, (contains, _) in BRANDS.items()}
    return [{**_line(f"{brands[w][0].title()} contains {' and '.join(allergies.FULL_NAME.get(n, n) for n in brands[w][1].split())}, so I looked for that too."), 'kind': 'contents'}
            for w in words if w in brands]


def _visit_lines(asked, scope):
    flags = asked.flags
    closed = [v for v in scope if v.status == Appointment.Status.COMPLETED]
    if flags & {'newest', 'earlier'} and 'count' not in flags and 'who' not in flags:
        if not closed:
            return [_line('There is no earlier visit. This is the first one.')]
        return [_line(f'{_day(closed[0])} with {closed[0].doctor.name}, {closed[0].doctor.specialty}', closed[0]), *_show(_facts(closed[0]))]
    if 'oldest' in flags:
        return [_line(f'{_day(scope[-1])} with {scope[-1].doctor.name}, {scope[-1].doctor.specialty}', scope[-1]), *_show(_facts(scope[-1]))]
    if flags & {'newest', 'earlier'} and closed:
        scope = closed[:1]
    scope = scope[:asked.limit or None]
    top = [_line(f"{len(scope)} visit{'s' if len(scope) > 1 else ''}:")] if 'count' in flags else []
    if 'why' in flags:
        return [*top, *_show([f for v in scope for f in _facts(v) if f.kind in ('reason', 'diagnosis')])]
    return [*top, *(_line(f'{v.doctor.name}, {v.doctor.specialty}: {v.reason}', v) for v in scope)]
