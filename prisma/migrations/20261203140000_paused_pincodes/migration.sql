-- Pincodes a hub keeps in its list but has switched off (not delivered to until switched on again).
ALTER TABLE "shop_settings" ADD COLUMN IF NOT EXISTS "paused_pincodes" TEXT DEFAULT '[]';
