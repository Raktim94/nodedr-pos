const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const prisma = require('../lib/prisma');
const { requireApiKey } = require('../middleware/apiKeyAuth');
const { notifyStockChange, enqueue } = require('../lib/webhooks');
const storefront = require('../lib/storefront');
const { openapi } = require('../lib/openapi');
const { readProductImage } = require('../lib/productImages');
const { receiptUrl } = require('../lib/publicLink');
const { createExternalBill, publicInvoice, findOwnBill } = require('../lib/externalBills');
const orders = require('../lib/orders');
const { buildInvoicePdf } = require('../lib/pdfInvoice');
const { buildReceiptPdf } = require('../lib/pdf');
const verifactu = require('../lib/verifactu/service');
const { lookupWarranty } = require('../lib/warranty');

const { getSettings } = require('../lib/settings');
const { productData } = require('../lib/catalogView');
const { publicBaseUrl, httpError } = require('../lib/http');
const { writeStockLevel } = require('../lib/stock');
const { ORDER_STATUS, ORDER_STATUSES } = require('../lib/statuses');
const router = express.Router();

// This is the one surface in the app meant to be reachable from the public
// internet (an external storefront calling in), not just the shop LAN — so
// it gets its own, stricter rate limit on top of the app-wide one in
// server.js, keyed by IP since a bad/leaked key could otherwise be hammered
// from a single source before the per-key nature of auth even matters.
router.use(
  rateLimit({
    windowMs: 60 * 1000,
    // A website's server calls from one address for all its shoppers.
    limit: Number(process.env.EXTERNAL_RATE_LIMIT) || 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests — slow down.' },
  })
);

// Product photos, for <img> tags on a shop's website: no key (a browser can't
// send one), and only photos of products that are published with a SKU. 
router.get('/images/:name', async (req, res) => {
  const { name } = req.params;
  const used = await prisma.product.findFirst({ where: { imageFile: name, sku: { not: null } }, select: { id: true } });
  const bytes = used && readProductImage(name);
  if (!bytes) return res.status(404).json({ error: 'Not found' });
  res.set({ 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.type(name.split('.').pop()).send(bytes);
});

const baseUrl = publicBaseUrl;

// GET /api/external/products — every product linked to an external SKU.
// Read-only: any valid, non-revoked key can call this.
// Paginated (limit ≤ 500) and incremental: ?updatedSince=<ISO> returns only
// what changed, so a storefront syncing every minute transfers almost nothing.
router.get('/products', requireApiKey({ scope: 'products:read' }), async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const where = { sku: { not: null } };
  if (req.query.updatedSince) {
    const d = new Date(String(req.query.updatedSince));
    if (!Number.isNaN(d.getTime())) where.updatedAt = { gt: d };
  }
  if (req.query.q) where.name = { contains: String(req.query.q).slice(0, 80) };
  if (req.query.category) where.category = String(req.query.category).slice(0, 80);
  const [products, total] = await Promise.all([
    prisma.product.findMany({ where, orderBy: { id: 'asc' }, take: limit, skip: offset }),
    prisma.product.count({ where }),
  ]);
  res.set('X-Total-Count', String(total));
  // `available` = stock minus units reserved by open orders.
  res.json(await storefront.productViews(products, baseUrl(req)));
});

// GET /api/external/products/:sku — single lookup, for a storefront that
// wants live stock for one product page rather than pulling the whole list.
router.get('/products/:sku', requireApiKey({ scope: 'products:read' }), async (req, res) => {
  // SKU first, then barcode — a storefront may only know one of them.
  // Only SKU-linked products are ever exposed: a product with no SKU stays invisible.
  const product = await prisma.product.findFirst({ where: { sku: { not: null }, OR: [{ sku: req.params.sku }, { barcode: req.params.sku }] } });
  if (!product) return res.status(404).json({ error: 'No product linked to that SKU' });
  res.json((await storefront.productViews([product], baseUrl(req)))[0]);
});

// Create or update a product by SKU, so a shop can fill its catalogue from its
// website, a script or an AI agent.
router.put('/products/:sku', requireApiKey({ scope: 'products:write' }), async (req, res) => {
  try {
    const { product, created } = await storefront.upsertProduct(req.params.sku, req.body);
    res.status(created ? 201 : 200).json((await storefront.productViews([product], baseUrl(req)))[0]);
  } catch (err) {
    const e = storefront.errorOf(err, 'Product save failed');
    res.status(e.status).json(e.body);
  }
});

const stockSchema = z
  .object({
    // Relative change (e.g. -2 for "2 units just sold externally"), OR an
    // absolute value — exactly one of the two, never both, so a caller
    // can't send an ambiguous request.
    delta: z.number().min(-1_000_000).max(1_000_000).optional(),
    set: z.number().min(0).max(1_000_000).optional(),
    // Optional: makes a retried call (e.g. a webhook handler retrying after
    // a timeout) safe to send again without double-applying the change.
    // Stored in the database for 30 days, per API key.
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .refine((d) => (d.delta !== undefined) !== (d.set !== undefined), {
    message: 'Send exactly one of "delta" or "set"',
  });

const IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const requestHash = (sku, delta, set) => crypto.createHash('sha256').update(JSON.stringify([sku, delta ?? null, set ?? null])).digest('hex');

// The stored answer for a key already used, or null. The same key with a
// different request is a client bug and is refused rather than answered.
async function replay(db, apiKeyId, key, hash) {
  const prior = await db.idempotencyKey.findUnique({ where: { apiKeyId_key: { apiKeyId, key } } });
  if (!prior) return null;
  if (prior.requestHash !== hash) throw httpError('That idempotencyKey was already used for a different request', 409);
  return JSON.parse(prior.response);
}

// PATCH /api/external/products/:sku/stock — an external system reporting
// its own sale (or a stock correction) against this shop's inventory.
// Requires a write-scoped key. Fully transactional and re-checks
// allowNegativeStock the same way an in-store checkout does, so an
// external sale can't push stock below zero any more freely than a POS
// sale could.
router.patch('/products/:sku/stock', requireApiKey({ scope: 'stock:write' }), async (req, res) => {
  const parsed = stockSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input', details: parsed.error.flatten() });
  }
  const { delta, set, idempotencyKey } = parsed.data;

  const hash = requestHash(req.params.sku, delta, set);
  const apiKeyId = req.apiKey.id;

  try {
    let replayed = null;
    const body = await prisma.$transaction(async (tx) => {
      if (idempotencyKey) {
        await tx.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_TTL_MS) } } });
        replayed = await replay(tx, apiKeyId, idempotencyKey, hash);
        if (replayed) return replayed;
      }
      const product = await tx.product.findUnique({ where: { sku: req.params.sku } });
      if (!product) throw httpError('No product linked to that SKU', 404);

      const nextStock = set !== undefined ? set : product.stock + delta;
      const updated = await writeStockLevel(
        tx,
        product,
        nextStock,
        `Insufficient stock for "${product.name}" (have ${product.stock}, requested change ${delta ?? `set ${set}`})`,
        // A negative delta is a sale somewhere else; `set` is a stock count.
        { keepReserved: delta < 0 }
      );
      const result = productData(updated);
      // Stored in the same transaction as the stock change: both or neither.
      if (idempotencyKey) await tx.idempotencyKey.create({ data: { apiKeyId, key: idempotencyKey, requestHash: hash, response: JSON.stringify(result) } });
      return result;
    });

    // Broadcast the new stock level to every OTHER integration's webhook
    // (including this same one — harmless, since a webhook receiver should
    // treat "set stock to N" as idempotent by SKU regardless of source).
    if (!replayed) notifyStockChange([{ sku: body.sku, stock: body.stock }]);
    res.json(body);
  } catch (err) {
    // Two requests with one key at the same moment: the loser rolled back.
    if (err.code === 'P2002' && idempotencyKey) {
      const winner = await replay(prisma, apiKeyId, idempotencyKey, hash).catch(() => null);
      if (winner) return res.json(winner);
    }
    const status = err.status || 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Stock update failed' : err.message });
  }
});

// ---- Bills -----------------------------------------------------------

// POST /api/external/bills — an e-commerce store takes a bill from the POS.
// Prices, GST, discounts and stock are all decided here from the catalog;
// the caller only names products and quantities.
router.post('/bills', requireApiKey({ scope: 'bills:write' }), async (req, res) => {
  try {
    const out = await createExternalBill(req.body, req.apiKey, baseUrl(req));
    res.status(out.deduplicated ? 200 : 201).json(out);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    const body = { error: status === 500 ? 'Bill failed' : err.message };
    if (err.details) body.details = err.details;
    res.status(status).json(body);
  }
});

router.get('/bills/:ref', requireApiKey({ scope: 'bills:read' }), async (req, res) => {
  const inv = await findOwnBill(req.apiKey.id, req.params.ref);
  if (!inv) return res.status(404).json({ error: 'Bill not found' });
  res.json({ invoice: publicInvoice(inv), receiptUrl: receiptUrl(baseUrl(req), inv.id) });
});

router.get('/bills/:ref/pdf', requireApiKey({ scope: 'bills:read' }), async (req, res) => {
  const inv = await findOwnBill(req.apiKey.id, req.params.ref);
  if (!inv) return res.status(404).json({ error: 'Bill not found' });
  const shop = await getSettings();
  const layout = req.query.layout === 'receipt' ? 'receipt' : req.query.layout === 'a4' ? 'a4' : shop?.invoiceLayout;
  const withQr = await verifactu.withQr(inv);
  const pdf = layout === 'a4' ? await buildInvoicePdf({ shop, invoice: withQr }) : await buildReceiptPdf({ shop, invoice: withQr });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${inv.invoiceNumber}.pdf"` });
  res.send(pdf);
});

// GET /api/external/warranty/:serial — warranty status from an IMEI/serial.
// Buyer name/phone are omitted unless the unit was billed through this key.
router.get('/warranty/:serial', requireApiKey({ scope: 'warranty:read' }), async (req, res) => {
  const w = await lookupWarranty(req.params.serial, { includePrivate: false });
  if (!w) return res.status(404).json({ error: 'No unit with that serial/IMEI' });
  res.json(w);
});

// ---- Orders (click-and-collect / delivery) -----------------------------------
// An order reserves stock without billing; the shop bills it on hand-over.
router.post('/orders', requireApiKey({ scope: 'orders:write' }), async (req, res) => {
  try {
    const { order, deduplicated } = await storefront.placeOrder(req.body, req.apiKey.id);
    res.status(deduplicated ? 200 : 201).json({ deduplicated, order: orders.publicOrder(order) });
  } catch (err) {
    const e = storefront.errorOf(err, 'Order failed');
    res.status(e.status).json(e.body);
  }
});

// Poll fallback for stores that can't take webhooks: own orders only, newest
// first. ?status=NEW,READY&updatedSince=ISO&limit=100
router.get('/orders', requireApiKey({ scope: 'orders:write' }), async (req, res) => {
  const statuses = String(req.query.status || '').split(',').filter((x) => ORDER_STATUSES.includes(x));
  const since = req.query.updatedSince ? new Date(String(req.query.updatedSince)) : null;
  if (since && Number.isNaN(since.getTime())) return res.status(400).json({ error: 'updatedSince must be an ISO date' });
  const list = await prisma.order.findMany({
    where: { apiKeyId: req.apiKey.id, ...(statuses.length ? { status: { in: statuses } } : {}), ...(since ? { updatedAt: { gt: since } } : {}) },
    include: { items: true },
    orderBy: { updatedAt: 'desc' },
    take: Math.min(Number(req.query.limit) || 100, 500),
  });
  res.json(list.map(orders.publicOrder));
});

async function findOwnOrder(req) {
  const ref = String(req.params.ref);
  return prisma.order.findFirst({ where: { apiKeyId: req.apiKey.id, OR: [{ externalId: ref }, ...(Number.isInteger(Number(ref)) ? [{ id: Number(ref) }] : [])] }, include: { items: true } });
}

router.get('/orders/:ref', requireApiKey({ scope: 'orders:write' }), async (req, res) => {
  const o = await findOwnOrder(req);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(orders.publicOrder(o));
});

router.post('/orders/:ref/payment', requireApiKey({ scope: 'orders:write' }), async (req, res) => {
  const p = z.object({ paymentRef: z.string().trim().min(1).max(120), amount: z.number().positive().optional() }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'Invalid input', details: p.error.flatten() });
  const o = await findOwnOrder(req);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  try {
    res.json(orders.publicOrder(await orders.markPaid(o.id, p.data.paymentRef, p.data.amount)));
  } catch (err) {
    const e = storefront.errorOf(err, 'Payment update failed');
    res.status(e.status).json(e.body);
  }
});

router.post('/orders/:ref/cancel', requireApiKey({ scope: 'orders:write' }), async (req, res) => {
  const o = await findOwnOrder(req);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  try {
    res.json(orders.publicOrder(await orders.setStatus(o.id, ORDER_STATUS.CANCELLED)));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ---- Shop, catalogue helpers and cart ----------------------------------------
const answer = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const e = storefront.errorOf(err, 'Request failed');
    res.status(e.status).json(e.body);
  }
};
router.get('/store', requireApiKey({ scope: 'products:read' }), answer(() => storefront.storeInfo()));
router.get('/categories', requireApiKey({ scope: 'products:read' }), answer(() => storefront.categories()));
router.post('/quote', requireApiKey({ scope: 'products:read' }), answer((req) => storefront.quote(req.body)));

// The machine-readable description of this API (no key: it holds no shop data).
router.get('/openapi.json', (req, res) => res.json(openapi(`${baseUrl(req)}/api/external`)));

// ---- Webhooks ------------------------------------------------------------------
// Send a signed test event, and see what happened to recent ones.
router.post('/webhooks/test', requireApiKey(), async (req, res) => {
  if (!req.apiKey.webhookUrl) return res.status(409).json({ error: 'This API key has no webhook URL (Settings > Integrations)' });
  await enqueue([req.apiKey], 'ping', { data: { message: 'Webhook test' } });
  res.status(202).json({ queued: true });
});
router.get('/webhooks/deliveries', requireApiKey(), async (req, res) => {
  const rows = await prisma.webhookDelivery.findMany({ where: { apiKeyId: req.apiKey.id }, orderBy: { id: 'desc' }, take: 50 });
  res.json(rows.map(({ id, event, attempts, createdAt, deliveredAt, failedAt, nextAttemptAt, lastError }) => ({
    id, event, attempts, createdAt, deliveredAt, failedAt, lastError, nextAttemptAt: deliveredAt || failedAt ? null : nextAttemptAt,
  })));
});

module.exports = router;
