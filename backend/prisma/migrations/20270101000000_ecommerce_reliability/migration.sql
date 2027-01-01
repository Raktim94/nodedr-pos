-- AlterTable
ALTER TABLE "Order" ADD COLUMN "attention" TEXT;
ALTER TABLE "Order" ADD COLUMN "refundStatus" TEXT;
ALTER TABLE "Order" ADD COLUMN "sourceTotals" TEXT;
ALTER TABLE "Order" ADD COLUMN "sourceUpdatedAt" DATETIME;
ALTER TABLE "Order" ADD COLUMN "unmatched" TEXT;

-- CreateTable
CREATE TABLE "SyncJob" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "integrationId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "failedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "IntegrationEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "integrationId" INTEGER NOT NULL,
    "topic" TEXT NOT NULL,
    "externalId" TEXT,
    "outcome" TEXT NOT NULL,
    "detail" TEXT,
    "payload" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "SyncJob_failedAt_nextAttemptAt_idx" ON "SyncJob"("failedAt", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "SyncJob_integrationId_kind_ref_key" ON "SyncJob"("integrationId", "kind", "ref");

-- CreateIndex
CREATE INDEX "IntegrationEvent_integrationId_id_idx" ON "IntegrationEvent"("integrationId", "id");

-- CreateIndex
CREATE INDEX "IntegrationEvent_createdAt_idx" ON "IntegrationEvent"("createdAt");

-- CreateIndex
CREATE INDEX "Order_apiKeyId_updatedAt_idx" ON "Order"("apiKeyId", "updatedAt");

-- CreateIndex
CREATE INDEX "Order_paymentRef_idx" ON "Order"("paymentRef");

-- CreateIndex
CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

-- CreateIndex
CREATE INDEX "OrderItem_productId_idx" ON "OrderItem"("productId");

