// Online orders from e-commerce stores (API / WooCommerce / Shopify) —
// click-and-collect or delivery.
//
// Stock model: an order does NOT move Product.stock. Open orders (NEW,
// PACKING, READY) are *reservations*: availability = stock − reserved. Stock
// is only decremented when the order is handed over (COLLECTED) — so
// cancelling an order needs no stock unwinding.
//
// Billing follows who took the money. An order the website already charged
// (`paid`) is handed over WITHOUT a POS bill — the website issued the invoice,
// billing again would double-count the sale. An order to be paid at pickup
// (`paid: false`) is billed here, at hand-over, through the normal checkout
// (payment method, GST invoice, receipt). The cashier can override either way.
const crypto = require('crypto');
const prisma = require('./prisma');
const { priceOrder } = require('./orderPricing');
const { r3 } = require('./qty');
const { performCheckout, checkoutSchema } = require('./checkout');
const { notifyEvent, notifyStockChange } = require('./webhooks');

const { getSettings } = require('./settings');
const { lacksStock, quantityByProduct } = require('./stock');
const { httpError } = require('./http');
const { parseJson } = require('./tax');


const { ORDER_STATUS, OPEN_ORDER_STATUSES, ORDER_TRANSITIONS } = require('./statuses');
// 6 chars, no look-alikes (0/O, 1/I) — read out loud or scanned as Code128.
function pickupCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
}

async function reservedByProduct(tx, productIds) {
  const rows = await tx.orderItem.groupBy({
    by: ['productId'],
    where: { productId: { in: productIds }, order: { status: { in: OPEN_ORDER_STATUSES } } },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.productId, r._sum.quantity || 0]));
}

/** items: [{ productId, quantity }] — prices always come from the catalog. */
async function createOrder(input) {
  const { channel, externalId = null, fulfilment = 'PICKUP', customer = {}, items, note = null, paid = false, paymentRef = null, apiKeyId = null, integrationId = null, shippingAddress = null, holdMinutes = null } = input;
  if (!items?.length) throw httpError('Order has no items');
  // externalId is only unique within its sender (API key / connected store), so
  // one key can neither read nor squat another key's order ids.
  const dedupScope = apiKeyId ? `key:${apiKeyId}` : integrationId ? `store:${integrationId}` : '';

  return prisma.$transaction(async (tx) => {
    if (externalId) {
      const prior = await tx.order.findUnique({ where: { channel_dedupScope_externalId: { channel, dedupScope, externalId } }, include: { items: true } });
      if (prior) return { order: prior, deduplicated: true };
    }
    const settings = await getSettings(tx);
    const products = await tx.product.findMany({ where: { id: { in: items.map((i) => i.productId) } } });
    const map = new Map(products.map((p) => [p.id, p]));
    const reserved = await reservedByProduct(tx, [...map.keys()]);

    const wanted = quantityByProduct(items);
    const priced = [];
    for (const it of items) {
      const p = map.get(it.productId);
      if (!p) throw httpError(`Product ${it.productId} not found`, 404);
      const available = r3(p.stock - (reserved.get(p.id) || 0));
      if (lacksStock(settings, available, wanted.get(p.id))) {
        throw httpError(`Not enough stock for "${p.name}" (available ${available})`, 409);
      }
      priced.push({ product: p, quantity: it.quantity });
    }
    // Delivery charge and minimum order are the shop's rules for its own API
    // storefronts; WooCommerce/Shopify apply theirs before the order arrives.
    const sums = priceOrder(priced, { settings, fulfilment, storeRules: channel === 'API' });
    if (sums.belowMinimum) throw httpError(`The minimum order is ${sums.minOrderValue}`, 400);
    const order = await tx.order.create({
      data: {
        channel, externalId, dedupScope, fulfilment, pickupCode: pickupCode(), note, paid, paymentRef, apiKeyId, integrationId,
        total: sums.total, taxAmount: sums.taxAmount, deliveryFee: sums.deliveryFee,
        shippingAddress: shippingAddress ? JSON.stringify(shippingAddress) : null,
        holdExpiresAt: holdMinutes && !paid ? new Date(Date.now() + holdMinutes * 60_000) : null,
        customerName: customer.name || 'Online Customer', customerPhone: customer.phone || null, customerEmail: customer.email || null,
        items: { create: sums.items.map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity, price: i.price })) },
      },
      include: { items: true },
    });
    return { order, deduplicated: false };
  }).then((out) => {
    if (!out.deduplicated) emitOrderEvent('order.created', out.order, null);
    return out;
  });
}

// The website's payment gateway confirmed the money for an order placed unpaid.
async function markPaid(id, paymentRef) {
  const claimed = await prisma.order.updateMany({ where: { id, paid: false, status: { in: OPEN_ORDER_STATUSES } }, data: { paid: true, paymentRef, holdExpiresAt: null } });
  const o = await prisma.order.findUnique({ where: { id }, include: { items: true } });
  if (!o) throw httpError('Order not found', 404);
  if (claimed.count === 1) emitOrderEvent('order.updated', o, o.status);
  // A repeated confirmation of the same payment is fine.
  else if (!(o.paid && o.paymentRef === paymentRef)) {
    throw httpError(o.paid ? 'Order is already paid with a different reference' : `Order is ${o.status} and can no longer be marked paid; refund the customer if they were charged`, 409);
  }
  return o;
}

// Releases stock held by orders whose payment never arrived. Only untouched
// orders: once the shop starts packing, a person decides.
async function expireUnpaidOrders(now = new Date()) {
  const where = { status: ORDER_STATUS.NEW, paid: false, holdExpiresAt: { lt: now } };
  for (const { id } of await prisma.order.findMany({ where, select: { id: true } })) {
    const claimed = await prisma.order.updateMany({ where: { id, ...where }, data: { status: ORDER_STATUS.CANCELLED } });
    if (claimed.count !== 1) continue;
    emitOrderEvent('order.updated', await prisma.order.findUnique({ where: { id }, include: { items: true } }), ORDER_STATUS.NEW);
  }
}

function startOrderExpiry() {
  const run = () => expireUnpaidOrders().catch((e) => console.error('order expiry failed:', e.message));
  setInterval(run, 30_000).unref();
  run();
}

// One place every status change goes through: tell the API-key owner (signed
// webhook) and push the new status to the originating WooCommerce/Shopify
// store. Both are fire-and-forget — the till never waits on a storefront.
function emitOrderEvent(event, order, previousStatus) {
  const data = { ...publicOrder(order), previousStatus };
  notifyEvent(event, data, { apiKeyId: order.apiKeyId });
  if (order.integrationId && event === 'order.updated') {
    require('./stores').pushOrderStatus(order).catch((e) => console.error(`order status push to store failed (order ${order.id}): ${e.message}`));
  }
}

function publicOrder(o) {
  return {
    id: o.id, channel: o.channel, externalId: o.externalId, status: o.status, fulfilment: o.fulfilment,
    pickupCode: o.pickupCode, customerName: o.customerName, customerPhone: o.customerPhone, customerEmail: o.customerEmail,
    total: o.total, taxAmount: o.taxAmount, deliveryFee: o.deliveryFee, paid: o.paid, paymentRef: o.paymentRef, note: o.note,
    shippingAddress: parseJson(o.shippingAddress, null), holdExpiresAt: o.holdExpiresAt,
    invoiceId: o.invoiceId, createdAt: o.createdAt, updatedAt: o.updatedAt,
    items: (o.items || []).map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity, price: i.price })),
  };
}

async function setStatus(id, status) {
  const o = await prisma.order.findUnique({ where: { id }, include: { items: true } });
  if (!o) throw httpError('Order not found', 404);
  if (!(ORDER_TRANSITIONS[o.status] || []).includes(status)) throw httpError(`Cannot move an order from ${o.status} to ${status}`, 409);
  const updated = await prisma.order.update({ where: { id }, data: { status }, include: { items: true } });
  emitOrderEvent('order.updated', updated, o.status);
  return updated;
}

/**
 * Hand the order over. `bill` (default: bill only if the website has NOT
 * already been paid) decides between:
 *   - bill:  checkout through the shared service -> invoice + payment here;
 *   - no bill: just take the goods out of stock (the website holds the invoice).
 * `serials` maps productId -> [serial...] for IMEI-tracked products (billing only).
 */
async function collect(id, { bill, paymentMethod = 'CASH', amountPaid = 0, serials = {}, user } = {}) {
  const o = await prisma.order.findUnique({ where: { id }, include: { items: true } });
  if (!o) throw httpError('Order not found', 404);
  if (o.status === ORDER_STATUS.COLLECTED) throw httpError('Order was already collected', 409);
  if (o.status === ORDER_STATUS.CANCELLED) throw httpError('Order is cancelled', 409);
  const doBill = bill === undefined ? !o.paid : bill;

  if (!doBill) return handOverWithoutBill(o);

  // Claim the order atomically BEFORE billing: two concurrent hand-overs (a
  // double click, two tills) would otherwise both pass the status check and
  // bill — and decrement stock — twice. Only the caller whose conditional
  // update flips the row proceeds; a failed bill releases the claim.
  const claimed = await prisma.order.updateMany({ where: { id, status: { in: OPEN_ORDER_STATUSES } }, data: { status: ORDER_STATUS.COLLECTED } });
  if (claimed.count !== 1) throw httpError('Order was already collected or cancelled', 409);
  try {
    return await billClaimedOrder(o, { paymentMethod, amountPaid, serials, user });
  } catch (e) {
    await prisma.order.updateMany({ where: { id, status: ORDER_STATUS.COLLECTED, invoiceId: null }, data: { status: o.status } });
    throw e;
  }
}

async function billClaimedOrder(o, { paymentMethod, amountPaid, serials, user }) {
  const id = o.id;
  const body = checkoutSchema.parse({
    customerName: o.customerName,
    customerPhone: o.customerPhone || '',
    items: o.items.map((i) => ({ productId: i.productId, quantity: i.quantity, serials: serials[i.productId] })),
    paymentMethod: o.paid ? (paymentMethod === 'CARD' ? 'CARD' : 'UPI') : paymentMethod,
    amountPaid,
    externalRef: `order-${o.id}`,
  });
  // Idempotent per order: a double-click can't bill twice.
  const { invoice } = await performCheckout(body, { source: 'ORDER', cashierName: user?.name, user, apiKeyId: null });
  const updated = await prisma.order.update({ where: { id }, data: { status: ORDER_STATUS.COLLECTED, invoiceId: invoice.id }, include: { items: true } });
  emitOrderEvent('order.updated', updated, o.status);
  return { order: updated, invoice };
}

// Goods out, no invoice: one transaction claims the order (so concurrent
// hand-overs can't both take stock) and decrements stock; any failure rolls
// the whole thing back, including the claim.
async function handOverWithoutBill(o) {
  const id = o.id;
  const changed = [];
  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.order.updateMany({ where: { id, status: { in: OPEN_ORDER_STATUSES } }, data: { status: ORDER_STATUS.COLLECTED } });
    if (claimed.count !== 1) throw httpError('Order was already collected or cancelled', 409);
    const settings = await getSettings(tx);
    for (const it of o.items) {
      const p = await tx.product.findUnique({ where: { id: it.productId } });
      if (!p) continue; // product deleted since the order — nothing to take out
      if (lacksStock(settings, p.stock, it.quantity)) {
        throw httpError(`Not enough stock for "${p.name}" to hand over (have ${p.stock})`, 409);
      }
      const after = await tx.product.update({ where: { id: p.id }, data: { stock: { decrement: it.quantity } } });
      if (after.sku) changed.push({ sku: after.sku, stock: after.stock });
    }
    return tx.order.findUnique({ where: { id }, include: { items: true } });
  });
  if (changed.length) notifyStockChange(changed);
  emitOrderEvent('order.updated', updated, o.status);
  return { order: updated };
}

module.exports = { createOrder, markPaid, expireUnpaidOrders, startOrderExpiry, setStatus, collect, publicOrder, reservedByProduct, OPEN_ORDER_STATUSES };
