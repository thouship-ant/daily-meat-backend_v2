-- An Admin can manage several hubs: every hub id the admin works for (users.hub_id stays the first / main one).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "admin_hub_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
UPDATE "users" SET "admin_hub_ids" = ARRAY["hub_id"] WHERE "hub_id" IS NOT NULL AND "role" = 'ADMIN';
