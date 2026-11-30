-- Early-order discount on the delivery fee: a cut-off time and Rs. off by order value per hub (none until set), and what an order got.
ALTER TABLE "shop_settings" ADD COLUMN "early_cutoff_time" VARCHAR(5) NOT NULL DEFAULT '06:00';
ALTER TABLE "shop_settings" ADD COLUMN "early_discount_tiers" TEXT DEFAULT '[]';
ALTER TABLE "orders" ADD COLUMN "early_discount" DECIMAL(10,2) NOT NULL DEFAULT 0;
