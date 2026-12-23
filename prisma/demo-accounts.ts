/** Demo data for local use only. Sign-in details for demo patients live only here. */
/** Names and specialties match the staff side of MediSlot 2.0. */
export const DEMO_DOCTORS = [
  { email: 'doctor@medislot.test', name: 'Dr. Ananya Reddy', specialty: 'General Physician' },
  { email: 'doctor2@medislot.test', name: 'Dr. Vikram Menon', specialty: 'Cardiologist' },
  { email: 'doctor3@medislot.test', name: 'Dr. Sara Thomas', specialty: 'Pulmonologist' },
];

export const DEMO_PATIENTS = [
  { email: 'patient@medislot.test', password: 'Demo-Patient-Pass-2026', fullName: 'Priya Patient', dob: '1990-04-12', phone: '+91 98765 43210', sex: 'FEMALE' as const },
  { email: 'patient2@medislot.test', password: 'Demo-Patient2-Pass-2026', fullName: 'Pranav Patient', dob: '1985-09-30', phone: '+91 91234 56780', sex: 'MALE' as const },
];
