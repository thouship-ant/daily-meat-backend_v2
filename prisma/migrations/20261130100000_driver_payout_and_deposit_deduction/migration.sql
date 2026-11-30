-- Where a driver's earnings are paid (UPI or bank account) and whether the starting deposit is taken from the first settlement.
ALTER TABLE "driver_profiles"
  ADD COLUMN "deposit_deduct_from_settlement" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "deposit_deducted_at" TIMESTAMPTZ(6),
  ADD COLUMN "payout_method" VARCHAR(10),
  ADD COLUMN "upi_id" VARCHAR(80),
  ADD COLUMN "bank_holder_name" VARCHAR(100),
  ADD COLUMN "bank_account_no" VARCHAR(24),
  ADD COLUMN "bank_ifsc" VARCHAR(11);
