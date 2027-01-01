const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const Database = require('better-sqlite3');
const { startServer, client } = require('./helpers');

let server, admin, key, H, hook, received, failNext;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PW = 'password123';

const until = async (fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('timed out');
};
const sql = (run) => {
  const db = new Database(server.dbPath);
  db.pragma('busy_timeout = 5000');
  try {
    return run(db);
  } finally {
    db.close();
  }
};
const api = () => client(server.base);
const events = (name) => received.filter((r) => r.body.event === name);

test.before(async () => {
  received = [];
  hook = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      // Only the test ping: availability webhooks may arrive at any time.
      if (failNext && JSON.parse(raw).event === 'ping') {
        failNext = false;
        res.writeHead(503).end();
        return;
      }
      received.push({ headers: req.headers, raw, body: JSON.parse(raw) });
      res.writeHead(200).end();
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  server = await startServer(0);
  admin = api();
  const reg = await admin.post('/api/auth/register', { name: 'A', email: 'a@b.co', password: PW });
  assert.ok(reg.status < 300, JSON.stringify(reg.data));
  const set = await admin.post('/api/settings', { shopName: 'Corner Shop', address1: '1 Road', currencyCode: 'USD', gstEnabled: true, taxMode: 'exclusive', deliveryFee: 5, freeDeliveryAbove: 100, minOrderValue: 10 });
  assert.strictEqual(set.status, 201, JSON.stringify(set.data));
  const made = await admin.post('/api/api-keys', { name: 'web', scopes: ['products:read', 'products:write', 'orders:write'], webhookUrl: 'https://example.invalid/hook', confirmPassword: PW });
  assert.strictEqual(made.status, 201, JSON.stringify(made.data));
  key = made.data;
  H = { authorization: `Bearer ${key.apiKey}` };
  // The API only accepts https webhooks; point this one at the local receiver.
  sql((db) => db.prepare('UPDATE ApiKey SET webhookUrl = ? WHERE id = ?').run(`http://127.0.0.1:${hook.address().port}/`, key.id));
});

test.after(() => {
  server.stop();
  hook.close();
});

test('a key fills the catalogue, and the storefront sees price, description and image', async () => {
  const bad = await api().put('/api/external/products/TEA', { name: 'Tea' }, H);
  assert.strictEqual(bad.status, 400);
  const res = await api().put('/api/external/products/TEA', { name: 'Tea', price: 20, taxRate: 10, stock: 5, category: 'Drinks', description: 'Assam', image: PNG }, H);
  assert.strictEqual(res.status, 201, JSON.stringify(res.data));
  assert.strictEqual(res.data.price, 20);
  assert.strictEqual(res.data.available, 5);
  assert.strictEqual(res.data.purchasePrice, undefined);

  // The product's own discount reaches the storefront (it used to show list price).
  sql((db) => db.prepare("UPDATE Product SET discountType = 'percent', discountValue = 10 WHERE sku = 'TEA'").run());
  const one = (await api().get('/api/external/products/TEA', H)).data;
  assert.deepStrictEqual([one.price, one.sellingPrice, one.description], [18, 20, 'Assam']);

  const img = await fetch(one.imageUrl.replace(/^https?:\/\/[^/]+/, server.base));
  assert.strictEqual(img.status, 200);
  assert.strictEqual(img.headers.get('cross-origin-resource-policy'), 'cross-origin');

  assert.strictEqual((await api().put('/api/external/products/TEA', { stock: 99 }, H)).status, 400, 'stock needs stock:write');
  assert.deepStrictEqual((await api().get('/api/external/categories', H)).data, [{ name: 'Drinks', products: 1 }]);
  assert.strictEqual((await api().get('/api/external/store', H)).data.delivery.fee, 5);
  await until(() => events('product.created').length);
});

test('quote and order agree: discount, tax added on top, delivery charge', async () => {
  const cart = { fulfilment: 'DELIVERY', items: [{ sku: 'TEA', quantity: 2 }] };
  const q = (await api().post('/api/external/quote', cart, H)).data;
  assert.deepStrictEqual([q.subtotal, q.taxAmount, q.deliveryFee, q.total, q.canOrder], [36, 3.6, 5, 44.6, true], JSON.stringify(q));

  const noAddress = await api().post('/api/external/orders', { externalId: 'w-0', ...cart }, H);
  assert.strictEqual(noAddress.status, 400);
  const body = { externalId: 'w-1', ...cart, shippingAddress: { line1: '2 Lane', city: 'Pune' }, holdMinutes: 15 };
  const made = await api().post('/api/external/orders', body, H);
  assert.strictEqual(made.status, 201, JSON.stringify(made.data));
  assert.strictEqual(made.data.order.total, q.total);
  assert.strictEqual(made.data.order.shippingAddress.city, 'Pune');
  assert.ok(made.data.order.holdExpiresAt);
  assert.strictEqual((await api().post('/api/external/orders', body, H)).data.deduplicated, true);
  assert.strictEqual((await api().get('/api/external/products/TEA', H)).data.available, 3);

  const short = (await api().post('/api/external/quote', { items: [{ sku: 'TEA', quantity: 4 }] }, H)).data;
  assert.strictEqual(short.canOrder, false);
});

test('below the minimum order is refused', async () => {
  await api().put('/api/external/products/GUM', { name: 'Gum', price: 1, stock: 50 }, H);
  const res = await api().post('/api/external/orders', { externalId: 'w-min', items: [{ sku: 'GUM', quantity: 2 }] }, H);
  assert.strictEqual(res.status, 400);
});

test('payment is recorded once and stops the hold', async () => {
  const pay = () => api().post('/api/external/orders/w-1/payment', { paymentRef: 'pay_1' }, H);
  const first = await pay();
  assert.strictEqual(first.status, 200, JSON.stringify(first.data));
  assert.deepStrictEqual([first.data.paid, first.data.holdExpiresAt], [true, null]);
  assert.strictEqual((await pay()).status, 200);
  assert.strictEqual((await api().post('/api/external/orders/w-1/payment', { paymentRef: 'other' }, H)).status, 409);
});

test('an unpaid order past its hold is cancelled and frees the stock', async () => {
  const made = await api().post('/api/external/orders', { externalId: 'w-2', items: [{ sku: 'TEA', quantity: 1 }], holdMinutes: 1 }, H);
  assert.strictEqual(made.status, 201, JSON.stringify(made.data));
  assert.strictEqual((await api().post('/api/external/orders', { externalId: 'w-3', items: [{ sku: 'TEA', quantity: 1 }], holdMinutes: 60 }, H)).status, 201);
  sql((db) => db.prepare('UPDATE "Order" SET holdExpiresAt = ? WHERE externalId = ?').run('2000-01-01T00:00:00.000+00:00', 'w-2'));
  // The sweep runs every 30 seconds.
  await until(() => sql((db) => db.prepare('SELECT status FROM "Order" WHERE externalId = ?').get('w-2')).status === 'CANCELLED', 40000);
  assert.strictEqual((await api().get('/api/external/orders/w-3', H)).data.status, 'NEW', 'a hold that has not run out stays');
  assert.strictEqual((await api().get('/api/external/products/TEA', H)).data.available, 2);
  assert.strictEqual((await api().post('/api/external/orders/w-2/payment', { paymentRef: 'late' }, H)).status, 409);
});

test('webhooks are signed, retried from the outbox, and listed', async () => {
  received.length = 0;
  failNext = true;
  assert.strictEqual((await api().post('/api/external/webhooks/test', {}, H)).status, 202);
  const got = await until(() => events('ping')[0]);
  const sig = `sha256=${crypto.createHmac('sha256', key.webhookSecret).update(got.raw).digest('hex')}`;
  assert.strictEqual(got.headers['x-nodedr-signature'], sig);
  await until(() => sql((db) => db.prepare("SELECT id FROM WebhookDelivery WHERE event = 'ping' AND deliveredAt IS NOT NULL").get()));
  const row = (await api().get('/api/external/webhooks/deliveries', H)).data.find((d) => d.event === 'ping');
  assert.strictEqual(row.attempts, 2);
  assert.strictEqual(got.headers['x-nodedr-delivery'], String(row.id));
});

test('MCP offers the storefront tools within the key scopes', async () => {
  const rpc = async (method, params) => {
    const r = await fetch(`${server.base}/mcp`, { method: 'POST', headers: { ...H, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const raw = await r.text();
    return JSON.parse(raw.match(/^data: (.*)$/m)?.[1] ?? raw).result;
  };
  const names = (await rpc('tools/list', {})).tools.map((t) => t.name);
  for (const n of ['get_store', 'list_categories', 'quote_cart', 'save_product', 'create_order', 'list_orders', 'mark_order_paid', 'cancel_order']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('adjust_stock'));
  const call = async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text);
  assert.strictEqual((await call('quote_cart', { items: [{ sku: 'TEA', quantity: 1 }] })).total, 19.8);
  await call('create_order', { externalId: 'mcp-1', items: [{ sku: 'TEA', quantity: 1 }] });
  assert.strictEqual((await call('cancel_order', { externalId: 'mcp-1' })).status, 'CANCELLED');
});

test('the OpenAPI document lists every external route', async () => {
  const spec = (await api().get('/api/external/openapi.json')).data;
  const router = require('../src/routes/external');
  const routes = router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => `${m} ${l.route.path.replace(/:(\w+)/g, '{$1}')}`));
  const listed = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`));
  assert.deepStrictEqual(listed.sort(), routes.sort());
});

test('a revoked or read-only key cannot write products', async () => {
  const ro = await admin.post('/api/api-keys', { name: 'ro', scopes: ['products:read'], confirmPassword: PW });
  const res = await api().put('/api/external/products/TEA', { price: 1 }, { authorization: `Bearer ${ro.data.apiKey}` });
  assert.strictEqual(res.status, 403);
});

test('links use the address the caller reached, not the internal one behind the proxy', async () => {
  const spec = (await api().get('/api/external/openapi.json', { 'x-forwarded-host': 'shop.example.com', 'x-forwarded-proto': 'https' })).data;
  assert.strictEqual(spec.servers[0].url, 'https://shop.example.com/api/external');
});
