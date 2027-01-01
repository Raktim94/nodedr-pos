// Online orders from e-commerce stores (API / WooCommerce / Shopify) —
// click-and-collect or delivery.
//
// Stock model: an order does NOT move Product.stock. Open orders (NEW,
// PACKING, READY) are *reservations*: availability = stock − reserved (see
// lib/stock.js; every sale path obeys it). Stock is only decremented when the
// order is handed over (COLLECTED), so cancelling needs no stock unwinding.
//
// Billing follows who took the money. An order the website already charged
// (`paid`) is handed over WITHOUT a POS bill — the website issued the invoice,
// billing again would double-count the sale. An order to be paid on hand-over
// (`paid: false`) is billed here, at the prices the customer was quoted.
// The cashier can override either way.
const crypto = require('crypto');
const prisma = require('./prisma');
const { priceOrder } = require('./orderPricing');
const { performCheckout, checkoutSchema, claimOrder } = require('./checkout');
const { notifyEvent, notifyStockChange } = require('./webhooks');
const { enqueueStatus } = require('./outbox');
const { validateSerial, addMonths } = require('./serials');

const { getSettings } = require('./settings');
const { lacksStock, reservedByProduct, availableOf, quantityByProduct } = require('./stock');
const { httpError } = require('./http');
const { parseJson } = require('./tax');

const { ORDER_STATUS, OPEN_ORDER_STATUSES, ORDER_TRANSITIONS } = require('./statuses');

const withItems = { include: { items: true } };

// ---- things staff must look at ----------------------------------------------
const flagsOf = (o) => parseJson(o.attention, []);
const withFlag = (flags, code, message) => [...flags.filter((f) => f.code !== code), { code, message }];
const withoutFlag = (flags, code) => flags.filter((f) => f.code !== code);
const packFlags = (flags) => (flags.length ? JSON.stringify(flags) : null);

// 6 chars, no look-alikes (0/O, 1/I) — read out loud or scanned as Code128.
function pickupCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
}

// Sellable stock changed without physical stock moving: tell API storefronts.
// (WooCommerce/Shopify are queued by database triggers, see lib/outbox.js.)
function announceAvailability(productIds) {
  if (!productIds.length) return;
  prisma.product
    .findMany({ where: { id: { in: productIds }, sku: { not: null } }, select: { sku: true, stock: true } })
    .then(notifyStockChange)
    .catch((e) => console.error('availability webhook lookup failed:', e.message));
}
const productIdsOf = (order) => [...new Set((order.items || []).map((i) => i.productId))];

/** items: [{ productId, quantity }] — prices always come from the catalog. */
async function createOrder(input) {
  const { channel, externalId = null, fulfilment = 'PICKUP', customer = {}, items, note = null, paid = false, paymentRef = null, apiKeyId = null, shippingAddress = null, holdMinutes = null } = input;
  if (!items?.length) throw httpError('Order has no items');
  // externalId is only unique within its sender (API key / connected store), so
  // one key can neither read nor squat another key's order ids.
  const dedupScope = apiKeyId ? `key:${apiKeyId}` : '';
  const dedupWhere = { channel_dedupScope_externalId: { channel, dedupScope, externalId } };

  const create = () => prisma.$transaction(async (tx) => {
    if (externalId) {
      const prior = await tx.order.findUnique({ where: dedupWhere, ...withItems });
      if (prior) return { order: prior, deduplicated: true };
    }
    if (paymentRef) await assertPaymentRefFree(tx, { id: 0, apiKeyId }, paymentRef);
    const settings = await getSettings(tx);
    const products = await tx.product.findMany({ where: { id: { in: items.map((i) => i.productId) } } });
    const map = new Map(products.map((p) => [p.id, p]));
    const reserved = await reservedByProduct(tx, [...map.keys()]);

    const wanted = quantityByProduct(items);
    const priced = [];
    for (const it of items) {
      const p = map.get(it.productId);
      if (!p) throw httpError(`Product ${it.productId} not found`, 404);
      const available = availableOf(p, reserved);
      if (lacksStock(settings, available, wanted.get(p.id))) {
        throw httpError(`Not enough stock for "${p.name}" (available ${Math.max(0, available)})`, 409);
      }
      priced.push({ product: p, quantity: it.quantity });
    }
    // Delivery charge and minimum order are the shop's rules for its own API
    // storefronts; WooCommerce/Shopify apply theirs before the order arrives.
    const sums = priceOrder(priced, { settings, fulfilment, storeRules: channel === 'API' });
    if (sums.belowMinimum) throw httpError(`The minimum order is ${sums.minOrderValue}`, 400);
    const order = await tx.order.create({
      data: {
        channel, externalId, dedupScope, fulfilment, pickupCode: pickupCode(), note, paid, paymentRef, apiKeyId,
        total: sums.total, taxAmount: sums.taxAmount, deliveryFee: sums.deliveryFee,
        shippingAddress: shippingAddress ? JSON.stringify(shippingAddress) : null,
        holdExpiresAt: holdMinutes && !paid ? new Date(Date.now() + holdMinutes * 60_000) : null,
        customerName: customer.name || 'Online Customer', customerPhone: customer.phone || null, customerEmail: customer.email || null,
        items: { create: sums.items.map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity, price: i.price })) },
      },
      ...withItems,
    });
    return { order, deduplicated: false };
  });

  let out;
  try {
    out = await create();
  } catch (e) {
    // Another process won the same externalId: answer with its order.
    if (e.code !== 'P2002' || !externalId) throw e;
    out = await create();
  }
  if (!out.deduplicated) {
    emitOrderEvent('order.created', out.order, null);
    announceAvailability(productIdsOf(out.order));
  }
  return out;
}

// A payment reference settles one order. Replaying it on another is refused.
async function assertPaymentRefFree(db, order, paymentRef) {
  const other = await db.order.findFirst({ where: { paymentRef, id: { not: order.id }, apiKeyId: order.apiKeyId }, select: { id: true } });
  if (other) throw httpError('That payment reference already belongs to another order', 409);
}

// The website's payment gateway confirmed the money for an order placed unpaid.
// `amount`, when sent, must cover the order.
async function markPaid(id, paymentRef, amount) {
  const { order, changed, refund } = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUnique({ where: { id }, ...withItems });
    if (!o) throw httpError('Order not found', 404);
    // A repeated confirmation of the same payment is fine.
    if (o.paid && o.paymentRef === paymentRef) return { order: o, changed: false, refund: o.status === ORDER_STATUS.CANCELLED };
    if (o.paid) throw httpError('Order is already paid with a different reference', 409);
    await assertPaymentRefFree(tx, o, paymentRef);
    if (amount != null && amount + 0.005 < o.total) throw httpError(`Payment ${amount} does not cover the order total ${o.total}`, 409);
    if (o.status === ORDER_STATUS.CANCELLED) {
      // Money arrived after the hold ran out. Keep the record so staff see it.
      const flags = withFlag(flagsOf(o), 'REFUND_REQUIRED', `Payment ${paymentRef} arrived after the order was cancelled. Refund the customer.`);
      const late = await tx.order.update({ where: { id }, data: { paid: true, paymentRef, refundStatus: 'REQUIRED', attention: packFlags(flags) }, ...withItems });
      return { order: late, changed: true, refund: true };
    }
    const paidNow = await tx.order.update({ where: { id }, data: { paid: true, paymentRef, holdExpiresAt: null }, ...withItems });
    return { order: paidNow, changed: true, refund: false };
  });
  if (changed) emitOrderEvent('order.updated', order, order.status);
  if (refund) throw httpError('Order is CANCELLED and can no longer be paid; refund the customer if they were charged', 409);
  return order;
}

// Releases stock held by orders whose payment never arrived. Only untouched
// orders: once the shop starts packing, a person decides.
async function expireUnpaidOrders(now = new Date()) {
  const where = { status: ORDER_STATUS.NEW, paid: false, holdExpiresAt: { lt: now } };
  for (const { id } of await prisma.order.findMany({ where, select: { id: true } })) {
    const claimed = await prisma.order.updateMany({ where: { id, ...where }, data: { status: ORDER_STATUS.CANCELLED } });
    if (claimed.count !== 1) continue;
    const order = await prisma.order.findUnique({ where: { id }, ...withItems });
    await enqueueStatus(prisma, order);
    emitOrderEvent('order.updated', order, ORDER_STATUS.NEW);
    announceAvailability(productIdsOf(order));
  }
}

function startOrderExpiry() {
  const run = () => expireUnpaidOrders().catch((e) => console.error('order expiry failed:', e.message));
  setInterval(run, 30_000).unref();
  run();
}

// Signed webhook to the API-key owner. Never awaited: the till does not wait on
// a storefront. The push to WooCommerce/Shopify is queued in the transaction
// that changed the order (lib/outbox.js).
function emitOrderEvent(event, order, previousStatus) {
  const data = { ...publicOrder(order), previousStatus };
  notifyEvent(event, data, { apiKeyId: order.apiKeyId });
}

function publicOrder(o) {
  return {
    id: o.id, channel: o.channel, externalId: o.externalId, status: o.status, fulfilment: o.fulfilment,
    pickupCode: o.pickupCode, customerName: o.customerName, customerPhone: o.customerPhone, customerEmail: o.customerEmail,
    total: o.total, taxAmount: o.taxAmount, deliveryFee: o.deliveryFee, paid: o.paid, paymentRef: o.paymentRef, note: o.note,
    shippingAddress: parseJson(o.shippingAddress, null), holdExpiresAt: o.holdExpiresAt,
    sourceTotals: parseJson(o.sourceTotals, null), unmatched: parseJson(o.unmatched, []), attention: flagsOf(o), refundStatus: o.refundStatus,
    invoiceId: o.invoiceId, createdAt: o.createdAt, updatedAt: o.updatedAt,
    items: (o.items || []).map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity, price: i.price })),
  };
}

// Cancelling a paid order never moves money: it only says a refund is owed.
function cancellationData(o) {
  if (!o.paid || o.refundStatus === 'REFUNDED') return {};
  return { refundStatus: 'REQUIRED', attention: packFlags(withFlag(flagsOf(o), 'REFUND_REQUIRED', 'Paid order cancelled. Refund the customer through your payment provider.')) };
}

async function setStatus(id, status) {
  const { updated, previous } = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUnique({ where: { id } });
    if (!o) throw httpError('Order not found', 404);
    if (!(ORDER_TRANSITIONS[o.status] || []).includes(status)) throw httpError(`Cannot move an order from ${o.status} to ${status}`, 409);
    // Conditional on the status just read, so a hand-over in between wins.
    const claimed = await tx.order.updateMany({ where: { id, status: o.status }, data: { status, ...(status === ORDER_STATUS.CANCELLED ? cancellationData(o) : {}) } });
    if (claimed.count !== 1) throw httpError('The order changed; reload and try again', 409);
    const after = await tx.order.findUnique({ where: { id }, ...withItems });
    await enqueueStatus(tx, after);
    return { updated: after, previous: o.status };
  });
  emitOrderEvent('order.updated', updated, previous);
  if (status === ORDER_STATUS.CANCELLED) announceAvailability(productIdsOf(updated));
  return updated;
}

/**
 * Hand the order over. `bill` (default: bill only if the website has NOT
 * already been paid) decides between:
 *   - bill:  checkout through the shared service -> invoice + payment here;
 *   - no bill: just take the goods out of stock (the website holds the invoice).
 * `serials` maps productId -> [serial...] for IMEI-tracked products.
 * Either way the claim, the stock and the records commit together or not at all.
 */
async function collect(id, { bill, paymentMethod = 'CASH', amountPaid = 0, serials = {}, user } = {}) {
  const o = await prisma.order.findUnique({ where: { id }, ...withItems });
  if (!o) throw httpError('Order not found', 404);
  if (o.status === ORDER_STATUS.COLLECTED) throw httpError('Order was already collected', 409);
  if (o.status === ORDER_STATUS.CANCELLED) throw httpError('Order is cancelled', 409);
  if (parseJson(o.unmatched, []).length) throw httpError('Some items on this order are not matched to products. Match or dismiss them first.', 409);
  const doBill = bill === undefined ? !o.paid : bill;

  if (!doBill) return handOverWithoutBill(o, serials);
  return billOrder(o, { paymentMethod, amountPaid, serials, user });
}

async function billOrder(o, { paymentMethod, amountPaid, serials, user }) {
  if (flagsOf(o).some((f) => f.code === 'CURRENCY_MISMATCH')) {
    throw httpError('This order is in another currency and cannot be billed here. Hand it over without a bill.', 409);
  }
  const body = checkoutSchema.parse({
    customerName: o.customerName,
    customerPhone: o.customerPhone || '',
    items: o.items.map((i) => ({ productId: i.productId, quantity: i.quantity, serials: serials[i.productId] })),
    paymentMethod: o.paid ? (paymentMethod === 'CARD' ? 'CARD' : 'UPI') : paymentMethod,
    amountPaid,
  });
  const { invoice } = await performCheckout(body, {
    source: 'ORDER', cashierName: user?.name, user, apiKeyId: null,
    orderId: o.id,
    linePrices: o.items.map((i) => i.price),
    onBilled: async (tx, created) => {
      const billed = await tx.order.update({ where: { id: o.id }, data: { invoiceId: created.id } });
      await enqueueStatus(tx, billed);
    },
  });
  const updated = await prisma.order.findUnique({ where: { id: o.id }, ...withItems });
  emitOrderEvent('order.updated', updated, o.status);
  return { order: updated, invoice };
}

// IMEI / serial capture for goods leaving without a POS bill.
async function recordHandOverSerials(tx, product, quantity, wanted, orderId) {
  const list = (wanted || []).map((s) => {
    const v = validateSerial(s);
    if (!v.ok) throw httpError(v.error, 400);
    return v.serial;
  });
  if (list.length !== quantity || new Set(list).size !== list.length) {
    throw httpError(`"${product.name}" needs ${quantity} different IMEI / serial number(s)`, 400);
  }
  const soldAt = new Date();
  const warrantyEndsAt = product.warrantyMonths > 0 ? addMonths(soldAt, product.warrantyMonths) : null;
  for (const serial of list) {
    const prev = await tx.serialUnit.findUnique({ where: { serial } });
    if (prev?.status === 'SOLD') throw httpError(`IMEI / serial ${serial} was already sold — return it first`, 409);
    if (prev && prev.productId !== product.id) throw httpError(`IMEI / serial ${serial} belongs to a different product`, 409);
    const data = { status: 'SOLD', invoiceItemId: null, soldAt, warrantyEndsAt };
    const unit = prev ? await tx.serialUnit.update({ where: { id: prev.id }, data }) : await tx.serialUnit.create({ data: { productId: product.id, serial, ...data } });
    await tx.serialEvent.create({ data: { serialId: unit.id, type: 'SOLD', note: `Online order ${orderId}` } });
  }
}

// Goods out, no invoice: one transaction claims the order (so concurrent
// hand-overs can't both take stock) and decrements stock; any failure rolls
// the whole thing back, including the claim.
async function handOverWithoutBill(o, serials) {
  const id = o.id;
  const updated = await prisma.$transaction(async (tx) => {
    await claimOrder(tx, id);
    const settings = await getSettings(tx);
    const wanted = quantityByProduct(o.items);
    const reserved = await reservedByProduct(tx, [...wanted.keys()]); // other orders only: this one is claimed
    for (const [productId, quantity] of wanted) {
      const p = await tx.product.findUnique({ where: { id: productId } });
      if (!p) continue; // product deleted since the order — nothing to take out
      if (lacksStock(settings, availableOf(p, reserved), quantity)) {
        throw httpError(`Not enough stock for "${p.name}" to hand over (have ${p.stock}, ${reserved.get(p.id) || 0} held for other orders)`, 409);
      }
      if (settings?.serialTracking && p.trackSerial) await recordHandOverSerials(tx, p, quantity, serials[p.id], id);
      await tx.product.update({ where: { id: p.id }, data: { stock: { decrement: quantity } } });
    }
    const after = await tx.order.findUnique({ where: { id }, ...withItems });
    await enqueueStatus(tx, after);
    return after;
  });
  announceAvailability(productIdsOf(updated));
  emitOrderEvent('order.updated', updated, o.status);
  return { order: updated };
}

/**
 * Staff clear what an order was flagged for.
 *   rematch: add lines whose SKU now exists;  dismiss: drop unmatched lines
 *   refunded: record a refund made outside the POS (needs its reference)
 *   acknowledge: clear an informational flag
 */
async function resolveOrder(id, { action, code, reference, user }) {
  const updated = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUnique({ where: { id }, ...withItems });
    if (!o) throw httpError('Order not found', 404);
    const flags = flagsOf(o);
    const by = user?.name || 'staff';
    const addNote = (text) => [o.note, text].filter(Boolean).join(' | ').slice(0, 1000);
    let data;
    if (action === 'rematch' || action === 'dismiss') {
      const unmatched = parseJson(o.unmatched, []);
      if (!unmatched.length) throw httpError('Nothing is unmatched on this order', 409);
      if (action === 'dismiss') {
        data = { unmatched: null, attention: packFlags(withoutFlag(flags, 'UNMATCHED_SKU')), note: addNote(`${by} dismissed unmatched items: ${unmatched.map((l) => `${l.quantity}x ${l.sku || l.name}`).join(', ')}`) };
      } else {
        if (!OPEN_ORDER_STATUSES.includes(o.status)) throw httpError(`Order is ${o.status}`, 409);
        const left = [];
        for (const line of unmatched) {
          const p = line.sku ? await tx.product.findUnique({ where: { sku: line.sku } }) : null;
          if (p) await tx.orderItem.create({ data: { orderId: id, productId: p.id, name: p.name, quantity: line.quantity, price: line.price ?? p.sellingPrice } });
          else left.push(line);
        }
        if (left.length === unmatched.length) throw httpError('None of the missing SKUs exist yet. Add the SKU to a product first.', 409);
        data = { unmatched: left.length ? JSON.stringify(left) : null, attention: packFlags(left.length ? flags : withoutFlag(flags, 'UNMATCHED_SKU')) };
      }
    } else if (action === 'refunded') {
      if (!o.refundStatus) throw httpError('No refund is pending on this order', 409);
      if (!reference) throw httpError('Enter the refund reference from your payment provider', 400);
      data = { refundStatus: 'REFUNDED', attention: packFlags(withoutFlag(flags, 'REFUND_REQUIRED')), note: addNote(`Refund recorded by ${by}: ${reference}`) };
    } else {
      if (!code || code === 'UNMATCHED_SKU' || code === 'REFUND_REQUIRED') throw httpError('That flag cannot be simply dismissed', 400);
      data = { attention: packFlags(withoutFlag(flags, code)) };
    }
    return tx.order.update({ where: { id }, data, ...withItems });
  });
  if (action === 'rematch') announceAvailability(productIdsOf(updated));
  emitOrderEvent('order.updated', updated, updated.status);
  return updated;
}

module.exports = {
  createOrder, markPaid, expireUnpaidOrders, startOrderExpiry, setStatus, collect, resolveOrder, publicOrder, reservedByProduct,
  OPEN_ORDER_STATUSES, pickupCode, flagsOf, withFlag, withoutFlag, packFlags, cancellationData, emitOrderEvent, announceAvailability,
};
