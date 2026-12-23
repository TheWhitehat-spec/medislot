"""Does a medicine match something on the patient's allergy list?

It checks the name itself, the brand's contents and the family, using the short list in drug_families.py. No warning does not mean safe.
"""
import re
from difflib import SequenceMatcher
from functools import lru_cache

from .drug_families import BRANDS, FAMILIES, FULL_NAME, RELATED, SAME_AS

# Words in either text that do not name a substance.
IGNORE = set('''allergy allergic allergies rash reaction reactions hives itching itchy swelling swollen anaphylaxis intolerance breathing breathless
vomiting nausea severe mild face skin lips throat eyes body child childhood since after when with from and the not all any other type causes gets
drug drugs medicine medicines tablet tablets capsule capsules syrup injection cream ointment drops gel spray inhaler acid sodium potassium
hydrochloride sulfate sulfite forte plus extra tab cap inj food foods antibiotic antibiotics'''.split())
LISTED = 'It is on the allergy list.'
SPELLING = (('amoxy', 'amoxi'), ('ceph', 'cef'), ('sulph', 'sulf'), ('indometh', 'indomet'))

FAMILY_OF = {name: family for family, (_, _, names) in FAMILIES.items() for name in names.split()}


def _spell(text):
    text = re.sub(r'\bco[- ]trimoxazole', 'cotrimoxazole', text.lower())
    for indian, who in SPELLING:
        text = text.replace(indian, who)
    return text


ALIASES = {_spell(alias): family for family, (_, aliases, _) in FAMILIES.items() for alias in aliases.split()}
KNOWN = {*FAMILY_OF, *ALIASES, *(b for b in BRANDS if ' ' not in b), *SAME_AS, *(w for contains, _ in BRANDS.values() for w in contains.split())}


def _close(a, b):
    """A spelling mistake. The first letters must agree: clotrimazole is not co-trimoxazole."""
    return min(len(a), len(b)) > 5 and a[:2] == b[:2] and SequenceMatcher(None, a, b).ratio() >= .88


@lru_cache(maxsize=2000)
def _correct(word):
    return max((k for k in KNOWN if _close(word, k)), key=lambda k: SequenceMatcher(None, word, k).ratio(), default=word)


def _words(text):
    """The words that may name a medicine, with small spelling mistakes in known names put right."""
    found = []
    for word in re.findall(r'[a-z0-9]+', _spell(text)):
        if len(word) > 5 and word.endswith('s') and word not in KNOWN:
            word = word[:-1]
        if word in IGNORE or word[0].isdigit():
            continue
        if word not in KNOWN:
            word = _correct(word)
        found.append(word)
    return found


def _read(text):
    """({medicine: brand it came in, or ''}, families named as a whole, words we do not know)"""
    words, medicines, families, unknown = _words(text), {}, set(), set()
    joined = f" {' '.join(words)} "
    for brand, (contains, _) in BRANDS.items():
        if f' {brand} ' in joined:
            medicines.update({name: brand for name in contains.split()})
    for word in words:
        if word in ALIASES:
            families.add(ALIASES[word])
        elif word in FAMILY_OF or word in SAME_AS or word in KNOWN and word not in BRANDS:
            medicines[SAME_AS.get(word, word)] = ''
        elif word not in BRANDS and len(word) > 2:
            unknown.add(word)
    return medicines, families, unknown


def reason(allergies, medicine):
    """A sentence saying why this medicine may be a problem, or '' if nothing on the list matches."""
    listed, listed_families, listed_unknown = _read(allergies)
    given, given_families, given_unknown = _read(medicine)
    for name, brand in given.items():
        if name in listed:
            return f'{brand.title()} contains {FULL_NAME.get(name, name)}.' if brand else LISTED
    # Words the list does not know: the same word, or one inside the other.
    if any(a == b or len(a) > 4 and a in b or _close(a, b) for a in listed_unknown for b in given_unknown):
        return LISTED
    listed_families = listed_families | {FAMILY_OF[name] for name in listed if name in FAMILY_OF}
    named = [(name, brand, FAMILY_OF[name]) for name, brand in given.items() if name in FAMILY_OF] + [('', '', f) for f in given_families]
    for name, brand, family in named:
        full = FULL_NAME.get(name, name)
        is_a = (f'{brand.title()} contains {full}, {FAMILIES[family][0]}.' if brand else
                f'{full.capitalize()} is {FAMILIES[family][0]}.' if name else f'It is {FAMILIES[family][0]}.')
        if family in listed_families:
            return is_a if name else LISTED
        for pair in RELATED:
            if family in pair and pair & listed_families:
                return f'{is_a} Some people allergic to {(pair - {family}).pop()}s also react to these.'
    return ''


def clashes(record):
    """[{name, reason}] for the medicines prescribed in this visit that match the patient's allergy list, each name once."""
    listed = record.appointment.patient.allergies
    if not listed:
        return []
    names = {m.medicine.strip().lower(): m.medicine.strip() for m in record.prescriptions.order_by('id')}
    return [{'name': name, 'reason': why} for name in names.values() if (why := reason(listed, name))]
