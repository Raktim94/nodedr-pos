const express = require('express');
const { z } = require('zod');
const prisma = require('../lib/prisma');
const { requireAuth, requirePerm, requirePasswordConfirm } = require('../middleware/auth');
const { roundMoney } = require('../lib/money');
const { notifyStockChange } = require('../lib/webhooks');
const { normalizeSerial } = require('../lib/serials');
const { qtySchema } = require('../lib/qty');
const verifactu = require('../lib/verifactu/service');

const { getSettings } = require('../lib/settings');
const { paymentMethodsOf } = require('../lib/countryPacks');
const { maxLineRefund, unpaidOnBill, reversePoints } = require('../lib/refunds');
const { httpError } = require('../lib/http');
const router = express.Router();
router.use(requireAuth, requirePerm('returns'));

const returnSchema = z.object({
  invoiceId: z.number().int().positive(),
  items: z
    .array(
      z.object({
        invoiceItemId: z.number().int().positive(),
        quantity: qtySchema,
        serials: z.array(z.string().trim().min(1).max(64)).max(1000).optional(),
      })
    )
    .min(1)
    .refine((lines) => new Set(lines.map((l) => l.invoiceItemId)).size === lines.length, {
      message: 'Each invoice line may appear only once per return',
    }),
  refundMethod: z.string().regex(/^[A-Z0-9_]{2,20}$/).default('CASH'),
  note: z.string().trim().max(200).optional().or(z.literal('')),
});

// POST /api/returns — return one or more lines from a past invoice. Restocks
// the returned quantity, refunds either as cash/UPI/card (informational —
// no ledger beyond this record) or by reducing the customer's outstanding
// due. "Already returned" is computed by summing prior ReturnItem rows for
// each invoice item rather than a running counter, so the same unit can
// never be returned twice even across multiple partial returns.
router.post('/', requirePasswordConfirm, async (req, res) => {
  const parsed = returnSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input', details: parsed.error.flatten() });
  }
  const body = parsed.data;

  const shop = await getSettings();
  const allowed = [...paymentMethodsOf(shop).map((m) => m.code), 'DUE_ADJUST'];
  if (!allowed.includes(body.refundMethod)) return res.status(400).json({ error: `Refund method ${body.refundMethod} is not enabled for this shop` });

  try {
    const result = await prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUnique({ where: { id: body.invoiceId }, include: { items: true } });
      if (!invoice) throw httpError('Invoice not found', 404);

      const itemMap = new Map(invoice.items.map((it) => [it.id, it]));
      const returnLines = [];
      for (const line of body.items) {
        const invoiceItem = itemMap.get(line.invoiceItemId);
        if (!invoiceItem || invoiceItem.invoiceId !== invoice.id) {
          throw httpError('Invoice item not found on this invoice', 404);
        }
        const alreadyReturned = await tx.returnItem.aggregate({
          where: { invoiceItemId: invoiceItem.id },
          _sum: { quantity: true },
        });
        const returnable = invoiceItem.quantity - (alreadyReturned._sum.quantity || 0);
        if (line.quantity > returnable + 1e-9) {
          throw Object.assign(
            new Error(`Only ${returnable} of "${invoiceItem.name}" can still be returned`),
            { status: 409 }
          );
        }
        const refundAmount = maxLineRefund(invoice, invoiceItem, line.quantity);
        // If IMEIs were recorded on this line, the return must say which ones come back.
        let units = [];
        const soldUnits = await tx.serialUnit.findMany({ where: { invoiceItemId: invoiceItem.id, status: 'SOLD' } });
        if (soldUnits.length > 0) {
          const sers = new Set((line.serials || []).map(normalizeSerial));
          units = soldUnits.filter((u) => sers.has(u.serial));
          if (sers.size !== line.quantity || units.length !== sers.size) {
            throw httpError(`Returning "${invoiceItem.name}": enter the ${line.quantity} IMEI / serial number(s) being returned (from this bill)`, 400);
          }
        }
        returnLines.push({ invoiceItem, quantity: line.quantity, refundAmount, units });
      }

      const totalRefund = roundMoney(returnLines.reduce((sum, l) => sum + l.refundAmount, 0));

      if (body.refundMethod === 'DUE_ADJUST') {
        if (!invoice.customerId) {
          throw httpError('This invoice has no customer to adjust a due for', 400);
        }
      }

      // Unpaid money is cancelled before anything is paid out. DUE_ADJUST
      // clears any due the customer has; what is left over becomes store credit.
      let dueAdjusted = 0;
      if (invoice.customerId) {
        const customer = await tx.customer.findUnique({ where: { id: invoice.customerId } });
        const limit = body.refundMethod === 'DUE_ADJUST' ? customer.totalDue : Math.min(customer.totalDue, await unpaidOnBill(tx, invoice));
        dueAdjusted = roundMoney(Math.max(0, Math.min(totalRefund, limit)));
        const credit = body.refundMethod === 'DUE_ADJUST' ? roundMoney(totalRefund - dueAdjusted) : 0;
        if (dueAdjusted > 0 || credit > 0) {
          await tx.customer.update({
            where: { id: customer.id },
            data: { totalDue: roundMoney(customer.totalDue - dueAdjusted), creditBalance: roundMoney(customer.creditBalance + credit) },
          });
        }
      }
      await reversePoints(tx, invoice, returnLines.map((l) => ({ invoiceItemId: l.invoiceItem.id, quantity: l.quantity })));
      const openShift = await tx.shift.findFirst({ where: { userId: req.user.id, closedAt: null }, select: { id: true } });

      const created = await tx.return.create({
        data: {
          invoiceId: invoice.id,
          customerId: invoice.customerId,
          totalRefund,
          dueAdjusted,
          shiftId: openShift?.id ?? null,
          refundMethod: body.refundMethod,
          note: body.note || null,
          items: {
            create: returnLines.map((l) => ({
              invoiceItemId: l.invoiceItem.id,
              productId: l.invoiceItem.productId,
              name: l.invoiceItem.name,
              quantity: l.quantity,
              refundAmount: l.refundAmount,
            })),
          },
        },
        include: { items: true },
      });

      // Spain VERI*FACTU: a corrective invoice of the original sale, in this same transaction.
      await verifactu.recordReturn(tx, await getSettings(tx), created, invoice.items);

      for (const l of returnLines) {
        for (const u of l.units) {
          await tx.serialUnit.update({ where: { id: u.id }, data: { status: 'RETURNED' } });
          await tx.serialEvent.create({ data: { serialId: u.id, type: 'RETURNED', invoiceId: invoice.id, note: `Return #${created.id}` } });
        }
        await tx.product.update({
          where: { id: l.invoiceItem.productId },
          data: { stock: { increment: l.quantity } },
        });
      }

      return { created, productIds: [...new Set(returnLines.map((l) => l.invoiceItem.productId))] };
    });

    if (result.productIds.length > 0) {
      prisma.product
        .findMany({ where: { id: { in: result.productIds }, sku: { not: null } } })
        .then((products) => notifyStockChange(products.map((p) => ({ sku: p.sku, stock: p.stock }))))
        .catch((err) => console.error('post-return stock webhook lookup failed', err));
    }

    res.status(201).json(result.created);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: err.message || 'Return failed' });
  }
});

// GET /api/returns/by-invoice/:invoiceId — returns already made against an
// invoice, so the frontend can compute remaining returnable quantity per
// line without re-deriving it from raw ReturnItem rows itself.
router.get('/by-invoice/:invoiceId', async (req, res) => {
  const invoiceId = Number(req.params.invoiceId);
  if (!Number.isInteger(invoiceId)) return res.status(400).json({ error: 'Invalid invoice id' });
  const returns = await prisma.return.findMany({
    where: { invoiceId },
    include: { items: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json(returns);
});

module.exports = router;
