-- AlterTable: Add provenance, RouterOS identity, and nullable batch/profile support to cards
ALTER TABLE "cards" ALTER COLUMN "batchId" DROP NOT NULL;
ALTER TABLE "cards" ALTER COLUMN "profileId" DROP NOT NULL;

ALTER TABLE "cards" ADD COLUMN "rosId" TEXT;
ALTER TABLE "cards" ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'LOCAL_CREATED';
ALTER TABLE "cards" ADD COLUMN "verificationStatus" TEXT NOT NULL DEFAULT 'UNVERIFIED';
ALTER TABLE "cards" ADD COLUMN "lastSyncedAt" TIMESTAMP(3);
ALTER TABLE "cards" ADD COLUMN "syncVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "cards" ADD COLUMN "snapshotId" TEXT;
ALTER TABLE "cards" ADD COLUMN "rawAttributes" JSONB;
ALTER TABLE "cards" ADD COLUMN "server" TEXT;
ALTER TABLE "cards" ADD COLUMN "macAddress" TEXT;
ALTER TABLE "cards" ADD COLUMN "routerProfileName" TEXT;

-- DropForeignKey & Re-add with SetNull for profileId
ALTER TABLE "cards" DROP CONSTRAINT IF EXISTS "cards_profileId_fkey";
ALTER TABLE "cards" ADD CONSTRAINT "cards_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "hotspot_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "cards_tenantId_deviceId_rosId_idx" ON "cards"("tenantId", "deviceId", "rosId");
