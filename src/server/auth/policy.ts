import type { Role } from '@/generated/prisma/enums';

export const PRODUCT_ROLES = ['PATIENT', 'RECEPTIONIST', 'NURSE', 'DOCTOR', 'ADMIN'] as const;
export type ProductRole = (typeof PRODUCT_ROLES)[number];
export const STAFF_ROLES = ['RECEPTIONIST', 'NURSE', 'DOCTOR', 'ADMIN'] as const;

/** Roles that must use TOTP (DESIGN §3.2). DEV_INSPECTOR also requires it. */
export function mfaMandatory(role: Role): boolean {
  return role !== 'PATIENT';
}

export function isStaff(role: Role): boolean {
  return (STAFF_ROLES as readonly string[]).includes(role);
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Session timeouts (DESIGN §3.1, M11). */
export function sessionPolicy(role: Role, rememberDevice: boolean) {
  if (role === 'PATIENT' && rememberDevice) return { idleMs: 7 * DAY, absoluteMs: 30 * DAY };
  return { idleMs: 30 * MIN, absoluteMs: 12 * HOUR };
}

/** MFA_PENDING / enrollment sessions are short-lived. */
export const PENDING_SESSION_MS = 10 * MIN;
/** Remember-device patients must re-enter their password for clinical content after this idle gap (M11). */
export const CLINICAL_REAUTH_IDLE_MS = 30 * MIN;
export const STEP_UP_TTL_MS = 2 * MIN;
export const PIN_MAX_FAILURES = 5;
export const RECOVERY_CODE_COUNT = 10;
/** Lifetime of the temporary password Medimo emails to a new patient (DESIGN §20). */
export const TEMP_PASSWORD_MS = 24 * HOUR;

export const TOKEN_TTL_MS = {
  EMAIL_VERIFY: 24 * HOUR,
  PASSWORD_RESET: 30 * MIN,
  STAFF_SETUP: 24 * HOUR,
  MFA_REENROLL: 24 * HOUR,
} as const;

/** Actions that require step-up re-authentication (DESIGN §3.3). APPROVE_* require fresh TOTP. */
export const STEP_UP_ACTIONS = [
  'RECORD_PAYMENT',
  'REQUEST_REFUND',
  'EXECUTE_REFUND',
  'REQUEST_VOID',
  'REQUEST_DISCOUNT',
  'APPROVE_ADJUSTMENT',
  'RESET_PATIENT_MFA',
  'APPROVE_REQUEST',
] as const;
export type StepUpAction = (typeof STEP_UP_ACTIONS)[number];
export const TOTP_ONLY_ACTIONS: readonly StepUpAction[] = ['APPROVE_ADJUSTMENT', 'APPROVE_REQUEST'];
/** Patient MFA enrolment needs the password re-entered within this window (CP1-M4). */
export const ENROLL_REAUTH_MS = 5 * MIN;
