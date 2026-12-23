-- CreateEnum
CREATE TYPE "VisitStatus" AS ENUM ('PENDING_PAYMENT', 'BOOKED', 'CONFIRMED', 'VITALS_DONE', 'WITH_DOCTOR', 'BILLING', 'CLOSED', 'CANCELLED', 'NO_SHOW', 'EXPIRED');

-- CreateEnum
CREATE TYPE "VisitChannel" AS ENUM ('ONLINE', 'WALK_IN');

-- CreateEnum
CREATE TYPE "ServiceCategory" AS ENUM ('CONSULTATION', 'TEST', 'PROCEDURE', 'SURGERY', 'ADMIN');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('ORDERED', 'RESULTED', 'DECLINED', 'NOT_PERFORMED', 'COMPLETED');

-- CreateEnum
CREATE TYPE "BillStatus" AS ENUM ('OPEN', 'PARTIALLY_PAID', 'PAID', 'VOID');

-- CreateEnum
CREATE TYPE "BillItemSource" AS ENUM ('CLINICAL', 'ADMIN');

-- CreateEnum
CREATE TYPE "BillItemStatus" AS ENUM ('ACTIVE', 'PENDING_DOCTOR_ACK', 'REMOVED_FROM_BALANCE');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('ONLINE', 'CASH', 'CARD_TERMINAL');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('COMPLETED', 'VOIDED');

-- CreateTable
CREATE TABLE "doctor_profile" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "displayName" TEXT NOT NULL,
    "specialty" TEXT NOT NULL,
    "slotMinutes" INTEGER NOT NULL DEFAULT 15,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "doctor_profile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "visit" (
    "id" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "slotStart" TIMESTAMPTZ(3) NOT NULL,
    "slotEnd" TIMESTAMPTZ(3) NOT NULL,
    "channel" "VisitChannel" NOT NULL,
    "status" "VisitStatus" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "holdExpiresAt" TIMESTAMPTZ(3),
    "seenAt" TIMESTAMPTZ(3),
    "reasonForVisitEnc" TEXT,
    "checkedInAt" TIMESTAMPTZ(3),
    "cancelledReason" TEXT,
    "cancelledBy" TEXT,
    "createdByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "visit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vitals" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "recordedByUserId" UUID NOT NULL,
    "systolic" INTEGER NOT NULL,
    "diastolic" INTEGER NOT NULL,
    "pulse" INTEGER NOT NULL,
    "spo2" INTEGER NOT NULL,
    "temperatureC" DECIMAL(4,1),
    "weightKg" DECIMAL(5,1),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vitals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clinical_note" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "chiefComplaintEnc" TEXT,
    "examinationEnc" TEXT,
    "diagnosisEnc" TEXT,
    "internalNotesEnc" TEXT,
    "patientSummaryEnc" TEXT,
    "signedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "clinical_note_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prescription" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "items" JSONB NOT NULL DEFAULT '[]',
    "signedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "prescription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_catalog" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "ServiceCategory" NOT NULL,
    "priceMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "service_catalog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "test_order" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "serviceId" UUID NOT NULL,
    "orderedByDoctorId" UUID NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'ORDERED',
    "resultTextEnc" TEXT,
    "resultedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "toSpecialty" TEXT NOT NULL,
    "toFacility" TEXT,
    "reasonEnc" TEXT,
    "urgency" TEXT NOT NULL DEFAULT 'ROUTINE',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bill" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "status" "BillStatus" NOT NULL DEFAULT 'OPEN',
    "version" INTEGER NOT NULL DEFAULT 0,
    "subtotalMinor" INTEGER NOT NULL DEFAULT 0,
    "discountMinor" INTEGER NOT NULL DEFAULT 0,
    "paidMinor" INTEGER NOT NULL DEFAULT 0,
    "refundedMinor" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "bill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bill_item" (
    "id" UUID NOT NULL,
    "billId" UUID NOT NULL,
    "serviceId" UUID NOT NULL,
    "source" "BillItemSource" NOT NULL,
    "description" TEXT NOT NULL,
    "unitPriceMinor" INTEGER NOT NULL,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "status" "BillItemStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bill_item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment" (
    "id" UUID NOT NULL,
    "billId" UUID NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "receiptNo" TEXT NOT NULL,
    "recordedByUserId" UUID,
    "terminalTxnRef" TEXT,
    "approvalCode" TEXT,
    "cardLast4" TEXT,
    "status" "PaymentStatus" NOT NULL DEFAULT 'COMPLETED',
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "break_glass_grant" (
    "id" UUID NOT NULL,
    "adminId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "break_glass_grant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "doctor_profile_userId_key" ON "doctor_profile"("userId");

-- CreateIndex
CREATE INDEX "visit_patientId_slotStart_idx" ON "visit"("patientId", "slotStart");

-- CreateIndex
CREATE INDEX "visit_doctorId_slotStart_idx" ON "visit"("doctorId", "slotStart");

-- CreateIndex
CREATE INDEX "visit_status_slotStart_idx" ON "visit"("status", "slotStart");

-- CreateIndex
CREATE INDEX "vitals_visitId_idx" ON "vitals"("visitId");

-- CreateIndex
CREATE UNIQUE INDEX "clinical_note_visitId_key" ON "clinical_note"("visitId");

-- CreateIndex
CREATE UNIQUE INDEX "prescription_visitId_key" ON "prescription"("visitId");

-- CreateIndex
CREATE UNIQUE INDEX "service_catalog_code_key" ON "service_catalog"("code");

-- CreateIndex
CREATE INDEX "test_order_visitId_idx" ON "test_order"("visitId");

-- CreateIndex
CREATE INDEX "referral_visitId_idx" ON "referral"("visitId");

-- CreateIndex
CREATE UNIQUE INDEX "bill_visitId_key" ON "bill"("visitId");

-- CreateIndex
CREATE INDEX "bill_patientId_idx" ON "bill"("patientId");

-- CreateIndex
CREATE INDEX "bill_item_billId_idx" ON "bill_item"("billId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_receiptNo_key" ON "payment"("receiptNo");

-- CreateIndex
CREATE INDEX "payment_billId_idx" ON "payment"("billId");

-- CreateIndex
CREATE INDEX "break_glass_grant_adminId_patientId_expiresAt_idx" ON "break_glass_grant"("adminId", "patientId", "expiresAt");

-- AddForeignKey
ALTER TABLE "doctor_profile" ADD CONSTRAINT "doctor_profile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visit" ADD CONSTRAINT "visit_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visit" ADD CONSTRAINT "visit_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctor_profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vitals" ADD CONSTRAINT "vitals_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescription" ADD CONSTRAINT "prescription_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "test_order" ADD CONSTRAINT "test_order_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral" ADD CONSTRAINT "referral_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill" ADD CONSTRAINT "bill_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill_item" ADD CONSTRAINT "bill_item_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ====================================================================
-- Hand-written controls (CP2)
-- ====================================================================

-- M1: no two active visits for one doctor may overlap.
ALTER TABLE "visit" ADD CONSTRAINT visit_slot_valid CHECK ("slotEnd" > "slotStart");
ALTER TABLE "visit" ADD CONSTRAINT visit_no_overlap
  EXCLUDE USING gist ("doctorId" WITH =, tstzrange("slotStart", "slotEnd") WITH &&)
  WHERE ("status" NOT IN ('CANCELLED', 'EXPIRED', 'NO_SHOW'));

-- Plausible vitals ranges (DESIGN §4.3).
ALTER TABLE "vitals"
  ADD CONSTRAINT vitals_systolic CHECK ("systolic" BETWEEN 50 AND 260),
  ADD CONSTRAINT vitals_diastolic CHECK ("diastolic" BETWEEN 30 AND 160),
  ADD CONSTRAINT vitals_pulse CHECK ("pulse" BETWEEN 20 AND 250),
  ADD CONSTRAINT vitals_spo2 CHECK ("spo2" BETWEEN 50 AND 100);

-- Money is never negative; card data is last-4 only.
ALTER TABLE "bill"
  ADD CONSTRAINT bill_amounts_nonneg CHECK ("subtotalMinor" >= 0 AND "discountMinor" >= 0 AND "paidMinor" >= 0 AND "refundedMinor" >= 0);
ALTER TABLE "bill_item" ADD CONSTRAINT bill_item_amounts CHECK ("unitPriceMinor" >= 0 AND "qty" > 0);
ALTER TABLE "service_catalog" ADD CONSTRAINT service_price_nonneg CHECK ("priceMinor" >= 0);
ALTER TABLE "payment"
  ADD CONSTRAINT payment_amount_pos CHECK ("amountMinor" > 0),
  ADD CONSTRAINT payment_card_last4 CHECK ("cardLast4" IS NULL OR "cardLast4" ~ '^[0-9]{4}$');

-- Break-glass grants are an append-only record for the app role.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "break_glass_grant" FROM medislot_app;
ALTER TABLE "break_glass_grant" ADD CONSTRAINT break_glass_reason_len CHECK (char_length("reason") BETWEEN 10 AND 500);

-- M9 (early): a signed clinical note or prescription is immutable; corrections are addenda (CP3).
CREATE OR REPLACE FUNCTION signed_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."signedAt" IS NOT NULL THEN
    RAISE EXCEPTION '% is signed and cannot be changed', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER clinical_note_signed_guard BEFORE UPDATE OR DELETE ON "clinical_note" FOR EACH ROW EXECUTE FUNCTION signed_record_guard();
CREATE TRIGGER prescription_signed_guard BEFORE UPDATE OR DELETE ON "prescription" FOR EACH ROW EXECUTE FUNCTION signed_record_guard();