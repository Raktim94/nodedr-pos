const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, client } = require('./helpers');

const PW = 'correct-horse-battery';
let srv;
let admin;
let rice;

before(async () => {
  srv = await startServer(0, {
    TZ: 'UTC',
    NODEDR_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'fix-')),
    NODE_OPTIONS: `--require ${path.join(__dirname, 'fixtures/fakeStripe.js')}`,
  });
  admin = client(srv.base);
  await admin.post('/api/auth/register', { name: 'Owner', email: 'o@example.com', password: PW });
  await admin.post('/api/settings', { shopName: 'Shop', address1: '1 Main St' });
  rice = (await admin.post('/api/products', { barcode: 'R', name: 'Rice', purchasePrice: 1, sellingPrice: 100, stock: 100 })).data;
});
after(() => srv?.stop());

const sell = (extra) => admin.post('/api/invoices', { items: [{ productId: rice.id, quantity: 1 }], ...extra });

test('a card charge for the bill alone cannot also clear an old due', async () => {
  const cfg = await admin.put('/api/payments/terminal-config', { provider: 'stripe', secret: 'sk_test_x', readerId: 'tmr_1', confirmPassword: PW });
  assert.equal(cfg.status, 200, JSON.stringify(cfg.data));
  const who = { customerName: 'A', customerPhone: '999' };
  assert.equal((await sell({ ...who, paymentMethod: 'CASH', amountPaid: 0 })).status, 201);
  const short = await sell({ ...who, paymentMethod: 'CARD', duePaid: 100, terminalPaymentId: 'pi_10000_a' });
  assert.equal(short.status, 402, JSON.stringify(short.data));
  assert.match(short.data.error, /old due/);
  assert.equal((await admin.get('/api/customers/phone/999')).data.totalDue, 100);
  const full = await sell({ ...who, paymentMethod: 'CARD', duePaid: 100, terminalPaymentId: 'pi_20000_b' });
  assert.equal(full.status, 201, JSON.stringify(full.data));
  assert.equal((await admin.get('/api/customers/phone/999')).data.totalDue, 0);
});

test('a sale that is returned leaves best sellers and payment mix unchanged', async () => {
  const figures = async () => {
    const { data } = await admin.get('/api/invoices/analytics');
    return { top: data.topProducts, upi: data.paymentMethods.find((m) => m.method === 'UPI') ?? null };
  };
  const before = await figures();
  const sale = (await sell({ paymentMethod: 'UPI' })).data;
  assert.equal((await figures()).upi.revenue, 100);
  const bill = (await admin.get(`/api/invoices/${sale.id}`)).data;
  const back = await admin.post('/api/returns', { invoiceId: sale.id, items: [{ invoiceItemId: bill.items[0].id, quantity: 1 }], refundMethod: 'UPI', confirmPassword: PW });
  assert.ok(back.status < 300, JSON.stringify(back.data));
  assert.deepEqual(await figures(), before);
});

test('the shop time zone moves the calendar without restarting', async () => {
  assert.deepEqual((await admin.get('/api/settings/timezone')).data, { timeZone: 'UTC', chosen: false });
  assert.equal((await admin.put('/api/settings/timezone', { timeZone: 'Mars/Olympus' })).status, 400);
  assert.equal((await client(srv.base).get('/api/settings/timezone')).status, 401);
  const sale = (await sell({ paymentMethod: 'UPI' })).data;
  const stamp = async () => {
    const csv = String((await admin.get('/api/invoices/export.csv')).data);
    return csv.split('\n').find((l) => l.includes(sale.invoiceNumber));
  };
  const inZone = (timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(sale.createdAt));
  assert.ok((await stamp()).includes(inZone('UTC')));
  const set = await admin.put('/api/settings/timezone', { timeZone: 'Asia/Kolkata' });
  assert.deepEqual(set.data, { timeZone: 'Asia/Kolkata', chosen: true });
  assert.ok((await stamp()).includes(inZone('Asia/Kolkata')), await stamp());
});
