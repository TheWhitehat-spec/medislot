import { z } from 'zod';

/** Patient details every registration path validates the same way. */
const patientFields = {
  fullName: z.string().trim().min(2).max(120),
  dob: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((d) => {
      const t = Date.parse(`${d}T00:00:00Z`);
      return !Number.isNaN(t) && t < Date.now() && t > Date.parse('1900-01-01T00:00:00Z');
    }),
  sex: z.enum(['FEMALE', 'MALE', 'OTHER', 'UNDISCLOSED']),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9 ()-]{7,20}$/),
};

export const PatientSchema = z.object(patientFields);
export type PatientDetails = z.infer<typeof PatientSchema>;
export const nameField = patientFields.fullName;
export const emailField = z.string().trim().toLowerCase().email().max(254);
export const reasonField = z.string().trim().min(3).max(500);
export const consentField = z.object({ treatment: z.boolean(), billing: z.boolean(), notifications: z.boolean() });
export type Consent = z.infer<typeof consentField>;
