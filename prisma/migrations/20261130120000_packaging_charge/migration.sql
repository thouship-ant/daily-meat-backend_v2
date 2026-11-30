-- A packaging charge on top of the subtotal for hubs that charge delivery by distance (Rs. 20 by default).
ALTER TABLE "shop_settings" ADD COLUMN "packaging_charge_amount" DOUBLE PRECISION NOT NULL DEFAULT 20;
ALTER TABLE "orders" ADD COLUMN "packaging_charge" DECIMAL(10,2) NOT NULL DEFAULT 0;
