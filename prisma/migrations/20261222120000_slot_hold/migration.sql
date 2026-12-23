-- CreateTable
CREATE TABLE "slot_hold" (
    "userId" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "slotStart" TIMESTAMPTZ(3) NOT NULL,
    "slotEnd" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slot_hold_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "slot_hold" ADD CONSTRAINT "slot_hold_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slot_hold" ADD CONSTRAINT "slot_hold_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctor_profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ====================================================================
-- Hand-written controls
-- ====================================================================
-- Backstop for the doctor-day lock: no two holds for one doctor overlap. The booking code deletes
-- expired holds before it inserts, because a constraint cannot look at the clock.
ALTER TABLE "slot_hold" ADD CONSTRAINT slot_hold_valid CHECK ("slotEnd" > "slotStart");
ALTER TABLE "slot_hold" ADD CONSTRAINT slot_hold_no_overlap
  EXCLUDE USING gist ("doctorId" WITH =, tstzrange("slotStart", "slotEnd") WITH &&);
