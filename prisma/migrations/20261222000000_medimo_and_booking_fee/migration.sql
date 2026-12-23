-- CreateEnum
CREATE TYPE "PaymentIntentStatus" AS ENUM ('CREATED', 'SUCCEEDED', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PaymentPurpose" AS ENUM ('BOOKING_FEE', 'BILL_BALANCE');

-- AlterEnum
ALTER TYPE "SessionState" ADD VALUE 'SETUP_REQUIRED';

-- AlterTable
ALTER TABLE "app_user" ADD COLUMN     "tempPasswordExpiresAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "intentId" UUID;

-- CreateTable
CREATE TABLE "patient_intake" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "mrn" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "doctorId" UUID NOT NULL,
    "reasonEnc" TEXT,
    "consentVersion" TEXT NOT NULL,
    "consentPurposes" JSONB NOT NULL,
    "consentedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "patient_intake_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_intent" (
    "id" UUID NOT NULL,
    "billId" UUID NOT NULL,
    "patientUserId" UUID NOT NULL,
    "purpose" "PaymentPurpose" NOT NULL,
    "provider" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" "PaymentIntentStatus" NOT NULL DEFAULT 'CREATED',
    "providerRef" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "payment_intent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_event" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "overpayment" (
    "id" UUID NOT NULL,
    "billId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "cause" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "overpayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "patient_intake_userId_key" ON "patient_intake"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "patient_intake_mrn_key" ON "patient_intake"("mrn");

-- CreateIndex
CREATE UNIQUE INDEX "payment_intent_providerRef_key" ON "payment_intent"("providerRef");

-- CreateIndex
CREATE INDEX "payment_intent_billId_idx" ON "payment_intent"("billId");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_event_eventId_key" ON "webhook_event"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "overpayment_paymentId_key" ON "overpayment"("paymentId");

-- CreateIndex
CREATE INDEX "overpayment_status_createdAt_idx" ON "overpayment"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "payment_intentId_key" ON "payment"("intentId");

-- AddForeignKey
ALTER TABLE "patient_intake" ADD CONSTRAINT "patient_intake_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_intake" ADD CONSTRAINT "patient_intake_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctor_profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_intent" ADD CONSTRAINT "payment_intent_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ====================================================================
-- Hand-written controls (v2)
-- ====================================================================
ALTER TABLE "payment_intent" ADD CONSTRAINT payment_intent_amount_pos CHECK ("amountMinor" > 0);
ALTER TABLE "overpayment" ADD CONSTRAINT overpayment_amount_pos CHECK ("amountMinor" > 0);

-- A temporary password only ever belongs to an account that has not finished setup.
ALTER TABLE "app_user" ADD CONSTRAINT app_user_temp_password_pending
  CHECK ("tempPasswordExpiresAt" IS NULL OR "status" <> 'ACTIVE');

-- Provider events are an append-only record for the app role.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "webhook_event" FROM medislot_app;
