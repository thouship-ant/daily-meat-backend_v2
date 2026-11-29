-- A scheduled plan can be limited to customers inside a hub's deliverable pincode list
ALTER TABLE "scheduled_notifications" ADD COLUMN "deliverable_only" BOOLEAN NOT NULL DEFAULT false;
UPDATE "scheduled_notifications" SET "deliverable_only" = true WHERE "name" ILIKE 'Promo - Welcome & first order%';
