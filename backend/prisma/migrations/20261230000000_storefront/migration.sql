ALTER TABLE "Product" ADD COLUMN "description" TEXT;
ALTER TABLE "Order" ADD COLUMN "shippingAddress" TEXT;
ALTER TABLE "Order" ADD COLUMN "deliveryFee" REAL NOT NULL DEFAULT 0;
ALTER TABLE "Order" ADD COLUMN "taxAmount" REAL NOT NULL DEFAULT 0;
ALTER TABLE "Order" ADD COLUMN "holdExpiresAt" DATETIME;
ALTER TABLE "ShopSettings" ADD COLUMN "deliveryFee" REAL NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "freeDeliveryAbove" REAL NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "minOrderValue" REAL NOT NULL DEFAULT 0;

CREATE TABLE "WebhookDelivery" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "apiKeyId" INTEGER NOT NULL,
    "event" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" DATETIME,
    "failedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "WebhookDelivery_deliveredAt_failedAt_nextAttemptAt_idx" ON "WebhookDelivery"("deliveredAt", "failedAt", "nextAttemptAt");
CREATE INDEX "WebhookDelivery_apiKeyId_id_idx" ON "WebhookDelivery"("apiKeyId", "id");
