const { z } = require('zod');
const prisma = require('./prisma');
const { computeSale, round2 } = require('./pricing');
const { notifyStockChange } = require('./webhooks');
const { validateSerial, normalizeSerial, addMonths } = require('./serials');
const { qtySchema } = require('./qty');
const { hasPerm } = require('../middleware/auth');
const { parseRates } = require('./fx');
const terminal = require('./terminal');
const verifactu = require('./verifactu/service');

const { getSettings } = require('./settings');
const { lacksStock, quantityByProduct } = require('./stock');
const { netOfSale, allocateTender } = require('./settlement');
const { httpError } = require('./http');
const { maxLineRefund, unpaidOnBill, reversePoints } = require('./refunds');
const checkoutSchema = z
  .object({
    customerName: z.string().trim().max(200).optional().or(z.literal('')),
    customerPhone: z.string().trim().max(30).optional().or(z.literal('')),
    items: z
      .array(
        z.object({
          productId: z.number().int().positive(),
          quantity: qtySchema,
          // IMEI / serial numbers for serial-tracked products — exactly
          // `quantity` of them, each an in-stock unit of that product.
          serials: z.array(z.string().trim().min(1).max(64)).max(1000).optional(),
        })
      )
      .default([]),
    discountType: z.enum(['percent', 'amount']).nullish(),
    discountValue: z.number().min(0).default(0),
    pointsRedeemed: z.number().int().min(0).default(0),
    paymentMethod: z.enum(['CASH', 'UPI', 'CARD']).default('CASH'),
    amountPaid: z.number().min(0).default(0),
    // Old outstanding due the customer chooses to clear as part of this bill.
    // Added on top of the goods total for what the cashier collects.
    duePaid: z.number().min(0).default(0),
    // Items being returned on this bill, grouped by the original invoice they
    // were sold on. refundAmount is optional per line (defaults to the price
    // originally charged for that quantity) so the cashier can refund less.
    returns: z
      .array(
        z.object({
          invoiceId: z.number().int().positive(),
          items: z
            .array(
              z.object({
                invoiceItemId: z.number().int().positive(),
                quantity: qtySchema,
                refundAmount: z.number().min(0).optional(),
                // Required for serial-tracked items: which sold units come back.
                serials: z.array(z.string().trim().min(1).max(64)).max(1000).optional(),
              })
            )
            .min(1),
        })
      )
      .default([]),
    // How to settle a refund that exceeds the purchase: pay it out in cash or
    // keep it as reusable store credit on the customer.
    refundMode: z.enum(['CASH', 'CREDIT']).default('CASH'),
    // Existing store credit the customer spends on this bill.
    creditApplied: z.number().min(0).default(0),
    // Idempotency key for API/webhook bills — the same ref never bills twice.
    externalRef: z.string().trim().min(1).max(120).optional(),
    // Till-side idempotency key: a repeated request returns the first bill.
    clientRef: z.string().trim().min(8).max(64).optional(),
    customerGstin: z.string().trim().toUpperCase().regex(/^[0-9A-Z]{15}$/, 'GSTIN must be 15 characters').optional().or(z.literal('')),
    // Multi-currency: the currency the customer pays in. The RATE is always
    // taken from the server's own table, never from the client.
    payCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
    // Card terminal: id of a payment the reader reports as completed. The
    // server re-verifies it with the provider before trusting it.
    terminalPaymentId: z.string().trim().max(100).optional(),
  })
  .refine((d) => d.items.length > 0 || d.returns.length > 0 || d.duePaid > 0, {
    message: 'Add an item to sell, a return, or a previous due to collect',
  })
  .refine(
    (d) => {
      const ids = d.returns.flatMap((g) => g.items.map((l) => l.invoiceItemId));
      return new Set(ids).size === ids.length;
    },
    { message: 'Each invoice line may appear only once in the returns' }
  );


async function nextInvoiceNumber(tx) {
  const count = await tx.invoice.count();
  const year = new Date().getFullYear();
  return `INV-${year}-${String(count + 1).padStart(5, '0')}`;
}

/**
 * Finalizes a sale. Every money figure is computed server-side from the
 * catalog and settings; the caller only supplies product ids, quantities and
 * intent. Used by the POS route, the External API and MCP so all three share
 * one set of rules. ctx = { source, apiKeyId, cashierName }.
 * Throws errors carrying `.status`.
 */
async function performCheckout(body, ctx = {}) {
  // Concurrent checkouts can compute the same invoice number (count + 1) or
  // race on the same externalRef: both end in a unique-constraint error with
  // the loser fully rolled back. Retry the number clash; answer an
  // externalRef clash with the bill that won.
  for (let attempt = 0; ; attempt++) {
    try {
      return await performCheckoutOnce(body, ctx);
    } catch (e) {
      if (e?.code !== 'P2002') throw e;
      if (ctx.apiKeyId && body.externalRef && /externalRef/.test(JSON.stringify(e.meta ?? {}))) {
        const prior = await prisma.invoice.findUnique({
          where: { apiKeyId_externalRef: { apiKeyId: ctx.apiKeyId, externalRef: body.externalRef } },
          include: { items: true },
        });
        if (prior) return { invoice: prior, deduplicated: true };
      }
      if (attempt >= 3) throw e;
    }
  }
}

// Validates every line returned on this bill against its ORIGINAL invoice:
// the item must belong to that invoice and the quantity can't exceed what's
// still returnable (sold minus already returned). The refund defaults to what
// was originally charged for that quantity and can only be lowered, never
// raised above it — you can't refund more than the customer paid.
async function collectReturns(tx, returns) {
  let returnValue = 0;
  let dueSetoff = 0;
  const dueLeft = new Map(); // customerId -> due not yet cancelled by this bill
  const restock = new Map();
  const returnRecords = [];
  const returnSerials = [];
  for (const grp of returns) {
    const original = await tx.invoice.findUnique({ where: { id: grp.invoiceId }, include: { items: true } });
    if (!original) throw httpError(`Invoice ${grp.invoiceId} not found for return`, 404);
    const itemMap = new Map(original.items.map((it) => [it.id, it]));
    const lines = [];
    let groupRefund = 0;
    for (const rl of grp.items) {
      const invItem = itemMap.get(rl.invoiceItemId);
      if (!invItem) throw httpError('Return item not found on that invoice', 404);
      const already = await tx.returnItem.aggregate({
        where: { invoiceItemId: invItem.id },
        _sum: { quantity: true },
      });
      const returnable = invItem.quantity - (already._sum.quantity || 0);
      if (rl.quantity > returnable + 1e-9) {
        throw httpError(`Only ${returnable} of "${invItem.name}" can still be returned`, 409);
      }
      const maxRefund = maxLineRefund(original, invItem, rl.quantity);
      const refund = rl.refundAmount != null ? round2(Math.min(Math.max(0, rl.refundAmount), maxRefund)) : maxRefund;
      groupRefund = round2(groupRefund + refund);
      returnValue = round2(returnValue + refund);
      restock.set(invItem.productId, (restock.get(invItem.productId) || 0) + rl.quantity);
      // If IMEIs were recorded on this line, the return must say which ones come back.
      const soldUnits = await tx.serialUnit.findMany({ where: { invoiceItemId: invItem.id, status: 'SOLD' } });
      if (soldUnits.length > 0) {
        const sers = new Set((rl.serials || []).map(normalizeSerial));
        const back = soldUnits.filter((u) => sers.has(u.serial));
        if (sers.size !== rl.quantity || back.length !== sers.size) {
          throw httpError(`Returning "${invItem.name}": enter the ${rl.quantity} IMEI / serial number(s) being returned (from this bill)`, 400);
        }
        returnSerials.push(...back.map((u) => ({ id: u.id, invoiceId: original.id })));
      }
      lines.push({
        invoiceItemId: invItem.id,
        productId: invItem.productId,
        name: invItem.name,
        quantity: rl.quantity,
        refundAmount: refund,
      });
    }
    let dueAdjusted = 0;
    if (original.customerId) {
      if (!dueLeft.has(original.customerId)) {
        const owner = await tx.customer.findUnique({ where: { id: original.customerId } });
        dueLeft.set(original.customerId, owner.totalDue);
      }
      const left = dueLeft.get(original.customerId);
      dueAdjusted = round2(Math.max(0, Math.min(groupRefund, left, await unpaidOnBill(tx, original))));
      dueLeft.set(original.customerId, round2(left - dueAdjusted));
      dueSetoff = round2(dueSetoff + dueAdjusted);
    }
    returnRecords.push({ invoiceId: original.id, customerId: original.customerId, groupRefund, dueAdjusted, lines, original });
  }
  return { returnValue: round2(returnValue - dueSetoff), restock, returnRecords, returnSerials };
}

// Loads the products being sold and refuses a line the shop can't cover.
async function loadSaleLines(tx, settings, items) {
  const productIds = items.map((i) => i.productId);
  const products = await tx.product.findMany({ where: { id: { in: productIds } } });
  const productMap = new Map(products.map((p) => [p.id, p]));

  const wanted = quantityByProduct(items);
  const lines = [];
  for (const item of items) {
    const product = productMap.get(item.productId);
    if (!product) throw httpError(`Product ${item.productId} not found`, 404);
    if (lacksStock(settings, product.stock, wanted.get(product.id))) {
      throw httpError(`Insufficient stock for "${product.name}" (have ${product.stock}, need ${wanted.get(product.id)})`, 409);
    }
    lines.push({ product, quantity: item.quantity });
  }
  return lines;
}

async function planSerials(tx, settings, items, lines) {
  // IMEI / serial numbers are captured at the moment of SALE only (never
  // pre-registered in stock), and only when the shop switched the feature
  // on and the product is flagged. A unit can be sold once; it can be sold
  // again only after it was returned.
  const tracking = Boolean(settings.serialTracking);
  const serialPlan = []; // [{ lineIndex, serials, existing: Map(serial -> unit) }]
  const seenSerials = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const product = lines[i].product;
    if (!tracking) continue; // feature off: serials are ignored, the product sells like any other
    if (!product.trackSerial) {
      if (item.serials?.length) throw httpError(`"${product.name}" does not use IMEI / serial numbers`, 400);
      continue;
    }
    const wanted = (item.serials || []).map((s) => {
      const v = validateSerial(s);
      if (!v.ok) throw httpError(v.error, 400);
      return v.serial;
    });
    if (wanted.length !== item.quantity) {
      throw httpError(`"${product.name}" needs ${item.quantity} IMEI / serial number(s), got ${wanted.length}`, 400);
    }
    for (const s of wanted) {
      if (seenSerials.has(s)) throw httpError(`IMEI / serial ${s} appears twice on this bill`, 400);
      seenSerials.add(s);
    }
    const units = await tx.serialUnit.findMany({ where: { serial: { in: wanted } }, include: { invoiceItem: { select: { invoice: { select: { invoiceNumber: true } } } } } });
    const existing = new Map(units.map((u) => [u.serial, u]));
    for (const s of wanted) {
      const u = existing.get(s);
      if (!u) continue;
      if (u.status === 'SOLD') {
        throw httpError(`IMEI / serial ${s} was already sold${u.invoiceItem ? ` on ${u.invoiceItem.invoice.invoiceNumber}` : ''} — return it first`, 409);
      }
      if (u.productId !== product.id) throw httpError(`IMEI / serial ${s} belongs to a different product`, 409);
    }
    serialPlan.push({ lineIndex: i, serials: wanted, existing });
  }
  return serialPlan;
}

async function resolveCustomer(tx, body, settings) {
  // Resolve customer (needed for loyalty). Match by phone; create if new
  // and a name was given. Cap redeemable points at the customer's balance.
  let customer = null;
  if (body.customerPhone) {
    customer = await tx.customer.findUnique({ where: { phone: body.customerPhone } });
    if (!customer && body.customerName) {
      customer = await tx.customer.create({
        data: { name: body.customerName, phone: body.customerPhone },
      });
    }
  }

  let pointsRedeemed = body.pointsRedeemed;
  if (!settings.loyaltyEnabled || !customer) pointsRedeemed = 0;
  if (customer && pointsRedeemed > customer.loyaltyPoints) pointsRedeemed = customer.loyaltyPoints;
  return { customer, pointsRedeemed };
}

function assertDiscountAllowed(user, computed) {
  // Granular rights: a manual discount needs the 'discount' right and is
  // capped at the cashier's own limit (% of the pre-discount subtotal).
  if (user && computed.discountAmount > 0) {
    if (!hasPerm(user, 'discount')) {
      throw Object.assign(new Error("You don't have permission to give discounts"), { status: 403, code: 'PERMISSION_DENIED' });
    }
    const cap = user.role === 'admin' ? null : user.maxDiscountPercent;
    if (cap != null && computed.subtotal > 0 && (computed.discountAmount / computed.subtotal) * 100 > cap + 1e-9) {
      throw Object.assign(new Error(`Your discount limit is ${cap}% of the bill`), { status: 403, code: 'DISCOUNT_LIMIT' });
    }
  }
}

// The units sold on this bill become SOLD (with their warranty clock) and the
// units returned on it become RETURNED, each with an audit event.
async function recordSerialMovements(tx, { serialPlan, returnSerials, lines, created, invoiceNumber }) {
  const soldAt = new Date();
  for (const plan of serialPlan) {
    const invItem = created.items[plan.lineIndex];
    const months = lines[plan.lineIndex].product.warrantyMonths || 0;
    const warrantyEndsAt = months > 0 ? addMonths(soldAt, months) : null;
    for (const serial of plan.serials) {
      const prev = plan.existing.get(serial);
      const unit = prev
        ? await tx.serialUnit.update({ where: { id: prev.id }, data: { status: 'SOLD', invoiceItemId: invItem.id, soldAt, warrantyEndsAt } })
        : await tx.serialUnit.create({ data: { productId: lines[plan.lineIndex].product.id, serial, status: 'SOLD', invoiceItemId: invItem.id, soldAt, warrantyEndsAt } });
      await tx.serialEvent.create({ data: { serialId: unit.id, type: 'SOLD', invoiceId: created.id, note: invoiceNumber } });
    }
  }
  for (const rs of returnSerials) {
    await tx.serialUnit.update({ where: { id: rs.id }, data: { status: 'RETURNED' } });
    await tx.serialEvent.create({ data: { serialId: rs.id, type: 'RETURNED', invoiceId: rs.invoiceId, note: invoiceNumber } });
  }
}

// Persists the returns taken on this bill (audit trail + fiscal record).
async function persistReturns(tx, { returnRecords, refundValue, refundMode, invoiceNumber, settings }) {
  for (const rr of returnRecords) {
    await reversePoints(tx, rr.original, rr.lines);
    if (rr.dueAdjusted > 0) {
      const owner = await tx.customer.findUnique({ where: { id: rr.customerId } });
      await tx.customer.update({ where: { id: owner.id }, data: { totalDue: round2(Math.max(0, owner.totalDue - rr.dueAdjusted)) } });
    }
    const createdReturn = await tx.return.create({
      data: {
        invoiceId: rr.invoiceId,
        customerId: rr.customerId,
        totalRefund: rr.groupRefund,
        dueAdjusted: rr.dueAdjusted,
        refundMethod: refundValue > 0 ? refundMode : 'BILL_OFFSET',
        note: `Bill ${invoiceNumber}`,
        items: { create: rr.lines },
      },
      include: { items: true },
    });
    await verifactu.recordReturn(tx, settings, createdReturn, rr.original.items);
  }
}

// Returned units go back on the shelf; sold units come off it.
async function moveStock(tx, { sold, restock }) {
  for (const [productId, qty] of restock) {
    await tx.product.update({ where: { id: productId }, data: { stock: { increment: qty } } });
  }
  for (const item of sold) {
    await tx.product.update({ where: { id: item.productId }, data: { stock: { decrement: item.quantity } } });
  }
}

// Running balances the POS reads back on the customer's next visit.
async function updateCustomerBalances(tx, { customer, computed, dueAmount, previousDuePaid, refundMode, refundValue, creditApplied }) {
  // totalDue ("udhaar") and creditBalance are the running balances the
  // POS reads back on the customer's next visit. They used to be kept
  // with Prisma `increment`, which performs the addition inside SQLite's
  // REAL (float) column — so tiny binary rounding residue accumulated
  // across many bills and a fully-paid customer could keep showing e.g.
  // Rs. 0.00…03 still owing that never cleared, and reappeared on the
  // next bill. Compute the new balances in JS and round to paise so the
  // stored value is always clean (round2 collapses sub-paise noise to
  // exactly 0). Safe read-modify-write: we're inside the checkout
  // $transaction and already hold this customer row.
  const newTotalDue = round2(customer.totalDue + dueAmount - previousDuePaid);
  const creditDelta = (refundMode === 'CREDIT' ? refundValue : 0) - creditApplied;
  const newCredit = round2(customer.creditBalance + creditDelta);
  await tx.customer.update({
    where: { id: customer.id },
    data: {
      loyaltyPoints: { increment: computed.pointsEarned - computed.pointsRedeemed },
      totalSpent: round2(customer.totalSpent + computed.totalAmount),
      totalDue: newTotalDue,
      creditBalance: newCredit,
      visits: { increment: 1 },
    },
  });
}

async function performCheckoutOnce(body, ctx = {}) {
  // Idempotent API bills: a retry with the same (apiKey, externalRef)
  // returns the invoice already created instead of billing twice.
  if (ctx.apiKeyId && body.externalRef) {
    const prior = await prisma.invoice.findUnique({
      where: { apiKeyId_externalRef: { apiKeyId: ctx.apiKeyId, externalRef: body.externalRef } },
      include: { items: true },
    });
    if (prior) return { invoice: prior, deduplicated: true };
  }

  if (body.clientRef) {
    const prior = await prisma.invoice.findUnique({ where: { clientRef: body.clientRef }, include: { items: true } });
    if (prior) return { invoice: prior, deduplicated: true };
  }

  // Card terminal payment: confirmed with the provider BEFORE the DB
  // transaction (a network call must never run while holding SQLite's write
  // lock). The amount is compared to the computed payable inside it.
  let verifiedTerminal = null;
  if (body.terminalPaymentId) {
    if (await prisma.invoice.findFirst({ where: { paymentRef: body.terminalPaymentId }, select: { id: true } })) {
      throw httpError('That card payment was already used for another bill', 409);
    }
    const st = await terminal.getStatus(body.terminalPaymentId);
    if (st.status !== 'PAID') throw httpError(`Card payment is not completed (${st.status})`, 402);
    verifiedTerminal = { id: body.terminalPaymentId, amount: st.amount };
  }

  {
    const result = await prisma.$transaction(async (tx) => {
      const settings = await getSettings(tx);
      if (!settings) throw httpError('Shop settings not configured', 400);

      const lines = await loadSaleLines(tx, settings, body.items);

      const serialPlan = await planSerials(tx, settings, body.items, lines);

      const { customer, pointsRedeemed } = await resolveCustomer(tx, body, settings);

      const computed = computeSale(lines, {
        discountType: body.discountType || null,
        discountValue: body.discountValue,
        pointsRedeemed,
        settings,
      });

      const saleTotal = computed.totalAmount;

      assertDiscountAllowed(ctx.user, computed);

      const { returnValue, restock, returnRecords, returnSerials } = await collectReturns(tx, body.returns);

      // --- Store credit the customer spends on this bill -------------------
      // Capped at the balance AND at what's still owed after returns, so
      // credit only ever reduces the payable — it can never be cashed out by
      // "spending" more of it than the purchase is worth.
      let creditApplied = 0;
      if (body.creditApplied > 0) {
        if (!customer) throw httpError('A customer is required to use store credit', 400);
        creditApplied = round2(Math.min(body.creditApplied, customer.creditBalance, Math.max(0, saleTotal - returnValue)));
      }

      // Net the returns and any spent credit against the sale. A positive net
      // is what the customer still pays; a negative net is money owed back.
      const { payable, grossRefund } = netOfSale({ saleTotal, returnValue, creditApplied });
      let refundMode = null;
      if (grossRefund > 0) {
        refundMode = body.refundMode;
        if (refundMode === 'CREDIT' && !customer) {
          throw httpError('A customer is required to keep a refund as store credit', 400);
        }
      }

      // Old due the customer wants cleared on this bill, capped at what they
      // actually owe (never raised by anything the client sends).
      let duePaidIntent = 0;
      if (body.duePaid > 0) {
        if (!customer) {
          throw httpError('A customer (with phone number) is required to clear a previous due', 400);
        }
        const cancelled = returnRecords.filter((r) => r.customerId === customer.id).reduce((s, r) => s + r.dueAdjusted, 0);
        duePaidIntent = round2(Math.max(0, Math.min(body.duePaid, customer.totalDue - cancelled)));
      }

      // The card must have paid for everything this bill writes off, including
      // an old due: otherwise the due is cleared with money that never arrived.
      const cardMustCover = round2(payable + duePaidIntent);
      if (verifiedTerminal && verifiedTerminal.amount + 0.005 < cardMustCover) {
        throw httpError(
          duePaidIntent > 0
            ? `The card payment (${verifiedTerminal.amount}) does not cover the bill and the old due (${cardMustCover}). Remove the old due from this bill and collect it separately.`
            : `Card payment (${verifiedTerminal.amount}) is less than the bill (${payable})`,
          402
        );
      }
      const paymentMethod = verifiedTerminal ? 'CARD' : body.paymentMethod;
      const tenderedCash = paymentMethod === 'CASH' ? body.amountPaid : payable + duePaidIntent;
      const { amountPaid, previousDuePaid, changeDue, refundValue, dueAmount } = allocateTender({ payable, grossRefund, duePaidIntent, tenderedCash });

      // Foreign-currency tender: record what the customer handed over in
      // their currency at the server's own rate.
      let fxFields = {};
      if (body.payCurrency && body.payCurrency !== settings.currencyCode) {
        const rate = parseRates(settings)[body.payCurrency];
        if (!rate) throw httpError(`No exchange rate set for ${body.payCurrency}`, 400);
        fxFields = { payCurrency: body.payCurrency, payRate: rate, payAmount: round2(amountPaid / rate) };
      }
      // Paying short of the net payable becomes a new due — needs a customer.
      if (dueAmount > 0 && !customer) {
        throw Object.assign(
          new Error('A customer (with phone number) is required to record a due/partial-payment amount'),
          { status: 400 }
        );
      }

      const openShift = ctx.user ? await tx.shift.findFirst({ where: { userId: ctx.user.id, closedAt: null }, select: { id: true } }) : null;
      const invoiceNumber = await nextInvoiceNumber(tx);
      const created = await tx.invoice.create({
        data: {
          invoiceNumber,
          customerId: customer?.id ?? null,
          customerName: body.customerName || customer?.name || 'Walk-in Customer',
          customerPhone: body.customerPhone || null,
          subtotal: computed.subtotal,
          discountType: computed.discountType,
          discountValue: computed.discountValue,
          discountAmount: computed.discountAmount,
          taxAmount: computed.taxAmount,
          loyaltyDiscount: computed.loyaltyDiscount,
          totalAmount: computed.totalAmount,
          paymentMethod,
          paymentRef: verifiedTerminal?.id ?? null,
          customerGstin: body.customerGstin || null,
          ...fxFields,
          amountPaid,
          changeDue,
          dueAmount,
          previousDuePaid,
          returnValue,
          creditApplied,
          refundValue,
          refundMode,
          pointsRedeemed: computed.pointsRedeemed,
          pointsEarned: computed.pointsEarned,
          source: ctx.source || 'POS',
          externalRef: body.externalRef ?? null,
          clientRef: body.clientRef ?? null,
          apiKeyId: ctx.apiKeyId ?? null,
          cashierName: ctx.cashierName ?? null,
          shiftId: openShift?.id ?? null,
          items: { create: computed.items.map((it, i) => ({ ...it, warrantyMonths: lines[i].product.warrantyMonths || 0, costPrice: lines[i].product.purchasePrice || 0 })) },
        },
        include: { items: true },
      });

      // Spain VERI*FACTU: the sale's fiscal record is written in this same transaction, so a bill is never issued
      // without it (and a failure to produce it rolls the whole bill back).
      await verifactu.recordSale(tx, settings, created);

      await recordSerialMovements(tx, { serialPlan, returnSerials, lines, created, invoiceNumber });

      if (previousDuePaid > 0) {
        await tx.customerDuePayment.create({
          data: { customerId: customer.id, amount: previousDuePaid, note: `Bill ${invoiceNumber}`, method: paymentMethod },
        });
      }

      await persistReturns(tx, { returnRecords, refundValue, refundMode, invoiceNumber, settings });
      await moveStock(tx, { sold: body.items, restock });

      if (customer) {
        // Re-read: returns above may have changed this customer's balances.
        const current = await tx.customer.findUnique({ where: { id: customer.id } });
        await updateCustomerBalances(tx, { customer: current, computed, dueAmount, previousDuePaid, refundMode, refundValue, creditApplied });
      }

      return { created, restockProductIds: [...restock.keys()] };
    });

    const { created: invoice, restockProductIds } = result;

    // Linked storefront webhooks (stock changed) — outside the transaction and
    // never awaited; see lib/webhooks.js.
    const touched = [...new Set([...body.items.map((i) => i.productId), ...restockProductIds])];
    if (touched.length > 0) {
      prisma.product
        .findMany({ where: { id: { in: touched }, sku: { not: null } } })
        .then((products) => notifyStockChange(products.map((p) => ({ sku: p.sku, stock: p.stock }))))
        .catch((err) => console.error('post-checkout stock webhook lookup failed', err));
    }
    return { invoice, deduplicated: false };
  }
}

module.exports = { checkoutSchema, performCheckout };
