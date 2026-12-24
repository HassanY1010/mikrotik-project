-- Safe migration: add RouterOS identity (rosId), provenance (origin),
-- verification lifecycle (verificationStatus), sync metadata, rawAttributes,
-- and make sharedUsers / onlyOne / pppoe price nullable so absent RouterOS
-- attributes are not fabricated as defaults.

ALTER TABLE "mikrotik_devices"
  ADD COLUMN IF NOT EXISTS "pppoeLastSyncAt" TIMESTAMP(3);

ALTER TABLE "hotspot_profiles"
  ALTER COLUMN "sharedUsers" DROP NOT NULL,
  ALTER COLUMN "sharedUsers" DROP DEFAULT,
  ADD COLUMN IF NOT EXISTS "rosId" TEXT,
  ADD COLUMN IF NOT EXISTS "origin" TEXT NOT NULL DEFAULT 'IMPORTED',
  ADD COLUMN IF NOT EXISTS "verificationStatus" TEXT NOT NULL DEFAULT 'VERIFIED',
  ADD COLUMN IF NOT EXISTS "lastSyncedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "syncVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "snapshotId" TEXT,
  ADD COLUMN IF NOT EXISTS "rawAttributes" JSONB;

ALTER TABLE "pppoe_profiles"
  ALTER COLUMN "onlyOne" DROP NOT NULL,
  ALTER COLUMN "onlyOne" DROP DEFAULT,
  ALTER COLUMN "price" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "rosId" TEXT,
  ADD COLUMN IF NOT EXISTS "origin" TEXT NOT NULL DEFAULT 'IMPORTED',
  ADD COLUMN IF NOT EXISTS "verificationStatus" TEXT NOT NULL DEFAULT 'VERIFIED',
  ADD COLUMN IF NOT EXISTS "lastSyncedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "syncVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "snapshotId" TEXT,
  ADD COLUMN IF NOT EXISTS "rawAttributes" JSONB;
