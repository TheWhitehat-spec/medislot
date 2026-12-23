-- CreateEnum
CREATE TYPE "IdDocumentType" AS ENUM ('AADHAAR', 'PASSPORT', 'DRIVING_LICENCE', 'VOTER_ID', 'PAN', 'OTHER');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'EXECUTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "session" ADD COLUMN     "mfaAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "passwordVerifiedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "patient_mfa_reset" (
    "id" UUID NOT NULL,
    "patientUserId" UUID NOT NULL,
    "performedByUserId" UUID NOT NULL,
    "idType" "IdDocumentType" NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "note" TEXT,
    "approvalRequestId" UUID,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_mfa_reset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_request" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'REQUESTED',
    "subjectUserId" UUID,
    "requestedByUserId" UUID NOT NULL,
    "approvedByUserId" UUID,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "approval_request_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMPTZ(3),

    CONSTRAINT "notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "patient_mfa_reset_approvalRequestId_key" ON "patient_mfa_reset"("approvalRequestId");

-- CreateIndex
CREATE INDEX "patient_mfa_reset_patientUserId_at_idx" ON "patient_mfa_reset"("patientUserId", "at");

-- CreateIndex
CREATE INDEX "patient_mfa_reset_performedByUserId_at_idx" ON "patient_mfa_reset"("performedByUserId", "at");

-- CreateIndex
CREATE INDEX "approval_request_status_createdAt_idx" ON "approval_request"("status", "createdAt");

-- CreateIndex
CREATE INDEX "notification_userId_createdAt_idx" ON "notification"("userId", "createdAt");

-- ====================================================================
-- Hand-written controls (CP1 review fixes)
-- ====================================================================

-- Two-person rule enforced by the database: an approver can never be the requester.
ALTER TABLE "approval_request"
  ADD CONSTRAINT approval_request_two_person
  CHECK ("approvedByUserId" IS NULL OR "approvedByUserId" <> "requestedByUserId");

-- Patient 2-step resets are an append-only record (30-day limit is counted from it).
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "patient_mfa_reset" FROM medislot_app;
ALTER TABLE "patient_mfa_reset"
  ADD CONSTRAINT patient_mfa_reset_note_len CHECK ("note" IS NULL OR char_length("note") <= 200),
  ADD CONSTRAINT patient_mfa_reset_reason_len CHECK (char_length("reasonCode") <= 40);

ALTER TABLE "session" ADD CONSTRAINT session_mfa_attempts_nonneg CHECK ("mfaAttempts" >= 0);