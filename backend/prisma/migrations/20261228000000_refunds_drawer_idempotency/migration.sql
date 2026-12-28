ALTER TABLE "Return" ADD COLUMN "dueAdjusted" REAL NOT NULL DEFAULT 0;
ALTER TABLE "Return" ADD COLUMN "shiftId" INTEGER;
UPDATE "Return" SET "dueAdjusted" = "totalRefund" WHERE "refundMethod" = 'DUE_ADJUST';
ALTER TABLE "CustomerDuePayment" ADD COLUMN "method" TEXT NOT NULL DEFAULT 'CASH';
ALTER TABLE "CustomerDuePayment" ADD COLUMN "shiftId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN "clientRef" TEXT;
CREATE UNIQUE INDEX "Invoice_clientRef_key" ON "Invoice"("clientRef");
