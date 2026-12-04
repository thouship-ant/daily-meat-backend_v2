-- What an order cost when it was placed, kept when a later price drop is applied to it (shown struck out).
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "original_total_amount" DECIMAL(10,2);
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "original_price" DECIMAL(10,2);
