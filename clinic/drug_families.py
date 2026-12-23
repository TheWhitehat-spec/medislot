"""Medicine families and Indian brand names for the allergy warning. A starter list, looked up on 23 December 2026.

It is not complete and no pharmacist has checked it. Have one do so before a real clinic relies on it.

To add a medicine, put its name in its family. To add a brand, give what it contains and the page that says so.
Spell names the way WHO does: amoxicillin, cef... and sulfa... . Indian spellings (amoxycillin, ceph..., sulpha...) are understood too.
"""

# Family: (how a sentence calls it, other names for the whole family, medicines in it)
# The members come from the World Health Organization's ATC index, https://atcddd.fhi.no/atc_ddd_index/ (group codes on each line).
# It is a selection: medicines rarely used today are left out.
FAMILIES = {
    # J01CA, J01CE, J01CF, J01CR
    'penicillin': ('a penicillin', 'penicillin', '''amoxicillin ampicillin benzylpenicillin phenoxymethylpenicillin cloxacillin dicloxacillin
        flucloxacillin oxacillin nafcillin piperacillin ticarcillin sultamicillin pivmecillinam mecillinam temocillin'''),
    # J01DB, J01DC, J01DD, J01DE
    'cephalosporin': ('a cephalosporin', 'cephalosporin', '''cefalexin cefazolin cefadroxil cefradine cefoxitin cefuroxime cefaclor cefprozil
        cefotaxime ceftazidime ceftriaxone cefixime cefoperazone cefpodoxime ceftibuten cefdinir cefditoren cefepime cefpirome'''),
    # J01EB, J01EC, J01EE. Antibiotics only. People allergic to these are not expected to react to furosemide, celecoxib and other sulfonamides that are not antibiotics, or to sulfates:
    # https://sps.nhs.uk/articles/choosing-medicines-in-sulfonamide-hypersensitivity/
    'sulfa': ('a sulfa antibiotic', 'sulfa sulfonamide', 'sulfamethoxazole sulfadiazine sulfapyridine sulfadimidine'),
    # M01AB, M01AC, M01AE, M01AG, M01AH, M01AX, and aspirin from N02BA. Reactions often extend to all of them, but paracetamol is usually
    # tolerated, so it is not here: https://pmc.ncbi.nlm.nih.gov/articles/PMC6004000/
    'nsaid': ('an NSAID painkiller', 'nsaid', '''aspirin acetylsalicylic ibuprofen naproxen ketoprofen dexketoprofen flurbiprofen dexibuprofen loxoprofen
        diclofenac aceclofenac indometacin etodolac ketorolac sulindac piroxicam tenoxicam lornoxicam meloxicam mefenamic tolfenamic
        celecoxib etoricoxib parecoxib nimesulide nabumetone'''),
    # J01FA. The evidence that one macrolide allergy means another is weak: https://pubmed.ncbi.nlm.nih.gov/35092578/
    'macrolide': ('a macrolide antibiotic', 'macrolide', 'azithromycin erythromycin clarithromycin roxithromycin spiramycin'),
    # J01MA. Evidence is mixed here too: https://pmc.ncbi.nlm.nih.gov/articles/PMC6789783/
    'quinolone': ('a quinolone antibiotic', 'quinolone fluoroquinolone', '''ciprofloxacin ofloxacin levofloxacin norfloxacin moxifloxacin gatifloxacin
        gemifloxacin prulifloxacin sparfloxacin pefloxacin'''),
}

# Some people allergic to one of these react to the other. Example: NHS Fife lists cephalosporins as "avoid" or "caution" in penicillin allergy,
# https://rightdecisions.scot.nhs.uk/antimicrobial-prescribing-nhs-fife/hospital-guidance/penicillin-allergy
RELATED = [{'penicillin', 'cephalosporin'}]

# Brand or combined medicine: (what it contains that matters here, where that was read)
BRANDS = {
    'cotrimoxazole': ('sulfamethoxazole', 'https://sps.nhs.uk/articles/choosing-medicines-in-sulfonamide-hypersensitivity/'),
    'sulfasalazine': ('sulfapyridine', 'https://sps.nhs.uk/articles/choosing-medicines-in-sulfonamide-hypersensitivity/'),
    'augmentin': ('amoxicillin', 'https://pharmeasy.in/medicines/augmentin-duo-625mg-strip-of-10-tablets-11551/'),
    'clavam': ('amoxicillin', 'https://pharmeasy.in/medicines/clavam-625mg-tablet-41025/'),
    'mox': ('amoxicillin', 'https://www.1mg.com/drugs/Mox-500-mg--44986'),
    'moxikind': ('amoxicillin', 'https://medicaldialogues.in/drugs/mankind/moxikind-cv-amoxycillin-clavulanic-acid'),
    'novamox': ('amoxicillin', 'https://pharmeasy.in/online-medicine-order/novamox-500mg-strip-of-10-capsules-6744'),
    'taxim o': ('cefixime', 'https://www.apollopharmacy.in/medicine/taxim-o-syrup-60-ml'),
    'zifi': ('cefixime', 'https://pharmeasy.in/medicines/zifi-200mg-tablet-10311/'),
    'bactrim': ('sulfamethoxazole', 'https://pharmeasy.in/medicines/bactrim-ds-tablet-36624'),
    'septran': ('sulfamethoxazole', 'https://pharmeasy.in/online-medicine-order/septran-400-80mg-tablet-10-s-214505'),
    'brufen': ('ibuprofen', 'https://www.apollopharmacy.in/medicine/brufen-400mg-tablet'),
    'combiflam': ('ibuprofen paracetamol', 'https://www.sanofi.com/assets/countries/india/docs/consumer-healthcare/for-healthcare-professionals/products-information/Combiflam-Tablets-API---Jan-2026.pdf'),
    'disprin': ('aspirin', 'https://pharmeasy.in/medicines/disprin-regular-325mg-tablet-10-s-213369/'),
    'ecosprin': ('aspirin', 'https://www.apollopharmacy.in/otc/ecosprin-75mg-tablet'),
    'meftal': ('mefenamic', 'https://www.practo.com/medicine-info/meftal-spas-tablet-49826'),
    'voveran': ('diclofenac', 'https://www.apollopharmacy.in/medicine/voveran-50mg-gelaten-coated-tablet'),
    'zerodol': ('aceclofenac', 'https://www.1mg.com/drugs/zerodol-tablet-191575'),
    'azee': ('azithromycin', 'https://www.apollopharmacy.in/medicine/azee-500mg-tablet'),
    'azithral': ('azithromycin', 'https://pharmeasy.in/medicines/azithral-500mg-tab-5-s-183974/'),
    'cifran': ('ciprofloxacin', 'https://www.apollopharmacy.in/medicine/cifran-500mg-tablet'),
    'ciplox': ('ciprofloxacin', 'https://pharmeasy.in/medicines/ciplox-500mg-tablet-40647'),
    'calpol': ('paracetamol', 'https://pharmeasy.in/online-medicine-order/calpol-650mg-strip-of-15-tablets-217263'),
    'crocin': ('paracetamol', 'https://www.apollopharmacy.in/otc/crocin-650mg-tablet'),
    'dolo': ('paracetamol', 'https://pharmeasy.in/medicines/dolo-650mg-strip-of-15-tablets-44140'),
}

# Other names for one medicine, and medicines outside the families that a brand above contains.
SAME_AS = {'acetylsalicylic': 'aspirin', 'asa': 'aspirin', 'acetaminophen': 'paracetamol'}
FULL_NAME = {'mefenamic': 'mefenamic acid', 'tolfenamic': 'tolfenamic acid'}
