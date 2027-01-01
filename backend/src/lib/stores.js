// WooCommerce / Shopify / generic-store integration:
//   inbound  — signed order webhooks create AND update online orders
//   outbound — sellable stock and order status are pushed back (lib/outbox.js)
//
// The contract is documented in docs/STORE_INTEGRATIONS.md. It is tested with
// fixtures and mock servers built from the platforms' public docs; it has NOT
// been run against a live store from this repo — pilot with a staging store.
const crypto = require('crypto');
const prisma = require('./prisma');
const { encrypt, decrypt, decryptJson } = require('./secretBox');
const { effectivePrice } = require('./pricing');
const { roundMoney } = require('./money');
const { qtySchema } = require('./qty');
const { parseJson } = require('./tax');
const { getSettings } = require('./settings');
const { lacksStock, reservedByProduct, availableOf, quantityByProduct } = require('./stock');
const { httpError } = require('./http');
const { ORDER_STATUS, OPEN_ORDER_STATUSES } = require('./statuses');
const orders = require('./orders');

const { flagsOf, withFlag, withoutFlag, packFlags } = orders;

const SCHEMES = {
  shopify: { header: 'x-shopify-hmac-sha256', topic: 'x-shopify-topic', encoding: 'base64', channel: 'SHOPIFY' },
  woocommerce: { header: 'x-wc-webhook-signature', topic: 'x-wc-webhook-topic', encoding: 'base64', channel: 'WOOCOMMERCE' },
  generic: { header: 'x-webhook-signature', topic: 'x-webhook-topic', encoding: 'hex', channel: 'GENERIC' },
};

const newWebhookSecret = () => `whsec_${crypto.randomBytes(32).toString('base64url')}`;

// rawBody MUST be the exact received bytes — re-serialising parsed JSON does
// not reproduce them (key order, whitespace, escapes).
function verifySignature(platform, rawBody, headerValue, secret) {
  const scheme = SCHEMES[platform];
  if (!scheme || !headerValue || !rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  let actual;
  try {
    actual = Buffer.from(String(headerValue).trim(), scheme.encoding);
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------- normalising

const str = (v, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const optNum = (v) => (v === undefined || v === null || v === '' ? null : num(v));
const list = (v) => (Array.isArray(v) ? v.slice(0, 500) : []);
const sum = (rows, f) => roundMoney(rows.reduce((s, r) => s + f(r), 0));
const when = (v, assumeUtc = false) => {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(assumeUtc && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? `${v}Z` : v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const fullName = (o) => [o?.first_name, o?.last_name].filter(Boolean).join(' ');

function address(a, keys) {
  if (!a || !str(a[keys.line1])) return null;
  return Object.fromEntries(
    Object.entries(keys).map(([k, from]) => [k, str(a[from], 200)]).filter(([, v]) => v)
  );
}

// A line with no usable quantity is refused rather than guessed at.
function line(sku, name, quantity, net, gross) {
  const q = qtySchema.safeParse(Number(quantity));
  if (!q.success) throw httpError(`Line "${name || sku}" has an invalid quantity`, 400);
  return { sku: str(sku, 64), name: str(name, 200) || str(sku, 64) || 'Item', quantity: q.data, net, gross };
}

function fromShopify(p) {
  const ship = p.shipping_address || null;
  const c = p.customer || {};
  const included = Boolean(p.taxes_included);
  const lines = list(p.line_items)
    .filter((l) => Number(l.current_quantity ?? l.quantity) !== 0)
    .map((l) => {
      const ordered = num(l.quantity);
      const quantity = l.current_quantity ?? l.quantity;
      const share = ordered > 0 ? num(quantity) / ordered : 1;
      const paidFor = (num(l.price) * ordered - sum(list(l.discount_allocations), (d) => num(d.amount))) * share;
      const tax = sum(list(l.tax_lines), (t) => num(t.price)) * share;
      const priced = l.price !== undefined;
      return line(l.sku, l.title || l.name, quantity, priced ? roundMoney(included ? paidFor - tax : paidFor) : null, priced ? roundMoney(included ? paidFor : paidFor + tax) : null);
    });
  const money = p.financial_status;
  const total = optNum(p.current_total_price ?? p.total_price);
  const pickup = list(p.shipping_lines).some((s) => /pick.?up/i.test(`${s.code} ${s.title}`));
  const refunds = {};
  for (const r of list(p.refunds)) {
    refunds[r.id] = sum(list(r.transactions).filter((t) => t.kind === 'refund' && t.status === 'success'), (t) => num(t.amount));
  }
  return {
    externalId: String(p.id ?? p.order_number ?? ''),
    updatedAt: when(p.updated_at),
    customer: { name: fullName(c) || str(ship?.name) || str(p.email) || 'Shopify customer', phone: str(ship?.phone, 30) || str(c.phone, 30), email: str(p.email, 200) },
    address: address(ship, { line1: 'address1', line2: 'address2', city: 'city', state: 'province', postalCode: 'zip', country: 'country' }),
    fulfilment: !pickup && ship && list(p.shipping_lines).length ? 'DELIVERY' : 'PICKUP',
    note: str(p.note),
    lines,
    paid: ['paid', 'partially_refunded', 'refunded'].includes(money),
    paymentPending: ['authorized', 'partially_paid'].includes(money) ? `Shopify shows the payment as "${money}". Check it in Shopify before taking money again.` : null,
    paymentRef: null,
    cancelled: Boolean(p.cancelled_at) || money === 'voided',
    fulfilled: p.fulfillment_status === 'fulfilled',
    refunds,
    fullyRefunded: money === 'refunded',
    currency: str(p.currency, 3),
    totals: {
      subtotal: optNum(p.current_subtotal_price ?? p.subtotal_price),
      discount: optNum(p.current_total_discounts ?? p.total_discounts),
      tax: optNum(p.current_total_tax ?? p.total_tax),
      shipping: optNum(p.total_shipping_price_set?.shop_money?.amount) ?? sum(list(p.shipping_lines), (s) => num(s.price)),
      total,
    },
  };
}

function fromWoo(p) {
  const b = p.billing || {};
  const s = p.shipping || {};
  const lines = list(p.line_items).map((l) => {
    const priced = l.total !== undefined;
    return line(l.sku, l.name, l.quantity, priced ? num(l.total) : null, priced ? roundMoney(num(l.total) + num(l.total_tax)) : null);
  });
  const shipping = list(p.shipping_lines);
  const pickup = shipping.some((x) => /pickup/i.test(`${x.method_id} ${x.method_title}`));
  const dest = str(s.address_1) ? s : b;
  // Cash on delivery sits in "processing" with no money taken.
  const paid = p.payment_method !== 'cod' && (Boolean(p.date_paid_gmt || p.date_paid) || ['processing', 'completed'].includes(p.status));
  const refunds = {};
  for (const r of list(p.refunds)) refunds[r.id] = Math.abs(num(r.total));
  return {
    externalId: String(p.id ?? ''),
    updatedAt: when(p.date_modified_gmt, true),
    customer: { name: fullName(b) || fullName(s) || str(b.email) || 'WooCommerce customer', phone: str(s.phone, 30) || str(b.phone, 30), email: str(b.email, 200) },
    address: address(dest, { line1: 'address_1', line2: 'address_2', city: 'city', state: 'state', postalCode: 'postcode', country: 'country' }),
    fulfilment: shipping.length && !pickup ? 'DELIVERY' : 'PICKUP',
    note: str(p.customer_note),
    lines,
    paid,
    paymentPending: null,
    paymentRef: str(p.transaction_id, 120) || null,
    cancelled: ['cancelled', 'trash'].includes(p.status),
    fulfilled: p.status === 'completed',
    refunds,
    fullyRefunded: p.status === 'refunded',
    currency: str(p.currency, 3),
    totals: {
      subtotal: null,
      discount: optNum(p.discount_total),
      tax: optNum(p.total_tax),
      shipping: optNum(p.shipping_total),
      total: optNum(p.total),
    },
  };
}

// { id, updatedAt?, status?: "cancelled"|"fulfilled", customer, shippingAddress?,
//   fulfilment, items:[{sku,name?,quantity,price?}], paid, paymentRef?, currency?,
//   discount?, tax?, shipping?, total?, refunds?:[{id,amount}], note }
function fromGeneric(p) {
  const refunds = {};
  for (const r of list(p.refunds)) refunds[r.id] = Math.abs(num(r.amount));
  const c = p.customer || {};
  return {
    externalId: String(p.id ?? p.externalId ?? ''),
    updatedAt: when(p.updatedAt),
    customer: { name: str(c.name, 160), phone: str(c.phone, 30), email: str(c.email, 200) },
    address: address(p.shippingAddress, { line1: 'line1', line2: 'line2', city: 'city', state: 'state', postalCode: 'postalCode', country: 'country' }),
    fulfilment: p.fulfilment === 'DELIVERY' ? 'DELIVERY' : 'PICKUP',
    note: str(p.note),
    lines: list(p.items).map((l) => {
      const amount = l.price === undefined ? null : roundMoney(num(l.price) * num(l.quantity));
      return line(l.sku, l.name, l.quantity, amount, amount);
    }),
    paid: p.paid === true,
    paymentPending: null,
    paymentRef: str(p.paymentRef, 120) || null,
    cancelled: p.status === 'cancelled',
    fulfilled: p.status === 'fulfilled',
    refunds,
    fullyRefunded: p.status === 'refunded',
    currency: str(p.currency, 3),
    totals: { subtotal: optNum(p.subtotal), discount: optNum(p.discount), tax: optNum(p.tax), shipping: optNum(p.shipping), total: optNum(p.total) },
  };
}

const NORMALIZERS = { shopify: fromShopify, woocommerce: fromWoo, generic: fromGeneric };
const normalize = (platform, payload) => NORMALIZERS[platform](payload);

// ---------------------------------------------------------------- applying

const signature = (lines) => lines.map((l) => `${l.sku || l.name}:${l.quantity}`).sort().join(';');

// Splits source lines into ones we stock and ones we don't, priced as charged.
async function matchLines(tx, settings, lines) {
  const skus = [...new Set(lines.map((l) => l.sku).filter(Boolean))];
  const products = await tx.product.findMany({ where: { sku: { in: skus } } });
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const matched = [];
  const unmatched = [];
  for (const l of lines) {
    const p = l.sku && bySku.get(l.sku);
    const charged = settings?.taxMode === 'exclusive' ? l.net : l.gross;
    const price = charged == null ? (p ? effectivePrice(p) : null) : charged / l.quantity;
    if (p) matched.push({ product: p, productId: p.id, name: p.name, quantity: l.quantity, price });
    else unmatched.push({ sku: l.sku || null, name: l.name, quantity: l.quantity, price });
  }
  return { matched, unmatched };
}

const unmatchedMessage = (u) => `Not in the POS: ${u.map((l) => `${l.quantity}x ${l.sku ? `SKU ${l.sku}` : `${l.name} (no SKU)`}`).join(', ')}. Add the SKU to a product and press Match, or dismiss.`;

// A store order is already placed and maybe paid: it is taken even when stock
// is short, and flagged, rather than refused and lost.
async function shortFlags(tx, settings, flags, matched) {
  const wanted = quantityByProduct(matched);
  const reserved = await reservedByProduct(tx, [...wanted.keys()]);
  const short = matched.filter((m) => lacksStock(settings, availableOf(m.product, reserved), wanted.get(m.productId)));
  return short.length ? withFlag(flags, 'STOCK_SHORT', `Not enough stock for ${[...new Set(short.map((m) => m.name))].join(', ')}.`) : flags;
}

const itemData = (m) => ({ productId: m.productId, name: m.name, quantity: m.quantity, price: m.price });

function refundState(refunds, fullyRefunded, total) {
  const amount = roundMoney(Object.values(refunds).reduce((s, v) => s + v, 0));
  if (!amount && !fullyRefunded) return null;
  return { amount, status: fullyRefunded || (total > 0 && amount + 0.005 >= total) ? 'REFUNDED' : 'PARTIAL' };
}

async function createFromStore(tx, settings, integration, n, where) {
  const { matched, unmatched } = await matchLines(tx, settings, n.lines);
  let flags = [];
  if (unmatched.length) flags = withFlag(flags, 'UNMATCHED_SKU', unmatchedMessage(unmatched));
  if (!n.cancelled) flags = await shortFlags(tx, settings, flags, matched);
  if (n.currency && settings?.currencyCode && n.currency !== settings.currencyCode) {
    flags = withFlag(flags, 'CURRENCY_MISMATCH', `The store charged in ${n.currency}; this shop uses ${settings.currencyCode}. Do not bill it here.`);
  }
  if (n.paymentPending) flags = withFlag(flags, 'PAYMENT_PENDING', n.paymentPending);
  if (n.fulfilled) flags = withFlag(flags, 'STORE_FULFILLED', 'The store marks this as fulfilled. Hand it over here so stock goes down.');

  const catalogueTotal = roundMoney(matched.reduce((s, m) => s + m.price * m.quantity, 0));
  const total = n.totals.total ?? catalogueTotal;
  const refund = refundState(n.refunds, n.fullyRefunded, total);
  const cancelled = n.cancelled || n.fullyRefunded;
  let refundStatus = refund?.status ?? null;
  if (cancelled && n.paid && refundStatus !== 'REFUNDED') {
    refundStatus = 'REQUIRED';
    flags = withFlag(flags, 'REFUND_REQUIRED', 'The store cancelled a paid order and shows no full refund. Check the refund.');
  }
  return tx.order.create({
    data: {
      ...where,
      integrationId: integration.id,
      status: cancelled ? ORDER_STATUS.CANCELLED : ORDER_STATUS.NEW,
      fulfilment: n.fulfilment,
      pickupCode: orders.pickupCode(),
      customerName: n.customer.name || 'Online Customer',
      customerPhone: n.customer.phone || null,
      customerEmail: n.customer.email || null,
      shippingAddress: n.address ? JSON.stringify(n.address) : null,
      note: n.note || null,
      paid: n.paid,
      paymentRef: n.paymentRef,
      total,
      taxAmount: n.totals.tax ?? 0,
      deliveryFee: n.totals.shipping ?? 0,
      sourceTotals: JSON.stringify({ ...n.totals, currency: n.currency || null, refunds: n.refunds, lines: signature(n.lines) }),
      sourceUpdatedAt: n.updatedAt,
      unmatched: unmatched.length ? JSON.stringify(unmatched) : null,
      attention: packFlags(flags),
      refundStatus,
      items: { create: matched.map(itemData) },
    },
    include: { items: true },
  });
}

// A later delivery about an order we already have. Payment, cancellation and
// refunds only ever move forward, so a repeat or a late arrival is harmless.
async function updateFromStore(tx, settings, order, n) {
  const open = OPEN_ORDER_STATUSES.includes(order.status);
  const source = parseJson(order.sourceTotals, {});
  let flags = flagsOf(order);
  const data = {};

  if (n.paid && !order.paid) {
    data.paid = true;
    data.paymentRef = n.paymentRef || order.paymentRef;
    data.holdExpiresAt = null;
    flags = withoutFlag(flags, 'PAYMENT_PENDING');
    if (order.invoiceId) flags = withFlag(flags, 'PAID_TWICE', 'Billed in the POS and also paid online. Refund one of the two payments.');
  }
  const paid = order.paid || n.paid;

  const refunds = { ...(source.refunds || {}), ...n.refunds };
  const total = n.totals.total ?? order.total;
  const refund = refundState(refunds, n.fullyRefunded, source.total ?? total);

  const cancelled = n.cancelled || n.fullyRefunded;
  if (cancelled && open) data.status = ORDER_STATUS.CANCELLED;
  else if (cancelled && order.status === ORDER_STATUS.COLLECTED) flags = withFlag(flags, 'CANCELLED_AFTER_HANDOVER', 'The store cancelled or refunded an order that was already handed over. Check whether the goods come back.');
  else if (refund && order.status !== ORDER_STATUS.CANCELLED) flags = withFlag(flags, 'STORE_REFUND', `The store refunded ${refund.amount}. Check what still has to be handed over.`);

  const isCancelled = data.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.CANCELLED;
  if (refund) data.refundStatus = refund.status;
  if (isCancelled && paid && refund?.status !== 'REFUNDED' && order.refundStatus !== 'REFUNDED') {
    data.refundStatus = 'REQUIRED';
    flags = withFlag(flags, 'REFUND_REQUIRED', 'A paid order was cancelled and no full refund is confirmed. Refund the customer.');
  } else if (refund?.status === 'REFUNDED') {
    flags = withoutFlag(flags, 'REFUND_REQUIRED');
  }

  if (n.fulfilled && open && !cancelled) flags = withFlag(flags, 'STORE_FULFILLED', 'The store marks this as fulfilled. Hand it over here so stock goes down.');

  // Contact, address and lines may change until the shop starts packing;
  // after that a person decides.
  if (open && !cancelled) {
    const details = {
      fulfilment: n.fulfilment,
      customerName: n.customer.name || order.customerName,
      customerPhone: n.customer.phone || order.customerPhone,
      customerEmail: n.customer.email || order.customerEmail,
      shippingAddress: n.address ? JSON.stringify(n.address) : order.shippingAddress,
    };
    const moved = details.shippingAddress !== order.shippingAddress || details.fulfilment !== order.fulfilment;
    Object.assign(data, details);
    if (moved && order.status !== ORDER_STATUS.NEW) flags = withFlag(flags, 'STORE_CHANGED', 'The delivery details changed in the store after packing started.');

    if (n.lines.length && source.lines !== undefined && source.lines !== signature(n.lines)) {
      if (order.status === ORDER_STATUS.NEW) {
        const { matched, unmatched } = await matchLines(tx, settings, n.lines);
        await tx.orderItem.deleteMany({ where: { orderId: order.id } });
        flags = await shortFlags(tx, settings, withoutFlag(withoutFlag(flags, 'UNMATCHED_SKU'), 'STOCK_SHORT'), matched);
        data.items = { create: matched.map(itemData) };
        data.unmatched = unmatched.length ? JSON.stringify(unmatched) : null;
        if (unmatched.length) flags = withFlag(flags, 'UNMATCHED_SKU', unmatchedMessage(unmatched));
      } else {
        flags = withFlag(flags, 'STORE_CHANGED', 'The items changed in the store after packing started. Compare before handing over.');
      }
    }
    data.total = total;
    data.taxAmount = n.totals.tax ?? order.taxAmount;
    data.deliveryFee = n.totals.shipping ?? order.deliveryFee;
  }

  data.sourceTotals = JSON.stringify({
    ...source,
    ...(open && !cancelled ? { ...n.totals, lines: data.items || !n.lines.length ? signature(n.lines) : source.lines } : {}),
    refunds,
  });
  if (n.updatedAt) data.sourceUpdatedAt = n.updatedAt;
  data.attention = packFlags(flags);
  return tx.order.update({ where: { id: order.id }, data, include: { items: true } });
}

// Shopify sends a refund on its own topic, carrying only the order id.
async function applyShopifyRefund(tx, integration, payload) {
  const where = { channel: 'SHOPIFY', dedupScope: `store:${integration.id}`, externalId: String(payload.order_id) };
  const order = await tx.order.findUnique({ where: { channel_dedupScope_externalId: where } });
  if (!order) return { outcome: 'IGNORED', detail: 'Refund for an order this POS does not have' };
  const amount = sum(list(payload.transactions).filter((t) => t.kind === 'refund' && t.status === 'success'), (t) => num(t.amount));
  if (!amount) return { outcome: 'IGNORED', detail: 'Refund has no successful transaction yet', order };
  const source = parseJson(order.sourceTotals, {});
  const refunds = { ...(source.refunds || {}), [payload.id]: amount };
  const refund = refundState(refunds, false, source.total ?? order.total);
  let flags = flagsOf(order);
  if (refund.status === 'REFUNDED') flags = withoutFlag(flags, 'REFUND_REQUIRED');
  if (OPEN_ORDER_STATUSES.includes(order.status)) flags = withFlag(flags, 'STORE_REFUND', `The store refunded ${refund.amount}. Check what still has to be handed over.`);
  const updated = await tx.order.update({
    where: { id: order.id },
    data: { refundStatus: refund.status, sourceTotals: JSON.stringify({ ...source, refunds }), attention: packFlags(flags) },
    include: { items: true },
  });
  return { outcome: 'APPLIED', order: updated };
}

const orderTopic = { shopify: /^orders\//, woocommerce: /^order\./ };

async function applyPayload(integration, payload, topic) {
  const channel = SCHEMES[integration.platform].channel;
  if (integration.platform === 'shopify' && topic === 'refunds/create') {
    return prisma.$transaction((tx) => applyShopifyRefund(tx, integration, payload));
  }
  if (topic && orderTopic[integration.platform] && !orderTopic[integration.platform].test(topic)) {
    return { outcome: 'IGNORED', detail: `Topic ${topic} is not used` };
  }
  // A deletion carries only the id.
  const deleted = topic === 'order.deleted' || topic === 'orders/delete';
  const n = deleted ? { externalId: String(payload.id ?? ''), lines: [] } : normalize(integration.platform, payload);
  if (!n.externalId || (!deleted && n.lines.length === 0 && !n.cancelled && !n.fullyRefunded)) throw httpError('Unrecognised order payload', 400);
  const where = { channel, dedupScope: `store:${integration.id}`, externalId: n.externalId };

  return prisma.$transaction(async (tx) => {
    const settings = await getSettings(tx);
    const prior = await tx.order.findUnique({ where: { channel_dedupScope_externalId: where }, include: { items: true } });
    if (deleted) {
      if (!prior || !OPEN_ORDER_STATUSES.includes(prior.status)) return { outcome: 'IGNORED', detail: 'Deleted in the store; nothing open here', order: prior };
      const order = await tx.order.update({ where: { id: prior.id }, data: { status: ORDER_STATUS.CANCELLED, ...orders.cancellationData(prior) }, include: { items: true } });
      return { outcome: 'APPLIED', order, deduplicated: true };
    }
    if (prior && n.updatedAt && prior.sourceUpdatedAt && n.updatedAt < prior.sourceUpdatedAt) {
      return { outcome: 'IGNORED', detail: 'Older than what is already applied', order: prior, deduplicated: true };
    }
    const order = prior ? await updateFromStore(tx, settings, prior, n) : await createFromStore(tx, settings, integration, n, where);
    const flags = flagsOf(order);
    return { outcome: flags.length ? 'REVIEW' : 'APPLIED', detail: flags.map((f) => f.message).join(' ') || null, order, deduplicated: Boolean(prior) };
  });
}

async function logEvent(integration, topic, payload, { outcome, detail = null, externalId = null }) {
  await prisma.integrationEvent
    .create({
      data: {
        integrationId: integration.id, topic: topic || 'order', outcome, externalId,
        detail: detail ? String(detail).slice(0, 500) : null,
        // Kept only where an admin may want to run it again.
        payload: outcome === 'FAILED' ? JSON.stringify(payload).slice(0, 200_000) : null,
      },
    })
    .catch((e) => console.error('could not record integration event:', e.message));
}

/** Apply a verified webhook payload and record what happened. */
async function ingest(integration, payload, topic = '') {
  const externalId = String(payload?.order_id ?? payload?.id ?? '') || null;
  try {
    let out;
    try {
      out = await applyPayload(integration, payload, topic);
    } catch (e) {
      if (e.code !== 'P2002') throw e;
      out = await applyPayload(integration, payload, topic); // lost a create race
    }
    await logEvent(integration, topic, payload, { ...out, externalId });
    if (out.order) orders.announceAvailability(out.order.items?.map((i) => i.productId) || []);
    return out;
  } catch (err) {
    await logEvent(integration, topic, payload, { outcome: 'FAILED', detail: err.status ? err.message : `Could not process: ${err.message}`, externalId });
    throw err;
  }
}

// ---------------------------------------------------------------- outbound

const SHOPIFY_API = '2026-10';

const syncError = (message, extra = {}) => Object.assign(new Error(message), extra);

// Network faults, 5xx and 429 are retried; other 4xx need a person.
async function request(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw syncError(`${new URL(url).host} responded ${res.status}${json?.message ? `: ${json.message}` : ''}`, {
      permanent: res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status),
      retryAfter: res.status === 429 ? Number(res.headers.get('retry-after')) || 30 : undefined,
    });
  }
  if (json === null) throw syncError(`${new URL(url).host} did not answer with JSON`);
  return json;
}

// The *_API_BASE overrides exist so tests can point at a mock server.
function woo(cfg) {
  const base = `${(process.env.WOO_API_BASE || cfg.baseUrl).replace(/\/$/, '')}/wp-json/wc/v3`;
  const headers = { Authorization: 'Basic ' + Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString('base64'), 'Content-Type': 'application/json' };
  return (path, method = 'GET', body) => request(base + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
}

async function shopify(cfg, query, variables) {
  const url = `${process.env.SHOPIFY_API_BASE || `https://${cfg.shopDomain}`}/admin/api/${SHOPIFY_API}/graphql.json`;
  const json = await request(url, { method: 'POST', headers: { 'X-Shopify-Access-Token': cfg.accessToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  // GraphQL reports failures inside a 200 response.
  if (json.errors?.length) {
    const throttled = json.errors.some((e) => e.extensions?.code === 'THROTTLED');
    throw syncError(`Shopify: ${json.errors.map((e) => e.message).join('; ')}`, { permanent: !throttled, retryAfter: throttled ? 10 : undefined });
  }
  for (const result of Object.values(json.data || {})) {
    const errors = result?.userErrors || result?.orderCancelUserErrors;
    if (errors?.length) throw syncError(`Shopify: ${errors.map((e) => e.message).join('; ')}`, { permanent: true });
  }
  return json.data;
}

const gid = (kind, id) => (String(id).startsWith('gid://') ? String(id) : `gid://shopify/${kind}/${id}`);

async function pushWooStock(cfg, sku, quantity) {
  const call = woo(cfg);
  const found = await call(`/products?sku=${encodeURIComponent(sku)}`);
  const matches = list(found).filter((p) => p.sku === sku);
  if (!matches.length) throw syncError(`No WooCommerce product has SKU ${sku}`, { permanent: true });
  for (const p of matches) {
    // A variation is stocked on its own endpoint, not on the parent product.
    const path = p.parent_id ? `/products/${p.parent_id}/variations/${p.id}` : `/products/${p.id}`;
    await call(path, 'PUT', { manage_stock: true, stock_quantity: quantity });
  }
}

async function pushShopifyStock(cfg, sku, quantity, key) {
  if (!cfg.locationId) throw syncError('Set the Shopify location id to sync stock', { permanent: true });
  const data = await shopify(cfg, `query($q:String!){productVariants(first:10,query:$q){nodes{sku inventoryItem{id}}}}`, { q: `sku:${JSON.stringify(sku)}` });
  // The search is tokenised: keep exact SKUs only.
  const matches = (data?.productVariants?.nodes || []).filter((v) => v.sku === sku);
  if (!matches.length) throw syncError(`No Shopify variant has SKU ${sku}`, { permanent: true });
  await shopify(
    cfg,
    `mutation($input:InventorySetQuantitiesInput!,$key:String!){inventorySetQuantities(input:$input)@idempotent(key:$key){userErrors{message}}}`,
    {
      key,
      input: {
        name: 'available',
        reason: 'correction',
        quantities: matches.map((v) => ({ inventoryItemId: v.inventoryItem.id, locationId: gid('Location', cfg.locationId), quantity, changeFromQuantity: null })),
      },
    }
  );
}

const READY_NOTE = (o) => `Ready for ${o.fulfilment === 'DELIVERY' ? 'dispatch' : 'pickup'} — code ${o.pickupCode}`;

async function pushStatus(integration, cfg, order) {
  if (integration.platform === 'woocommerce') {
    const call = woo(cfg);
    const path = `/orders/${encodeURIComponent(order.externalId)}`;
    // "processing" means "paid" to WooCommerce, so an unpaid order keeps its status.
    const status = { PACKING: order.paid ? 'processing' : null, READY: order.paid ? 'processing' : null, COLLECTED: 'completed', CANCELLED: 'cancelled' }[order.status];
    if (status) await call(path, 'PUT', { status });
    const note = order.status === 'READY' ? READY_NOTE(order) : order.status === 'PACKING' ? 'Your order is being packed' : null;
    if (note) await call(`${path}/notes`, 'POST', { note, customer_note: true });
  } else if (integration.platform === 'shopify') {
    const id = gid('Order', order.externalId);
    if (order.status === 'CANCELLED') {
      const current = await shopify(cfg, `query($id:ID!){order(id:$id){cancelledAt}}`, { id });
      if (current?.order?.cancelledAt) return;
      // No money moves and Shopify does not restock: stock is pushed from here.
      await shopify(cfg, `mutation($id:ID!){orderCancel(orderId:$id,reason:OTHER,restock:false,notifyCustomer:false){orderCancelUserErrors{message}}}`, { id });
    } else if (order.status !== 'NEW') {
      // Shopify has no "ready for pickup" order status over this API; a tag the
      // merchant can filter and automate on is the portable signal.
      await shopify(cfg, `mutation($id:ID!,$t:[String!]!){tagsAdd(id:$id,tags:$t){userErrors{message}}}`, { id, t: [`nodedr-${order.status.toLowerCase()}`] });
    }
  }
}

/** Send one queued change, reading the value as it is now. */
async function send(integration, job) {
  const cfg = decryptJson(integration.configEnc);
  if (!cfg) throw syncError('Store credentials are missing or unreadable', { permanent: true });
  if (job.kind === 'STATUS') {
    const order = await prisma.order.findUnique({ where: { id: Number(job.ref) } });
    if (order?.externalId) await pushStatus(integration, cfg, order);
    return;
  }
  const product = await prisma.product.findUnique({ where: { id: Number(job.ref) } });
  if (!product?.sku) return; // unlinked since it was queued
  const reserved = await reservedByProduct(prisma, [product.id]);
  const quantity = Math.max(0, Math.floor(availableOf(product, reserved)));
  if (integration.platform === 'woocommerce' && cfg.baseUrl) await pushWooStock(cfg, product.sku, quantity);
  if (integration.platform === 'shopify' && cfg.shopDomain) {
    await pushShopifyStock(cfg, product.sku, quantity, `nodedr-${job.id}-${job.generation}-${new Date(job.createdAt).getTime()}-${quantity}`);
  }
}

module.exports = { SCHEMES, newWebhookSecret, verifySignature, normalize, ingest, send, encrypt, decrypt };
