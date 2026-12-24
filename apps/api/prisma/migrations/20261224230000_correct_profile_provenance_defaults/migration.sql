-- Corrective migration: remove false VERIFIED / IMPORTED defaults on profile tables
ALTER TABLE "hotspot_profiles"
  ALTER COLUMN "verificationStatus" SET DEFAULT 'UNVERIFIED',
  ALTER COLUMN "origin" DROP NOT NULL,
  ALTER COLUMN "origin" DROP DEFAULT;

ALTER TABLE "pppoe_profiles"
  ALTER COLUMN "verificationStatus" SET DEFAULT 'UNVERIFIED',
  ALTER COLUMN "origin" DROP NOT NULL,
  ALTER COLUMN "origin" DROP DEFAULT;

-- Historical rows without per-record RouterOS identity/rawAttributes proof cannot remain VERIFIED/IMPORTED
UPDATE "hotspot_profiles"
  SET "verificationStatus" = 'UNVERIFIED',
      "origin" = NULL
  WHERE "rosId" IS NULL AND "rawAttributes" IS NULL;

UPDATE "pppoe_profiles"
  SET "verificationStatus" = 'UNVERIFIED',
      "origin" = NULL
  WHERE "rosId" IS NULL AND "rawAttributes" IS NULL;
