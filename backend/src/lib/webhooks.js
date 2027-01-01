const crypto = require('crypto');
const prisma = require('./prisma');
const { reservedByProduct } = require('./stock');

// Signed webhooks to the storefronts and systems connected with an API key. Each
// key has its own HMAC secret, so rotating one never affects another.
// Events are written to an outbox first and delivered by a worker, so a
// restart or a storefront outage does not lose them.
const RETRY_DELAYS_S = [2, 6, 18, 60, 300, 1800, 7200, 21600];
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60 * 1000;

async function enqueue(targets, event, body) {
  const ready = targets.filter((t) => t.webhookUrl && t.webhookSecret);
  if (!ready.length) return;
  const payload = JSON.stringify({ event, timestamp: new Date().toISOString(), ...body });
  for (const t of ready) await prisma.webhookDelivery.create({ data: { apiKeyId: t.id, event, payload } });
  flush();
}

const targetsFor = (where = {}) => prisma.apiKey.findMany({ where: { revoked: false, webhookUrl: { not: null }, ...where } });
const logFailure = (what) => (err) => console.error(`${what}: could not queue webhook:`, err.message);

// Never awaited by the till: a sale must not wait on, or fail because of, a storefront.
// `stock` is what is on the shelf; `available` is what can still be sold.
// (WooCommerce/Shopify inventory is queued by database triggers, lib/outbox.js.)
function notifyStockChange(changes) {
  if (!changes || changes.length === 0) return Promise.resolve();
  return targetsFor()
    .then(async (t) => {
      if (!t.length) return;
      const products = await prisma.product.findMany({ where: { sku: { in: changes.map((c) => c.sku) } }, select: { id: true, sku: true } });
      const reserved = await reservedByProduct(prisma, products.map((p) => p.id));
      const held = new Map(products.map((p) => [p.sku, reserved.get(p.id) || 0]));
      await enqueue(t, 'stock.updated', { changes: changes.map((c) => ({ sku: c.sku, stock: c.stock, available: Math.max(0, c.stock - (held.get(c.sku) || 0)) })) });
    })
    .catch(logFailure('notifyStockChange'));
}

// Catalogue changes, to every key allowed to read products. Products without a
// SKU are invisible to storefronts, so nothing is sent for them.
function notifyProduct(event, product) {
  if (!product?.sku) return Promise.resolve();
  const data = event === 'product.deleted' ? { sku: product.sku } : require('./catalogView').productData(product);
  return targetsFor({ scopes: { contains: 'products:read' } })
    .then((t) => enqueue(t, event, { data }))
    .catch(logFailure('notifyProduct'));
}

// Order events carry customer details, so they go ONLY to the integration that
// owns the order (`apiKeyId`) — never broadcast to every webhook target.
function notifyEvent(event, data, { apiKeyId } = {}) {
  if (!apiKeyId) return Promise.resolve();
  return targetsFor({ id: apiKeyId })
    .then((t) => enqueue(t, event, { data }))
    .catch(logFailure('notifyEvent'));
}

async function sendOne(url, secret, delivery) {
  const signature = crypto.createHmac('sha256', secret).update(delivery.payload).digest('hex');
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Nodedr-Signature': `sha256=${signature}`,
      'X-Nodedr-Event': delivery.event,
      // Same id on every retry, so a receiver can drop repeats.
      'X-Nodedr-Delivery': String(delivery.id),
    },
    body: delivery.payload,
    // A hung external endpoint must not pile up connections/timers forever.
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`webhook target responded ${res.status}`);
}

const inFlight = new Set();

async function deliver(d, key) {
  try {
    if (!key || key.revoked || !key.webhookUrl || !key.webhookSecret) {
      await prisma.webhookDelivery.update({ where: { id: d.id }, data: { failedAt: new Date(), lastError: 'key revoked or webhook removed' } });
      return;
    }
    await sendOne(key.webhookUrl, key.webhookSecret, d);
    await prisma.webhookDelivery.update({ where: { id: d.id }, data: { deliveredAt: new Date(), attempts: d.attempts + 1, lastError: null } });
  } catch (err) {
    const wait = RETRY_DELAYS_S[d.attempts];
    console.error(`webhook ${d.id} (${d.event}) failed, ${wait ? `retrying in ${wait}s` : 'giving up'}: ${err.message}`);
    await prisma.webhookDelivery.update({
      where: { id: d.id },
      data: { attempts: d.attempts + 1, lastError: String(err.message).slice(0, 300), ...(wait ? { nextAttemptAt: new Date(Date.now() + wait * 1000) } : { failedAt: new Date() }) },
    });
  } finally {
    inFlight.delete(d.id);
  }
}

// Sends everything that is due. Only the running server delivers: the worker is
// not started in one-off processes (stdio MCP), which just write the outbox.
let running = false;
async function flush() {
  if (!running) return;
  try {
    const due = await prisma.webhookDelivery.findMany({
      where: { deliveredAt: null, failedAt: null, nextAttemptAt: { lte: new Date() }, id: { notIn: [...inFlight] } },
      orderBy: { id: 'asc' },
      take: Math.max(0, 20 - inFlight.size),
    });
    if (!due.length) return;
    due.forEach((d) => inFlight.add(d.id));
    const keys = new Map((await prisma.apiKey.findMany({ where: { id: { in: due.map((d) => d.apiKeyId) } } })).map((k) => [k.id, k]));
    for (const d of due) deliver(d, keys.get(d.apiKeyId)).catch((e) => console.error('webhook delivery error', e.message));
  } catch (err) {
    console.error('webhook worker:', err.message);
  }
}

function startWebhookWorker() {
  running = true;
  setInterval(flush, 2000).unref();
  setInterval(() => {
    prisma.webhookDelivery.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_DELIVERED_MS) } } }).catch(() => {});
  }, 60 * 60 * 1000).unref();
  flush();
}

module.exports = { notifyStockChange, notifyEvent, notifyProduct, enqueue, startWebhookWorker };
