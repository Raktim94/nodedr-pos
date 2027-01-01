// WooCommerce / Shopify contract, against fixtures shaped like the platforms'
// documented payloads and mock APIs. No live store is involved.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const Database = require('better-sqlite3');
const { startServer, client } = require('./helpers');

let server, admin, mock, H, woo, shop;
const PW = 'password123';
const calls = [];
const behaviour = { wooStatus: 200, graphqlError: null, userError: null };

const sql = (run) => {
  const db = new Database(server.dbPath);
  db.pragma('busy_timeout = 5000');
  try {
    return run(db);
  } finally {
    db.close();
  }
};
const until = async (fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('timed out');
};

function mockStore(req, res) {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, body });
    const reply = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.url.startsWith('/wp-json/')) {
      if (behaviour.wooStatus !== 200) return reply(behaviour.wooStatus, { message: 'down' });
      const sku = new URL(req.url, 'http://x').searchParams.get('sku');
      if (sku) return reply(200, sku === 'VAR-1' ? [{ id: 22, parent_id: 7, sku }] : sku === 'GONE' ? [] : [{ id: 11, parent_id: 0, sku }]);
      return reply(200, {});
    }
    if (behaviour.graphqlError) return reply(200, { errors: [{ message: behaviour.graphqlError }] });
    const q = body.query;
    if (q.includes('productVariants')) {
      const sku = JSON.parse(body.variables.q.slice(4));
      return reply(200, { data: { productVariants: { nodes: [{ sku: `${sku}-other`, inventoryItem: { id: 'bad' } }, { sku, inventoryItem: { id: `gid://shopify/InventoryItem/${sku}` } }] } } });
    }
    if (q.includes('inventorySetQuantities')) return reply(200, { data: { inventorySetQuantities: { userErrors: behaviour.userError ? [{ message: behaviour.userError }] : [] } } });
    if (q.includes('cancelledAt')) return reply(200, { data: { order: { cancelledAt: null } } });
    if (q.includes('orderCancel')) return reply(200, { data: { orderCancel: { orderCancelUserErrors: [] } } });
    return reply(200, { data: { tagsAdd: { userErrors: [] } } });
  });
}

async function addStore(platform, config) {
  const made = await admin.post('/api/integrations', { platform, name: platform, confirmPassword: PW });
  assert.strictEqual(made.status, 201, JSON.stringify(made.data));
  if (config) {
    const put = await admin.put(`/api/integrations/${made.data.id}`, { ...config, confirmPassword: PW });
    assert.strictEqual(put.status, 200, JSON.stringify(put.data));
  }
  return made.data;
}

// Sends a webhook signed the way the platform signs it.
async function hook(store, topic, payload, { secret = store.webhookSecret } = {}) {
  const raw = JSON.stringify(payload);
  const names = { woocommerce: ['x-wc-webhook-signature', 'x-wc-webhook-topic'], shopify: ['x-shopify-hmac-sha256', 'x-shopify-topic'] }[store.platform];
  return client(server.base).raw(`/api/webhooks/${store.platform}/${store.id}`, raw, 'application/json', {
    [names[0]]: crypto.createHmac('sha256', secret).update(raw).digest('base64'),
    [names[1]]: topic,
  });
}

const wooOrder = (id, extra = {}) => ({
  id, status: 'processing', currency: 'INR', date_modified_gmt: '2026-12-01T10:00:00', date_paid_gmt: '2026-12-01T10:00:00', payment_method: 'razorpay', transaction_id: `txn-${id}`,
  total: '230.00', total_tax: '0.00', discount_total: '20.00', shipping_total: '50.00',
  billing: { first_name: 'Meena', last_name: 'Das', phone: '9876500000', email: 'm@example.com' },
  shipping: { first_name: 'Meena', address_1: '12 Station Road', city: 'Siliguri', postcode: '734001', country: 'IN' },
  shipping_lines: [{ method_id: 'flat_rate', method_title: 'Flat rate' }],
  line_items: [{ sku: 'TEA', name: 'Tea', quantity: 2, total: '180.00', total_tax: '0.00' }],
  refunds: [],
  ...extra,
});
const order = (store, externalId) => sql((db) => db.prepare('SELECT * FROM "Order" WHERE integrationId = ? AND externalId = ?').get(store.id, String(externalId)));
const items = (id) => sql((db) => db.prepare('SELECT * FROM OrderItem WHERE orderId = ?').all(id));
const flags = (o) => JSON.parse(o.attention || '[]').map((f) => f.code).sort();
const activity = async (store) => (await admin.get(`/api/integrations/${store.id}/activity`)).data;
const product = (sku, stock) => admin.post('/api/products', { barcode: sku, sku, name: sku, purchasePrice: 1, sellingPrice: 100, stock });

test.before(async () => {
  mock = http.createServer(mockStore);
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${mock.address().port}`;
  server = await startServer(0, { WOO_API_BASE: url, SHOPIFY_API_BASE: url, STORE_SYNC_INTERVAL_MS: '100' });
  admin = client(server.base);
  await admin.post('/api/auth/register', { name: 'A', email: 'a@b.co', password: PW });
  await admin.post('/api/settings', { shopName: 'Shop', address1: '1 Road', currencyCode: 'INR' });
  for (const [sku, stock] of [['TEA', 50], ['VAR-1', 5], ['SHOP-1', 9]]) assert.strictEqual((await product(sku, stock)).status, 201);
  const made = await admin.post('/api/api-keys', { name: 'web', scopes: ['products:read', 'orders:write'], confirmPassword: PW });
  H = { authorization: `Bearer ${made.data.apiKey}` };
  woo = await addStore('woocommerce', { baseUrl: 'https://shop.example.com', consumerKey: 'ck', consumerSecret: 'cs' });
  shop = await addStore('shopify', { shopDomain: 'x.myshopify.com', accessToken: 't', locationId: '123' });
});
test.after(() => {
  server.stop();
  mock.close();
});

test('unsigned and wrongly signed webhooks are refused; the WooCommerce ping is accepted', async () => {
  assert.strictEqual((await hook(woo, 'order.created', wooOrder(1), { secret: 'wrong' })).status, 401);
  assert.strictEqual(order(woo, 1), undefined);
  const ping = await client(server.base).raw(`/api/webhooks/woocommerce/${woo.id}`, 'webhook_id=5', 'application/x-www-form-urlencoded');
  assert.strictEqual(ping.status, 200);
});

test('an imported order keeps the address, contact details and the amounts the store charged', async () => {
  const res = await hook(woo, 'order.created', wooOrder(100));
  assert.strictEqual(res.status, 200, JSON.stringify(res.data));
  const o = order(woo, 100);
  assert.deepStrictEqual([o.total, o.deliveryFee, o.paid, o.paymentRef, o.fulfilment, o.customerPhone], [230, 50, 1, 'txn-100', 'DELIVERY', '9876500000']);
  assert.strictEqual(JSON.parse(o.shippingAddress).line1, '12 Station Road');
  assert.strictEqual(items(o.id)[0].price, 90); // charged, not the catalogue's 100
  assert.strictEqual(JSON.parse(o.sourceTotals).discount, 20);
  const again = await hook(woo, 'order.created', wooOrder(100));
  assert.strictEqual(again.data.deduplicated, true);
  assert.strictEqual(sql((db) => db.prepare('SELECT COUNT(*) n FROM "Order" WHERE externalId = \'100\'').get().n), 1);
});

test('cash on delivery is unpaid even though WooCommerce calls it processing', async () => {
  await hook(woo, 'order.created', wooOrder(101, { payment_method: 'cod', date_paid_gmt: null }));
  assert.strictEqual(order(woo, 101).paid, 0);
});

test('later payment, cancellation and refund update the order; old deliveries are ignored', async () => {
  const base = { payment_method: 'bacs', status: 'on-hold', date_paid_gmt: null, transaction_id: '' };
  await hook(woo, 'order.created', wooOrder(102, base));
  await hook(woo, 'order.updated', wooOrder(102, { status: 'processing', date_modified_gmt: '2026-12-01T11:00:00' }));
  assert.strictEqual(order(woo, 102).paid, 1);
  const cancel = wooOrder(102, { status: 'cancelled', date_modified_gmt: '2026-12-01T12:00:00' });
  await hook(woo, 'order.updated', cancel);
  let o = order(woo, 102);
  assert.deepStrictEqual([o.status, o.refundStatus], ['CANCELLED', 'REQUIRED']);
  const stale = await hook(woo, 'order.updated', wooOrder(102, { ...base, date_modified_gmt: '2026-12-01T10:30:00' }));
  assert.strictEqual(stale.status, 202);
  assert.strictEqual(order(woo, 102).status, 'CANCELLED');
  await hook(woo, 'order.updated', wooOrder(102, { status: 'refunded', date_modified_gmt: '2026-12-01T13:00:00', refunds: [{ id: 9, total: '-230.00' }] }));
  o = order(woo, 102);
  assert.deepStrictEqual([o.refundStatus, flags(o)], ['REFUNDED', []]);
});

test('a cancellation that arrives before the order creates a cancelled order', async () => {
  await hook(woo, 'order.updated', wooOrder(103, { status: 'cancelled', date_paid_gmt: null, payment_method: 'cod', date_modified_gmt: '2026-12-01T12:00:00' }));
  await hook(woo, 'order.created', wooOrder(103));
  assert.strictEqual(order(woo, 103).status, 'CANCELLED');
});

test('unknown SKUs are visible, block hand-over, and can be matched later', async () => {
  const payload = wooOrder(104, { line_items: [{ sku: 'TEA', name: 'Tea', quantity: 1, total: '90.00' }, { sku: 'NEW-9', name: 'Mug', quantity: 2, total: '50.00' }] });
  const res = await hook(woo, 'order.created', payload);
  assert.match(res.data.review, /NEW-9/);
  const o = order(woo, 104);
  assert.deepStrictEqual(flags(o), ['UNMATCHED_SKU']);
  assert.strictEqual(items(o.id).length, 1);
  assert.strictEqual((await admin.post(`/api/orders/${o.id}/collect`, {})).status, 409);
  assert.strictEqual((await admin.post(`/api/orders/${o.id}/resolve`, { action: 'rematch' })).status, 409);
  await product('NEW-9', 4);
  const fixed = await admin.post(`/api/orders/${o.id}/resolve`, { action: 'rematch' });
  assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.data));
  assert.deepStrictEqual([fixed.data.unmatched, fixed.data.attention, fixed.data.items.length], [[], [], 2]);
  assert.strictEqual(fixed.data.items.find((i) => i.quantity === 2).price, 25);
  assert.strictEqual((await admin.post(`/api/orders/${o.id}/collect`, {})).status, 200);
});

test('an order with no known SKU is kept for review, and one over stock is kept and flagged', async () => {
  await hook(woo, 'order.created', wooOrder(105, { line_items: [{ sku: 'NOPE', name: 'x', quantity: 1, total: '1.00' }] }));
  assert.deepStrictEqual(flags(order(woo, 105)), ['UNMATCHED_SKU']);
  await hook(woo, 'order.created', wooOrder(106, { line_items: [{ sku: 'TEA', name: 'Tea', quantity: 999, total: '1.00' }] }));
  assert.deepStrictEqual(flags(order(woo, 106)), ['STOCK_SHORT']);
  await admin.patch(`/api/orders/${order(woo, 106).id}/status`, { status: 'CANCELLED' });
});

test('a failed webhook is recorded and can be run again', async () => {
  const bad = await hook(woo, 'order.created', wooOrder(107, { line_items: [{ sku: 'TEA', quantity: 0, total: '1' }] }));
  assert.strictEqual(bad.status, 400);
  const failed = (await activity(woo)).events.find((e) => e.outcome === 'FAILED' && e.externalId === '107');
  assert.match(failed.detail, /invalid quantity/);
  assert.strictEqual(failed.canRetry, true);
  assert.strictEqual((await admin.post(`/api/integrations/${woo.id}/events/${failed.id}/retry`, {})).status, 400);
});

const shopOrder = (id, extra = {}) => ({
  id, updated_at: '2026-12-01T10:00:00Z', financial_status: 'pending', currency: 'INR', taxes_included: true, total_price: '180.00', total_tax: '0.00',
  shipping_address: { name: 'Ravi', address1: '3 Hill Cart Road', city: 'Siliguri', zip: '734001', phone: '9000000000' },
  shipping_lines: [{ title: 'Standard', code: 'Standard', price: '0.00' }],
  line_items: [{ sku: 'SHOP-1', title: 'Shop thing', quantity: 2, price: '90.00', discount_allocations: [], tax_lines: [] }],
  ...extra,
});

test('Shopify: paid, refund and cancel topics move the same order forward', async () => {
  await hook(shop, 'orders/create', shopOrder(500));
  assert.strictEqual(order(shop, 500).paid, 0);
  await hook(shop, 'orders/paid', shopOrder(500, { financial_status: 'paid', updated_at: '2026-12-01T10:05:00Z' }));
  assert.strictEqual(order(shop, 500).paid, 1);
  const refund = { id: 77, order_id: 500, transactions: [{ kind: 'refund', status: 'success', amount: '90.00' }] };
  await hook(shop, 'refunds/create', refund);
  await hook(shop, 'refunds/create', refund);
  let o = order(shop, 500);
  assert.deepStrictEqual([o.refundStatus, JSON.parse(o.sourceTotals).refunds['77']], ['PARTIAL', 90]);
  await hook(shop, 'orders/cancelled', shopOrder(500, { financial_status: 'partially_refunded', cancelled_at: '2026-12-01T11:00:00Z', updated_at: '2026-12-01T11:00:00Z' }));
  o = order(shop, 500);
  assert.deepStrictEqual([o.status, o.refundStatus], ['CANCELLED', 'REQUIRED']);
});

test('stock pushed to stores is what can still be sold, and variations use their own endpoint', async () => {
  const p = (await admin.get('/api/products/scan/VAR-1')).data.product;
  calls.length = 0;
  const made = await client(server.base).post('/api/external/orders', { externalId: 'w1', items: [{ sku: 'VAR-1', quantity: 2 }] }, H);
  assert.strictEqual(made.status, 201);
  await until(() => calls.find((c) => c.method === 'PUT' && c.url === '/wp-json/wc/v3/products/7/variations/22' && c.body.stock_quantity === 3));
  const set = await until(() => calls.find((c) => c.body?.query?.includes('inventorySetQuantities') && c.body.variables.input.quantities[0].inventoryItemId.endsWith('VAR-1')));
  assert.match(set.body.query, /@idempotent/);
  assert.deepStrictEqual(set.body.variables.input.quantities[0], { inventoryItemId: 'gid://shopify/InventoryItem/VAR-1', locationId: 'gid://shopify/Location/123', quantity: 3, changeFromQuantity: null });
  assert.ok(p.id);
});

test('a store outage keeps the push queued, survives a restart of the worker, then sends the latest value', async () => {
  await until(async () => (await activity(woo)).pending === 0);
  behaviour.wooStatus = 503;
  const p = (await admin.get('/api/products/scan/TEA')).data.product;
  await admin.put(`/api/products/${p.id}`, { stock: 40 });
  const failure = await until(async () => (await activity(woo)).failures.find((f) => f.what === 'TEA'));
  assert.deepStrictEqual([failure.gaveUp, failure.attempts >= 1], [false, true]);
  assert.match(failure.error, /503/);
  await admin.put(`/api/products/${p.id}`, { stock: 33 });
  // The job is a database row, so it is there for the next process too.
  assert.strictEqual(sql((db) => db.prepare("SELECT COUNT(*) n FROM SyncJob WHERE integrationId = ? AND kind = 'STOCK' AND ref = ?").get(woo.id, String(p.id)).n), 1);
  behaviour.wooStatus = 200;
  calls.length = 0;
  await admin.post(`/api/integrations/${woo.id}/retry`, {});
  await until(async () => (await activity(woo)).pending === 0);
  const held = sql((db) => db.prepare("SELECT COALESCE(SUM(oi.quantity),0) n FROM OrderItem oi JOIN \"Order\" o ON o.id=oi.orderId WHERE oi.productId=? AND o.status IN ('NEW','PACKING','READY')").get(p.id).n);
  const sent = calls.filter((c) => c.method === 'PUT' && c.url === '/wp-json/wc/v3/products/11').pop();
  assert.strictEqual(sent.body.stock_quantity, 33 - held);
});

test('GraphQL errors and userErrors are surfaced, not treated as success', async () => {
  await until(async () => (await activity(shop)).pending === 0);
  behaviour.userError = 'Location not stocked';
  await admin.post(`/api/integrations/${shop.id}/resync`, {});
  const failed = await until(async () => (await activity(shop)).failures.find((f) => f.gaveUp));
  assert.match(failed.error, /Location not stocked/);
  behaviour.userError = null;
  behaviour.graphqlError = 'Access denied';
  await admin.post(`/api/integrations/${shop.id}/retry`, {});
  await until(async () => (await activity(shop)).failures.some((f) => /Access denied/.test(f.error)));
  behaviour.graphqlError = null;
  await admin.post(`/api/integrations/${shop.id}/retry`, {});
  await until(async () => (await activity(shop)).failures.length === 0);
});

test('status changes are pushed, and a store-side change is not echoed back', async () => {
  await hook(woo, 'order.created', wooOrder(200, { payment_method: 'cod', date_paid_gmt: null }));
  calls.length = 0;
  await admin.patch(`/api/orders/${order(woo, 200).id}/status`, { status: 'PACKING' });
  await until(() => calls.find((c) => c.url === '/wp-json/wc/v3/orders/200/notes'));
  // Unpaid: setting "processing" would tell WooCommerce it was paid.
  assert.ok(!calls.some((c) => c.method === 'PUT' && c.url === '/wp-json/wc/v3/orders/200'));
  calls.length = 0;
  await hook(woo, 'order.updated', wooOrder(200, { status: 'cancelled', payment_method: 'cod', date_paid_gmt: null, date_modified_gmt: '2026-12-02T10:00:00' }));
  await until(async () => (await activity(woo)).pending === 0);
  assert.ok(!calls.some((c) => c.url.startsWith('/wp-json/wc/v3/orders/')));
});
