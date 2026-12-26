-- AlterTable
ALTER TABLE "provisioning_operations"
ADD COLUMN "leaseOwner" TEXT,
ADD COLUMN "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN "heartbeatAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "provisioning_operations_deviceId_status_leaseExpiresAt_idx"
ON "provisioning_operations"("deviceId", "status", "leaseExpiresAt");
