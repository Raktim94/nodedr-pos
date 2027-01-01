// Selling the same stock online and at the till: reservations, races, hand-over.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { startServer, client } = require('./helpers');

let server, admin, H;
const PW = 'password123';
const api = () => client(server.base);
const sql = (run) => {
  const db = new Database(server.dbPath);
  db.pragma('busy_timeout = 5000');
  try {
    return run(db);
  } finally {
    db.close();
  }
};
const until = async (fn, ms = 45000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('timed out');
};
let seq = 0;
async function product(stock, extra = {}) {
  const sku = `P${++seq}`;
  const res = await admin.post('/api/products', { barcode: sku, sku, name: `Item ${sku}`, purchasePrice: 5, sellingPrice: 100, stock, ...extra });
  assert.strictEqual(res.status, 201, JSON.stringify(res.data));
  return res.data;
}
const stockOf = (p) => sql((db) => db.prepare('SELECT stock FROM Product WHERE id = ?').get(p.id).stock);
const online = async (p, quantity, extra = {}) => api().post('/api/external/orders', { externalId: `web-${++seq}`, items: [{ sku: p.sku, quantity }], ...extra }, H);
const sell = (p, quantity, extra = {}) => admin.post('/api/invoices', { items: [{ productId: p.id, quantity }], paymentMethod: 'UPI', ...extra });
const view = async (p) => (await api().get(`/api/external/products/${p.sku}`, H)).data;
const collect = (order, body = {}) => admin.post(`/api/orders/${order.id}/collect`, body);
const invoicesFor = (p) => sql((db) => db.prepare('SELECT COUNT(*) n FROM InvoiceItem WHERE productId = ?').get(p.id).n);

test.before(async () => {
  server = await startServer(0);
  admin = api();
  await admin.post('/api/auth/register', { name: 'A', email: 'a@b.co', password: PW });
  const set = await admin.post('/api/settings', { shopName: 'Shop', address1: '1 Road', currencyCode: 'INR' });
  assert.strictEqual(set.status, 201, JSON.stringify(set.data));
  const made = await admin.post('/api/api-keys', { name: 'web', scopes: ['products:read', 'stock:write', 'bills:write', 'orders:write'], confirmPassword: PW });
  assert.strictEqual(made.status, 201, JSON.stringify(made.data));
  H = { authorization: `Bearer ${made.data.apiKey}` };
});
test.after(() => server.stop());

test('stock held by an online order cannot be sold at the till, by the bills API or by a stock delta', async () => {
  const p = await product(5);
  assert.strictEqual((await online(p, 3)).status, 201);
  const till = await sell(p, 3);
  assert.strictEqual(till.status, 409, JSON.stringify(till.data));
  assert.match(till.data.error, /3 held for online orders/);
  const bill = await api().post('/api/external/bills', { externalRef: 'b1', items: [{ sku: p.sku, quantity: 3 }] }, H);
  assert.strictEqual(bill.status, 409);
  const delta = await api().patch(`/api/external/products/${p.sku}/stock`, { delta: -3 }, H);
  assert.strictEqual(delta.status, 409, JSON.stringify(delta.data));
  assert.strictEqual(stockOf(p), 5);
  assert.deepStrictEqual([(await view(p)).stock, (await view(p)).available], [5, 2]);
  assert.strictEqual((await sell(p, 2)).status, 201);
  // A stock count records what is physically there, whatever is held.
  assert.strictEqual((await api().patch(`/api/external/products/${p.sku}/stock`, { set: 1 }, H)).status, 200);
  assert.strictEqual((await view(p)).available, 0);
});

test('the same product on two lines and fractional quantities are added up', async () => {
  const p = await product(1);
  assert.strictEqual((await online(p, 0.4)).status, 201);
  const twice = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 0.4 }, { productId: p.id, quantity: 0.3 }], paymentMethod: 'UPI' });
  assert.strictEqual(twice.status, 409, JSON.stringify(twice.data));
  const ok = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 0.4 }, { productId: p.id, quantity: 0.2 }], paymentMethod: 'UPI' });
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.data));
});

test('simultaneous online orders and till sales never promise more than exists', async () => {
  const p = await product(10);
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? sell(p, 1) : online(p, 1))));
  const won = results.filter((r) => r.status === 201).length;
  assert.strictEqual(won, 10, results.map((r) => r.status).join(','));
  assert.strictEqual(results.filter((r) => r.status === 409).length, 20);
  const held = sql((db) => db.prepare("SELECT COALESCE(SUM(oi.quantity),0) n FROM OrderItem oi JOIN \"Order\" o ON o.id = oi.orderId WHERE oi.productId = ? AND o.status = 'NEW'").get(p.id).n);
  assert.strictEqual(stockOf(p) - held, 0);
});

test('cancelling and expiring free the stock; a cancelled paid order asks for a refund', async () => {
  const p = await product(2);
  const a = (await online(p, 2)).data.order;
  assert.strictEqual((await sell(p, 1)).status, 409);
  assert.strictEqual((await admin.patch(`/api/orders/${a.id}/status`, { status: 'CANCELLED' })).status, 200);
  assert.strictEqual((await view(p)).available, 2);

  const b = (await online(p, 2, { holdMinutes: 1 })).data.order;
  sql((db) => db.prepare('UPDATE "Order" SET holdExpiresAt = ? WHERE id = ?').run('2020-01-01T00:00:00.000+00:00', b.id));
  await until(async () => (await view(p)).available === 2);
  const late = await api().post(`/api/external/orders/${b.externalId}/payment`, { paymentRef: 'late-1' }, H);
  assert.strictEqual(late.status, 409);
  const after = (await api().get(`/api/external/orders/${b.externalId}`, H)).data;
  assert.deepStrictEqual([after.status, after.refundStatus, after.paymentRef], ['CANCELLED', 'REQUIRED', 'late-1']);

  const c = (await online(p, 1, { paid: true, paymentRef: 'pay-c' })).data.order;
  const cancelled = (await admin.patch(`/api/orders/${c.id}/status`, { status: 'CANCELLED' })).data;
  assert.strictEqual(cancelled.refundStatus, 'REQUIRED');
  // "Refunded" is only recorded with the provider's reference.
  assert.strictEqual((await admin.post(`/api/orders/${c.id}/resolve`, { action: 'refunded' })).status, 400);
  const done = await admin.post(`/api/orders/${c.id}/resolve`, { action: 'refunded', reference: 'rfnd_1' });
  assert.deepStrictEqual([done.data.refundStatus, done.data.attention.length], ['REFUNDED', 0]);
});

test('a payment reference settles one order, and must cover it', async () => {
  const p = await product(5);
  const a = (await online(p, 1)).data.order;
  const b = (await online(p, 1)).data.order;
  const pay = (o, body) => api().post(`/api/external/orders/${o.externalId}/payment`, body, H);
  assert.strictEqual((await pay(a, { paymentRef: 'x', amount: 1 })).status, 409);
  assert.strictEqual((await pay(a, { paymentRef: 'x', amount: 100 })).status, 200);
  assert.strictEqual((await pay(a, { paymentRef: 'x' })).status, 200);
  assert.strictEqual((await pay(b, { paymentRef: 'x' })).status, 409);
});

test('hand-over bills the quoted price once, even when two tills press at the same moment', async () => {
  const p = await product(2);
  const order = (await online(p, 2)).data.order;
  sql((db) => db.prepare('UPDATE Product SET sellingPrice = 500 WHERE id = ?').run(p.id));
  const both = await Promise.all([collect(order, { paymentMethod: 'UPI' }), collect(order, { paymentMethod: 'UPI' })]);
  assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.data)));
  assert.strictEqual(both.find((r) => r.status === 200).data.invoice.totalAmount, 200);
  assert.deepStrictEqual([stockOf(p), invoicesFor(p)], [0, 1]);
});

test('a failed hand-over leaves the order open and nothing moved', async () => {
  const p = await product(2);
  const order = (await online(p, 2)).data.order;
  // Cash short with no customer phone: checkout refuses after the claim.
  const short = await collect(order, { paymentMethod: 'CASH', amountPaid: 1 });
  assert.strictEqual(short.status, 400, JSON.stringify(short.data));
  assert.deepStrictEqual([stockOf(p), invoicesFor(p)], [2, 0]);
  assert.strictEqual(sql((db) => db.prepare('SELECT status FROM "Order" WHERE id = ?').get(order.id).status), 'NEW');
  assert.strictEqual((await collect(order, { paymentMethod: 'UPI' })).status, 200);
  assert.strictEqual((await admin.patch(`/api/orders/${order.id}/status`, { status: 'CANCELLED' })).status, 409);
});

test('handing over one order does not free what another order holds', async () => {
  const p = await product(3);
  const a = (await online(p, 2, { paid: true, paymentRef: 'a1' })).data.order;
  const b = (await online(p, 1, { paid: true, paymentRef: 'a2' })).data.order;
  sql((db) => db.prepare('UPDATE Product SET stock = 2 WHERE id = ?').run(p.id)); // one went missing
  // Two left, three promised: the till does not pick who loses, a person does.
  const res = await collect(a);
  assert.strictEqual(res.status, 409, JSON.stringify(res.data));
  assert.strictEqual((await collect(b)).status, 409);
  await admin.patch(`/api/orders/${b.id}/status`, { status: 'CANCELLED' });
  assert.strictEqual((await collect(a)).status, 200);
  assert.strictEqual(stockOf(p), 0);
});

test('serial-tracked goods leaving without a POS bill still record their serial', async () => {
  await admin.put('/api/settings', { serialTracking: true, confirmPassword: PW });
  const p = await product(1, { trackSerial: true, warrantyMonths: 12 });
  const order = (await online(p, 1, { paid: true, paymentRef: 's1' })).data.order;
  assert.strictEqual(sql((db) => db.prepare('SELECT serialTracking FROM ShopSettings').get().serialTracking), 1);
  assert.strictEqual((await collect(order)).status, 400);
  assert.strictEqual(stockOf(p), 1);
  const ok = await collect(order, { serials: { [p.id]: ['SN-0001'] } });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
  assert.strictEqual(sql((db) => db.prepare("SELECT status FROM SerialUnit WHERE serial = 'SN-0001'").get().status), 'SOLD');
});

test('the pickup-code lookup finds open orders only', async () => {
  const p = await product(1);
  const order = (await online(p, 1)).data.order;
  assert.strictEqual((await admin.get(`/api/orders/by-code/${order.pickupCode}`)).status, 200);
  await admin.patch(`/api/orders/${order.id}/status`, { status: 'CANCELLED' });
  assert.strictEqual((await admin.get(`/api/orders/by-code/${order.pickupCode}`)).status, 404);
});
