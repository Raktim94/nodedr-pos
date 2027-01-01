// Durable queue of pushes to WooCommerce/Shopify.
//
// A row says only "this SKU's stock" or "this order's status" changed; the
// value is read at send time. So bursts coalesce into one call, a restart loses
// nothing, and a late retry can never overwrite newer data with older.
//
// Stock rows are written by SQLite triggers, in the same transaction as the
// change, so no code path (sale, return, purchase, import, branch transfer,
// order, cancellation) can forget to queue one.
const prisma = require('./prisma');

const NOW = "strftime('%Y-%m-%dT%H:%M:%f+00:00','now')";

const queueStock = (productId) => `
  INSERT INTO "SyncJob" ("integrationId","kind","ref","generation","attempts","nextAttemptAt","createdAt")
  SELECT i."id", 'STOCK', CAST(p."id" AS TEXT), 0, 0, ${NOW}, ${NOW}
  FROM "Integration" i, "Product" p
  WHERE i."active" = 1 AND i."configEnc" IS NOT NULL AND i."platform" IN ('woocommerce','shopify')
    AND p."id" = ${productId} AND p."sku" IS NOT NULL
  ON CONFLICT ("integrationId","kind","ref") DO UPDATE SET
    "generation" = "generation" + 1,
    "attempts" = CASE WHEN "failedAt" IS NULL THEN "attempts" ELSE 0 END,
    "nextAttemptAt" = CASE WHEN "failedAt" IS NULL THEN "nextAttemptAt" ELSE excluded."nextAttemptAt" END,
    "failedAt" = NULL;`;

// A status change of an order moves the stock held by each of its lines.
const queueOrderLines = `
  INSERT INTO "SyncJob" ("integrationId","kind","ref","generation","attempts","nextAttemptAt","createdAt")
  SELECT DISTINCT i."id", 'STOCK', CAST(p."id" AS TEXT), 0, 0, ${NOW}, ${NOW}
  FROM "Integration" i, "Product" p, "OrderItem" oi
  WHERE i."active" = 1 AND i."configEnc" IS NOT NULL AND i."platform" IN ('woocommerce','shopify')
    AND oi."orderId" = NEW."id" AND p."id" = oi."productId" AND p."sku" IS NOT NULL
  ON CONFLICT ("integrationId","kind","ref") DO UPDATE SET
    "generation" = "generation" + 1,
    "attempts" = CASE WHEN "failedAt" IS NULL THEN "attempts" ELSE 0 END,
    "nextAttemptAt" = CASE WHEN "failedAt" IS NULL THEN "nextAttemptAt" ELSE excluded."nextAttemptAt" END,
    "failedAt" = NULL;`;

const TRIGGERS = {
  sync_product_stock: `AFTER UPDATE OF "stock", "sku" ON "Product" WHEN OLD."stock" IS NOT NEW."stock" OR OLD."sku" IS NOT NEW."sku" BEGIN ${queueStock('NEW."id"')} END`,
  sync_item_added: `AFTER INSERT ON "OrderItem" BEGIN ${queueStock('NEW."productId"')} END`,
  sync_item_removed: `AFTER DELETE ON "OrderItem" BEGIN ${queueStock('OLD."productId"')} END`,
  sync_order_status: `AFTER UPDATE OF "status" ON "Order" WHEN OLD."status" IS NOT NEW."status" BEGIN ${queueOrderLines} END`,
};

// Created at startup, not in a migration: a later migration that rebuilds a
// table would silently drop them.
async function ensureTriggers() {
  for (const [name, body] of Object.entries(TRIGGERS)) {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name}`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${name} ${body}`);
  }
}

async function enqueue(db, integrationId, kind, ref) {
  const where = { integrationId_kind_ref: { integrationId, kind, ref: String(ref) } };
  await db.syncJob.upsert({
    where,
    create: { integrationId, kind, ref: String(ref) },
    update: { generation: { increment: 1 }, attempts: 0, failedAt: null, nextAttemptAt: new Date() },
  });
}

// Call inside the transaction that changes the order. Changes that came FROM
// the store are not passed here, so they are never echoed back.
async function enqueueStatus(db, order) {
  if (order.integrationId && order.externalId) await enqueue(db, order.integrationId, 'STATUS', order.id);
}

// Queue every SKU again: after connecting a store, or to reconcile drift.
async function resyncAll(integrationId) {
  const products = await prisma.product.findMany({ where: { sku: { not: null } }, select: { id: true } });
  for (const p of products) await enqueue(prisma, integrationId, 'STOCK', p.id);
  return products.length;
}

const RETRY_DELAYS_S = [5, 15, 60, 300, 900, 3600, 3600, 10800, 21600];
const KEEP_EVENTS_MS = 30 * 24 * 60 * 60 * 1000;

let busy = false;

// One job at a time, so two sends for the same thing can never cross.
async function drain(limit = 25) {
  if (busy) return;
  busy = true;
  try {
    const due = await prisma.syncJob.findMany({ where: { failedAt: null, nextAttemptAt: { lte: new Date() } }, orderBy: { nextAttemptAt: 'asc' }, take: limit });
    if (!due.length) return;
    const stores = require('./stores');
    const paused = new Set(); // stores that are down or throttling this round
    for (const job of due) {
      if (paused.has(job.integrationId)) continue;
      const integration = await prisma.integration.findUnique({ where: { id: job.integrationId } });
      if (!integration || !integration.active) {
        await prisma.syncJob.deleteMany({ where: { id: job.id } });
        continue;
      }
      try {
        await stores.send(integration, job);
        const done = await prisma.syncJob.deleteMany({ where: { id: job.id, generation: job.generation } });
        // Changed while sending: send the newer value next round.
        if (done.count === 0) await prisma.syncJob.updateMany({ where: { id: job.id }, data: { attempts: 0, lastError: null } });
      } catch (err) {
        const wait = err.permanent ? undefined : err.retryAfter || RETRY_DELAYS_S[job.attempts];
        if (!err.permanent) paused.add(job.integrationId);
        console.error(`sync to "${integration.name}" (${job.kind} ${job.ref}) failed, ${wait ? `retrying in ${wait}s` : 'needs attention'}: ${err.message}`);
        await prisma.syncJob.updateMany({
          where: { id: job.id },
          data: { attempts: job.attempts + 1, lastError: String(err.message).slice(0, 300), ...(wait ? { nextAttemptAt: new Date(Date.now() + wait * 1000) } : { failedAt: new Date() }) },
        });
      }
    }
  } catch (err) {
    console.error('store sync worker:', err.message);
  } finally {
    busy = false;
  }
}

function startStoreSync() {
  ensureTriggers()
    .then(() => {
      setInterval(drain, Number(process.env.STORE_SYNC_INTERVAL_MS) || 2000).unref();
      drain();
    })
    .catch((err) => console.error('store sync could not start:', err.message));
  setInterval(() => {
    prisma.integrationEvent.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_EVENTS_MS) } } }).catch(() => {});
  }, 60 * 60 * 1000).unref();
}

module.exports = { ensureTriggers, enqueue, enqueueStatus, resyncAll, drain, startStoreSync };
