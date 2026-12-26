-- AlterTable
ALTER TABLE "provisioning_operations"
ADD COLUMN "actualOperationId" TEXT;

-- CreateIndex
CREATE INDEX "provisioning_operations_actualOperationId_idx"
ON "provisioning_operations"("actualOperationId");
