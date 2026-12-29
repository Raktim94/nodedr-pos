-- AlterTable
ALTER TABLE "InvoiceItem" ADD COLUMN "taxBreakdown" TEXT;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "taxClass" TEXT;

-- CreateTable
CREATE TABLE "InvoicePayment" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "invoiceId" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "amount" REAL NOT NULL,
    "reference" TEXT,
    CONSTRAINT "InvoicePayment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Columns are added in place: no table is rebuilt, so no existing row is copied or dropped.
ALTER TABLE "Customer" ADD COLUMN "taxExempt" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invoice" ADD COLUMN "taxInclusive" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Invoice" ADD COLUMN "taxExempt" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invoice" ADD COLUMN "roundingAmount" REAL NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "region" TEXT;
ALTER TABLE "ShopSettings" ADD COLUMN "taxMode" TEXT NOT NULL DEFAULT 'inclusive';
ALTER TABLE "ShopSettings" ADD COLUMN "taxRounding" TEXT NOT NULL DEFAULT 'line';
ALTER TABLE "ShopSettings" ADD COLUMN "taxClasses" TEXT;
ALTER TABLE "ShopSettings" ADD COLUMN "cashRounding" REAL NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "paymentMethods" TEXT;

-- CreateIndex
CREATE INDEX "InvoicePayment_invoiceId_idx" ON "InvoicePayment"("invoiceId");
