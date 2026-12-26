-- AlterTable
ALTER TABLE "provisioning_operations"
ADD COLUMN "sourceOutboxId" TEXT;

-- CreateIndex
CREATE INDEX "provisioning_operations_sourceOutboxId_idx"
ON "provisioning_operations"("sourceOutboxId");
