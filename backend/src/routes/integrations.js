const express = require('express');
const { z } = require('zod');
const prisma = require('../lib/prisma');
const { requireAuth, requireAdmin, requirePasswordConfirm } = require('../middleware/auth');
const stores = require('../lib/stores');
const outbox = require('../lib/outbox');
const { encryptJson, decryptJson, decrypt } = require('../lib/secretBox');

const { publicBaseUrl } = require('../lib/http');
// ---- admin management (session auth) ----
const admin = express.Router();
admin.use(requireAuth, requireAdmin);

const base = publicBaseUrl;
const view = (i, req) => {
  const cfg = decryptJson(i.configEnc) || {};
  return {
    id: i.id, platform: i.platform, name: i.name, active: i.active, lastEventAt: i.lastEventAt, createdAt: i.createdAt,
    webhookUrl: `${base(req).replace(/\/$/, '')}/api/webhooks/${i.platform}/${i.id}`,
    outboundConfigured: Boolean(cfg.baseUrl || cfg.shopDomain),
    baseUrl: cfg.baseUrl || '', shopDomain: cfg.shopDomain || '', locationId: cfg.locationId || '',
  };
};

admin.get('/', async (req, res) => res.json((await prisma.integration.findMany({ orderBy: { id: 'desc' } })).map((i) => view(i, req))));

const createSchema = z.object({ platform: z.enum(['woocommerce', 'shopify', 'generic']), name: z.string().trim().min(1).max(120) });
// The webhook secret is returned ONCE here (paste it into the store's webhook
// settings); only its encrypted form is kept.
admin.post('/', requirePasswordConfirm, async (req, res) => {
  const p = createSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'Invalid input' });
  const secret = stores.newWebhookSecret();
  const created = await prisma.integration.create({ data: { ...p.data, secretEnc: stores.encrypt(secret) } });
  res.status(201).json({ ...view(created, req), webhookSecret: secret });
});

const configSchema = z.object({
  active: z.boolean().optional(),
  // WooCommerce outbound
  baseUrl: z.string().trim().url().max(300).refine((u) => u.startsWith('https://'), 'Use https://').optional(),
  consumerKey: z.string().trim().max(200).optional(),
  consumerSecret: z.string().trim().max(200).optional(),
  // Shopify outbound
  shopDomain: z.string().trim().regex(/^[a-z0-9-]+\.myshopify\.com$/i).optional(),
  accessToken: z.string().trim().max(200).optional(),
  locationId: z.string().trim().max(200).optional(),
});
admin.put('/:id', requirePasswordConfirm, async (req, res) => {
  const id = Number(req.params.id);
  const p = configSchema.safeParse(req.body);
  if (!Number.isInteger(id) || !p.success) return res.status(400).json({ error: 'Invalid input' });
  const it = await prisma.integration.findUnique({ where: { id } });
  if (!it) return res.status(404).json({ error: 'Not found' });
  const { active, ...cfgPatch } = p.data;
  const prev = decryptJson(it.configEnc) || {};
  const next = { ...prev, ...Object.fromEntries(Object.entries(cfgPatch).filter(([, v]) => v !== undefined)) };
  const updated = await prisma.integration.update({
    where: { id },
    data: { ...(active !== undefined ? { active } : {}), ...(Object.keys(cfgPatch).length ? { configEnc: encryptJson(next) } : {}) },
  });
  // New or fixed credentials: bring the store up to date, including what failed.
  if (updated.active && updated.configEnc && updated.platform !== 'generic') await outbox.resyncAll(updated.id);
  res.json(view(updated, req));
});

admin.delete('/:id', requirePasswordConfirm, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await prisma.integration.delete({ where: { id } });
    await prisma.syncJob.deleteMany({ where: { integrationId: id } });
    await prisma.integrationEvent.deleteMany({ where: { integrationId: id } });
    res.status(204).end();
  } catch {
    res.status(404).json({ error: 'Not found' });
  }
});

// What is waiting or failed to reach the store, and what its webhooks did.
admin.get('/:id/activity', async (req, res) => {
  const integrationId = Number(req.params.id);
  if (!Number.isInteger(integrationId)) return res.status(400).json({ error: 'Invalid id' });
  const [jobs, pending, events] = await Promise.all([
    prisma.syncJob.findMany({ where: { integrationId, lastError: { not: null } }, orderBy: { id: 'desc' }, take: 50 }),
    prisma.syncJob.count({ where: { integrationId, failedAt: null } }),
    prisma.integrationEvent.findMany({ where: { integrationId }, orderBy: { id: 'desc' }, take: 50 }),
  ]);
  const products = await prisma.product.findMany({ where: { id: { in: jobs.filter((j) => j.kind === 'STOCK').map((j) => Number(j.ref)) } }, select: { id: true, sku: true } });
  const sku = new Map(products.map((p) => [String(p.id), p.sku]));
  res.json({
    pending,
    failures: jobs.map((j) => ({ id: j.id, kind: j.kind, what: j.kind === 'STOCK' ? sku.get(j.ref) || `product ${j.ref}` : `order ${j.ref}`, attempts: j.attempts, error: j.lastError, gaveUp: Boolean(j.failedAt), nextAttemptAt: j.failedAt ? null : j.nextAttemptAt })),
    events: events.map(({ id, topic, externalId, outcome, detail, payload, createdAt }) => ({ id, topic, externalId, outcome, detail, createdAt, canRetry: Boolean(payload) })),
  });
});

// Try every failed push again now.
admin.post('/:id/retry', async (req, res) => {
  const out = await prisma.syncJob.updateMany({ where: { integrationId: Number(req.params.id) || 0 }, data: { failedAt: null, attempts: 0, nextAttemptAt: new Date() } });
  res.json({ queued: out.count });
});

// Queue all stock again (reconciliation after drift or an outage).
admin.post('/:id/resync', async (req, res) => {
  const it = await prisma.integration.findUnique({ where: { id: Number(req.params.id) || 0 } });
  if (!it) return res.status(404).json({ error: 'Not found' });
  if (!it.configEnc || it.platform === 'generic') return res.status(409).json({ error: 'Add the store credentials first' });
  res.json({ queued: await outbox.resyncAll(it.id) });
});

// Run a webhook that failed again, e.g. after fixing the cause.
admin.post('/:id/events/:eventId/retry', async (req, res) => {
  const event = await prisma.integrationEvent.findUnique({ where: { id: Number(req.params.eventId) || 0 } });
  const it = event && (await prisma.integration.findUnique({ where: { id: event.integrationId } }));
  if (!event?.payload || !it || it.id !== Number(req.params.id)) return res.status(404).json({ error: 'Nothing to retry' });
  try {
    const out = await stores.ingest(it, JSON.parse(event.payload), event.topic === 'order' ? '' : event.topic);
    await prisma.integrationEvent.update({ where: { id: event.id }, data: { payload: null } });
    res.json({ outcome: out.outcome, detail: out.detail || null });
  } catch (err) {
    if (!err.status) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Still fails; see the server log' });
  }
});

// ---- inbound webhook (public; trust = HMAC) ----
const hook = express.Router();
// No IP-keyed limiter here: the client address comes from X-Forwarded-For, which a
// caller can set, so a limiter on it could be aimed at a store platform's real
// address to lock its webhooks out. The HMAC below is the gate, checked before
// any work is done for the request.
hook.post('/:platform/:id', async (req, res) => {
  const id = Number(req.params.id);
  const platform = String(req.params.platform);
  // WooCommerce checks a new webhook with an unsigned form post "webhook_id=N".
  // It changes nothing, so it is simply acknowledged.
  if (platform === 'woocommerce' && req.is('application/x-www-form-urlencoded') && !req.get(stores.SCHEMES.woocommerce.header)) return res.json({ ok: true });
  // Unsigned requests are refused before any database work.
  if (!stores.SCHEMES[platform] || !req.get(stores.SCHEMES[platform].header)) return res.status(401).json({ error: 'Bad signature' });
  // Same 404 whether the id is unknown, inactive, or a different platform.
  const it = Number.isInteger(id) && stores.SCHEMES[platform] ? await prisma.integration.findUnique({ where: { id } }) : null;
  if (!it || !it.active || it.platform !== platform) return res.status(404).json({ error: 'Not found' });
  const secret = decrypt(it.secretEnc);
  if (!secret) return res.status(503).json({ error: 'Integration secret unreadable' });
  if (!stores.verifySignature(platform, req.rawBody, req.get(stores.SCHEMES[platform].header), secret)) {
    return res.status(401).json({ error: 'Bad signature' });
  }
  try {
    prisma.integration.update({ where: { id }, data: { lastEventAt: new Date() } }).catch(() => {});
    const out = await stores.ingest(it, req.body || {}, String(req.get(stores.SCHEMES[platform].topic) || '').slice(0, 60));
    if (out.outcome === 'IGNORED') return res.status(202).json({ ignored: out.detail, ...(out.order ? { orderId: out.order.id } : {}) });
    res.json({ orderId: out.order.id, deduplicated: Boolean(out.deduplicated), ...(out.outcome === 'REVIEW' ? { review: out.detail } : {}) });
  } catch (err) {
    if (!err.status) console.error(err);
    // 5xx makes the store retry later; 4xx is a payload we'll never accept.
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not process order' });
  }
});

module.exports = { admin, hook };
