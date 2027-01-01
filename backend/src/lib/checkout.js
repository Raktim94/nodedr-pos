const { z } = require('zod');
const prisma = require('./prisma');
const { computeSale } = require('./pricing');
const { roundMoney, roundCash } = require('./money');
const { packOf, paymentMethodsOf } = require('./countryPacks');
const { notifyStockChange } = require('./webhooks');
const { validateSerial, normalizeSerial, addMonths } = require('./serials');
const { qtySchema } = require('./qty');
const { hasPerm } = require('../middleware/auth');
const { parseRates } = require('./fx');
const terminal = require('./terminal');
const verifactu = require('./verifactu/service');
const { verifactuActive } = require('./region');

const { getSettings } = require('./settings');
const { lacksStock, reservedByProduct, availableOf, quantityByProduct } = require('./stock');
const { netOfSale, allocateTender } = require('./settlement');
const { httpError } = require('./http');
const { ORDER_STATUS, OPEN_ORDER_STATUSES } = require('./statuses');
const { maxLineRefund, unpaidOnBill, reversePoints } = require('./refunds');
const methodCode = z.string().regex(/^[A-Z0-9_]{2,20}$/);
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
    paymentMethod: methodCode.default('CASH'),
    // Split tender: how much was handed over by each method. Cash may exceed
    // what is left (change); the other methods may not.
    payments: z.array(z.object({ method: methodCode, amount: z.number().positive(), reference: z.string().trim().max(80).optional() })).min(1).max(6).optional(),
    taxExempt: z.boolean().optional(),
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
    // The buyer's tax number; its format depends on the country pack.
    customerGstin: z.string().trim().toUpperCase().max(30).optional().or(z.literal('')),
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
          include: { items: true, payments: true },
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
      const refund = rl.refundAmount != null ? roundMoney(Math.min(Math.max(0, rl.refundAmount), maxRefund)) : maxRefund;
      groupRefund = roundMoney(groupRefund + refund);
      returnValue = roundMoney(returnValue + refund);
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
      dueAdjusted = roundMoney(Math.max(0, Math.min(groupRefund, left, await unpaidOnBill(tx, original))));
      dueLeft.set(original.customerId, roundMoney(left - dueAdjusted));
      dueSetoff = roundMoney(dueSetoff + dueAdjusted);
    }
    returnRecords.push({ invoiceId: original.id, customerId: original.customerId, groupRefund, dueAdjusted, lines, original });
  }
  return { returnValue: roundMoney(returnValue - dueSetoff), restock, returnRecords, returnSerials };
}

// Loads the products being sold and refuses a line the shop can't cover.
// Units held for online orders are not for sale. `linePrices` (aligned with
// items) bills an online order at what the customer was quoted.
async function loadSaleLines(tx, settings, items, linePrices) {
  const productIds = items.map((i) => i.productId);
  const products = await tx.product.findMany({ where: { id: { in: productIds } } });
  const productMap = new Map(products.map((p) => [p.id, p]));

  const reserved = await reservedByProduct(tx, productIds);
  const wanted = quantityByProduct(items);
  const lines = [];
  for (const [index, item] of items.entries()) {
    const product = productMap.get(item.productId);
    if (!product) throw httpError(`Product ${item.productId} not found`, 404);
    const available = availableOf(product, reserved);
    if (lacksStock(settings, available, wanted.get(product.id))) {
      const held = reserved.get(product.id);
      throw httpError(`Insufficient stock for "${product.name}" (have ${product.stock}${held ? `, ${held} held for online orders` : ''}, need ${wanted.get(product.id)})`, 409);
    }
    const quoted = linePrices?.[index];
    lines.push({ product: quoted == null ? product : { ...product, sellingPrice: quoted, discountType: null, discountValue: 0 }, quantity: item.quantity });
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
      await tx.customer.update({ where: { id: owner.id }, data: { totalDue: roundMoney(Math.max(0, owner.totalDue - rr.dueAdjusted)) } });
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
  const newTotalDue = roundMoney(customer.totalDue + dueAmount - previousDuePaid);
  const creditDelta = (refundMode === 'CREDIT' ? refundValue : 0) - creditApplied;
  const newCredit = roundMoney(customer.creditBalance + creditDelta);
  await tx.customer.update({
    where: { id: customer.id },
    data: {
      loyaltyPoints: { increment: computed.pointsEarned - computed.pointsRedeemed },
      totalSpent: roundMoney(customer.totalSpent + computed.totalAmount),
      totalDue: newTotalDue,
      creditBalance: newCredit,
      visits: { increment: 1 },
    },
  });
}

// Methods this bill may use. Bills from a connected store may always say how
// the store was paid, whatever the till offers.
function assertMethods(settings, body, ctx) {
  const allowed = new Set(paymentMethodsOf(settings).map((m) => m.code));
  if (ctx.source && ctx.source !== 'POS') for (const m of ['CASH', 'UPI', 'CARD']) allowed.add(m);
  for (const method of body.payments ? body.payments.map((p) => p.method) : [body.paymentMethod]) {
    if (!allowed.has(method)) throw httpError(`Payment method ${method} is not enabled for this shop`, 400);
  }
}

// Exemption comes from the customer's record (set by an admin) or from an admin
// at the till: it lowers what is charged, so a cashier cannot just tick it.
function exemptFor(settings, body, customer, user) {
  const exempt = body.taxExempt ?? customer?.taxExempt ?? false;
  if (exempt && !customer?.taxExempt && user && user.role !== 'admin') {
    throw Object.assign(new Error('Only an admin can make a bill tax exempt'), { status: 403, code: 'PERMISSION_DENIED' });
  }
  if (exempt && verifactuActive(settings)) throw httpError('Tax-exempt bills are not supported with VERI*FACTU', 400);
  return exempt;
}

// What the split tenders add up to, by cash and everything else.
function splitTenders(payments, limit) {
  const sum = (list) => roundMoney(list.reduce((s, p) => s + p.amount, 0));
  const cash = sum(payments.filter((p) => p.method === 'CASH'));
  const other = sum(payments.filter((p) => p.method !== 'CASH'));
  if (other > limit + 1e-9) throw httpError(`Card and other payments (${other}) are more than what is owed (${limit})`, 400);
  return { cash, other };
}

async function claimOrder(tx, id) {
  const claimed = await tx.order.updateMany({ where: { id, status: { in: OPEN_ORDER_STATUSES } }, data: { status: ORDER_STATUS.COLLECTED } });
  if (claimed.count !== 1) throw httpError('Order was already collected or cancelled', 409);
}

async function performCheckoutOnce(body, ctx = {}) {
  // Idempotent API bills: a retry with the same (apiKey, externalRef)
  // returns the invoice already created instead of billing twice.
  if (ctx.apiKeyId && body.externalRef) {
    const prior = await prisma.invoice.findUnique({
      where: { apiKeyId_externalRef: { apiKeyId: ctx.apiKeyId, externalRef: body.externalRef } },
      include: { items: true, payments: true },
    });
    if (prior) return { invoice: prior, deduplicated: true };
  }

  if (body.clientRef) {
    const prior = await prisma.invoice.findUnique({ where: { clientRef: body.clientRef }, include: { items: true, payments: true } });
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

      // Billing an online order: claim it in this same transaction, so a crash,
      // a double click or a cancellation can't leave it half done, and its own
      // reservation stops counting against it.
      if (ctx.orderId) await claimOrder(tx, ctx.orderId);

      const lines = await loadSaleLines(tx, settings, body.items, ctx.linePrices);

      const serialPlan = await planSerials(tx, settings, body.items, lines);

      const { customer, pointsRedeemed } = await resolveCustomer(tx, body, settings);

      assertMethods(settings, body, ctx);
      const pattern = packOf(settings).taxIdPattern;
      if (body.customerGstin && pattern && !new RegExp(pattern).test(body.customerGstin)) {
        throw httpError(`Enter a valid ${packOf(settings).taxIdLabel}`, 400);
      }

      const computed = computeSale(lines, {
        discountType: body.discountType || null,
        discountValue: body.discountValue,
        pointsRedeemed,
        settings,
        exempt: exemptFor(settings, body, customer, ctx.user),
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
        creditApplied = roundMoney(Math.min(body.creditApplied, customer.creditBalance, Math.max(0, saleTotal - returnValue)));
      }

      // Net the returns and any spent credit against the sale. A positive net
      // is what the customer still pays; a negative net is money owed back.
      let { payable, grossRefund } = netOfSale({ saleTotal, returnValue, creditApplied });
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
        duePaidIntent = roundMoney(Math.max(0, Math.min(body.duePaid, customer.totalDue - cancelled)));
      }

      const split = body.payments && grossRefund === 0 ? body.payments : null;
      if (body.payments && !split) throw httpError('This bill pays money back, so it takes no payments', 400);

      // Countries without small coins round what is paid in cash.
      let roundingAmount = 0;
      const paysCash = split ? split.some((p) => p.method === 'CASH') : body.paymentMethod === 'CASH' && !verifiedTerminal;
      if (paysCash && settings.cashRounding > 0 && payable > 0) {
        const cashDue = roundMoney(payable - (split ? splitTenders(split, payable + duePaidIntent).other : 0));
        if (cashDue > 0) {
          roundingAmount = roundMoney(roundCash(cashDue, settings.cashRounding) - cashDue);
          payable = roundMoney(payable + roundingAmount);
          computed.totalAmount = roundMoney(computed.totalAmount + roundingAmount);
        }
      }

      const tenders = split ? splitTenders(split, roundMoney(payable + duePaidIntent)) : null;
      const methods = split ? [...new Set(split.map((p) => p.method))] : [];
      const paymentMethod = split ? (methods.length > 1 ? 'SPLIT' : methods[0]) : verifiedTerminal ? 'CARD' : body.paymentMethod;

      // The card must have paid for everything it is recorded as paying,
      // including an old due: otherwise money that never arrived is written off.
      if (verifiedTerminal) {
        const cardMustCover = split ? roundMoney(split.filter((p) => p.method === 'CARD').reduce((s, p) => s + p.amount, 0)) : roundMoney(payable + duePaidIntent);
        if (split && cardMustCover === 0) throw httpError('The card payment is not listed among the payments', 400);
        if (verifiedTerminal.amount + 0.0005 < cardMustCover) {
          throw httpError(
            duePaidIntent > 0
              ? `The card payment (${verifiedTerminal.amount}) does not cover the bill and the old due (${cardMustCover}). Remove the old due from this bill and collect it separately.`
              : `Card payment (${verifiedTerminal.amount}) is less than the bill (${cardMustCover})`,
            402
          );
        }
      }
      const tenderedCash = tenders ? roundMoney(tenders.cash + tenders.other) : paymentMethod === 'CASH' ? body.amountPaid : payable + duePaidIntent;
      const { amountPaid, previousDuePaid, changeDue, refundValue, dueAmount } = allocateTender({ payable, grossRefund, duePaidIntent, tenderedCash });

      // Foreign-currency tender: record what the customer handed over in
      // their currency at the server's own rate.
      let fxFields = {};
      if (body.payCurrency && body.payCurrency !== settings.currencyCode) {
        const rate = parseRates(settings)[body.payCurrency];
        if (!rate) throw httpError(`No exchange rate set for ${body.payCurrency}`, 400);
        fxFields = { payCurrency: body.payCurrency, payRate: rate, payAmount: roundMoney(amountPaid / rate) };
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
          taxInclusive: computed.taxInclusive,
          taxExempt: computed.taxExempt,
          roundingAmount,
          paymentMethod,
          ...(methods.length > 1
            ? {
                payments: {
                  // What was kept: change comes out of the cash handed over.
                  create: split
                    .reduce((rows, p) => {
                      const row = rows.find((r) => r.method === p.method);
                      if (row) row.amount = roundMoney(row.amount + p.amount);
                      else rows.push({ method: p.method, amount: p.amount, reference: p.reference || null });
                      return rows;
                    }, [])
                    .map((r) => (r.method === 'CASH' ? { ...r, amount: roundMoney(r.amount - changeDue) } : r))
                    .filter((r) => r.amount > 0),
                },
              }
            : {}),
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
        include: { items: true, payments: true },
      });

      // Spain VERI*FACTU: the sale's fiscal record is written in this same transaction, so a bill is never issued
      // without it (and a failure to produce it rolls the whole bill back).
      await verifactu.recordSale(tx, settings, created);

      await recordSerialMovements(tx, { serialPlan, returnSerials, lines, created, invoiceNumber });

      if (previousDuePaid > 0) {
        await tx.customerDuePayment.create({
          data: { customerId: customer.id, amount: previousDuePaid, note: `Bill ${invoiceNumber}`, method: methods.length > 1 ? (methods.includes('CASH') ? 'CASH' : methods[0]) : paymentMethod },
        });
      }

      await persistReturns(tx, { returnRecords, refundValue, refundMode, invoiceNumber, settings });
      await moveStock(tx, { sold: body.items, restock });

      if (customer) {
        // Re-read: returns above may have changed this customer's balances.
        const current = await tx.customer.findUnique({ where: { id: customer.id } });
        await updateCustomerBalances(tx, { customer: current, computed, dueAmount, previousDuePaid, refundMode, refundValue, creditApplied });
      }

      if (ctx.orderId) await ctx.onBilled(tx, created);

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

module.exports = { checkoutSchema, performCheckout, claimOrder };
