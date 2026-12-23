-- Removes what the earlier version with its own staff pages left behind: 13 tables and 24 columns that
-- nothing reads or writes. The staff side keeps its own records, in staff/.

-- DropForeignKey
ALTER TABLE "staff_profile" DROP CONSTRAINT "staff_profile_userId_fkey";

-- DropForeignKey
ALTER TABLE "recovery_code" DROP CONSTRAINT "recovery_code_userId_fkey";

-- DropForeignKey
ALTER TABLE "step_up_grant" DROP CONSTRAINT "step_up_grant_sessionId_fkey";

-- DropForeignKey
ALTER TABLE "vitals" DROP CONSTRAINT "vitals_visitId_fkey";

-- DropForeignKey
ALTER TABLE "clinical_note" DROP CONSTRAINT "clinical_note_visitId_fkey";

-- DropForeignKey
ALTER TABLE "prescription" DROP CONSTRAINT "prescription_visitId_fkey";

-- DropForeignKey
ALTER TABLE "test_order" DROP CONSTRAINT "test_order_visitId_fkey";

-- DropForeignKey
ALTER TABLE "referral" DROP CONSTRAINT "referral_visitId_fkey";

-- AlterTable
ALTER TABLE "app_user" DROP COLUMN "mfaResetAt",
DROP COLUMN "mfaResetByUserId",
DROP COLUMN "onlineBookingBlockedUntil",
DROP COLUMN "pinFailedCount",
DROP COLUMN "pinHash",
DROP COLUMN "pinLockedAt",
DROP COLUMN "totpEnabled",
DROP COLUMN "totpLastUsedStep",
DROP COLUMN "totpSecretEnc";

-- AlterTable
ALTER TABLE "session" DROP COLUMN "clinicalReauthAt",
DROP COLUMN "mfaAttempts",
DROP COLUMN "mfaVerifiedAt",
DROP COLUMN "passwordVerifiedAt";

-- AlterTable
ALTER TABLE "rate_limit_bucket" DROP COLUMN "blockedUntil";

-- AlterTable
ALTER TABLE "visit" DROP COLUMN "cancelledBy",
DROP COLUMN "cancelledReason",
DROP COLUMN "checkedInAt",
DROP COLUMN "seenAt";

-- AlterTable
ALTER TABLE "bill" DROP COLUMN "discountMinor",
DROP COLUMN "refundedMinor";

-- AlterTable
ALTER TABLE "payment" DROP COLUMN "approvalCode",
DROP COLUMN "cardLast4",
DROP COLUMN "recordedByUserId",
DROP COLUMN "terminalTxnRef";

-- DropTable
DROP TABLE "staff_profile";

-- DropTable
DROP TABLE "recovery_code";

-- DropTable
DROP TABLE "step_up_grant";

-- DropTable
DROP TABLE "alert";

-- DropTable
DROP TABLE "patient_mfa_reset";

-- DropTable
DROP TABLE "approval_request";

-- DropTable
DROP TABLE "notification";

-- DropTable
DROP TABLE "vitals";

-- DropTable
DROP TABLE "clinical_note";

-- DropTable
DROP TABLE "prescription";

-- DropTable
DROP TABLE "test_order";

-- DropTable
DROP TABLE "referral";

-- DropTable
DROP TABLE "break_glass_grant";

-- DropEnum
DROP TYPE "IdDocumentType";

-- DropEnum
DROP TYPE "ApprovalStatus";

-- DropEnum
DROP TYPE "AlertSeverity";

-- DropEnum
DROP TYPE "OrderStatus";

-- The triggers that used this went with their tables.
DROP FUNCTION signed_record_guard();

-- Dropping two of its columns also dropped this rule, so it is put back for the amounts that stay.
ALTER TABLE "bill" ADD CONSTRAINT bill_amounts_nonneg CHECK ("subtotalMinor" >= 0 AND "paidMinor" >= 0);
