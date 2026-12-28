// Regression tests for returns, drawer, reports, export, retries and rights
// (issues #50-#54, #56, #57).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client } = require('./helpers');

let srv;
let admin;
let product;
const PW = 'correct-horse-battery';

test.before(async () => {
  srv = await startServer(4178);
  admin = client(srv.base);
  await admin.post('/api/auth/register', { name: 'Owner', email: 'o@example.com', password: PW });
  await admin.post('/api/auth/login', { email: 'o@example.com', password: PW });
  await admin.post('/api/settings', { shopName: 'Test Shop', address1: '1 Main St', loyaltyEnabled: true, pointsPerUnit: 0, pointValue: 1 });
  product = (await admin.post('/api/products', { barcode: 'A1', name: 'Item', purchasePrice: 40, sellingPrice: 100, taxRate: 0, stock: 100 })).data;
});
test.after(() => srv?.stop());

const sell = async (extra) => {
  const r = await admin.post('/api/invoices', { items: [{ productId: product.id, quantity: 1 }], paymentMethod: 'CASH', amountPaid: 100, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
};
const giveBack = async (invoice, refundMethod = 'CASH') => {
  const r = await admin.post('/api/returns', { invoiceId: invoice.id, items: [{ invoiceItemId: invoice.items[0].id, quantity: 1 }], refundMethod, confirmPassword: PW });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
};
const customer = async (phone) => (await admin.get('/api/customers')).data.find((c) => c.phone === phone);
const overview = async () => (await admin.get('/api/reports/overview')).data.totals;

test('returns: unpaid balance is cancelled before cash is paid, and reaches drawer and reports', async () => {
  await admin.post('/api/shifts/open', { openingFloat: 0 });
  const who = { customerName: 'Due', customerPhone: '900' };
  const unpaid = await sell({ ...who, amountPaid: 0 });
  const r = await giveBack(unpaid);
  assert.equal(r.dueAdjusted, 100);
  assert.equal((await customer('900')).totalDue, 0);

  const paid = await sell();
  await giveBack(paid);
  const shift = (await admin.get('/api/shifts/current')).data;
  assert.equal(shift.cashRefunds, 100, 'only the paid bill gave cash back');
  assert.equal(shift.expectedCash, 0);

  const t = await overview();
  assert.equal(t.returns, 200);
  assert.equal(t.revenue, 0);
  assert.equal(t.netSales, 0);
  assert.equal(t.cost, 0);
});

test('returns: points never come back as cash, and the points are restored', async () => {
  await sell({ customerName: 'Pts', customerPhone: '901' });
  // Earn nothing, so give the points through a store-rate change.
  await admin.put('/api/settings', { pointsPerUnit: 1, confirmPassword: PW });
  await sell({ customerName: 'Pts', customerPhone: '901' });
  await admin.put('/api/settings', { pointsPerUnit: 0, confirmPassword: PW });
  assert.equal((await customer('901')).loyaltyPoints, 100);

  const bill = await sell({ customerName: 'Pts', customerPhone: '901', pointsRedeemed: 100, amountPaid: 0 });
  assert.equal(bill.totalAmount, 0);
  const r = await giveBack(bill);
  assert.equal(r.totalRefund, 0);
  assert.equal((await customer('901')).loyaltyPoints, 100);
});

test('returns on a new bill cannot turn an unpaid bill into cash', async () => {
  const who = { customerName: 'Swap', customerPhone: '902' };
  const unpaid = await sell({ ...who, amountPaid: 0 });
  const next = await admin.post('/api/invoices', {
    ...who, paymentMethod: 'CASH', items: [], confirmPassword: PW,
    returns: [{ invoiceId: unpaid.id, items: [{ invoiceItemId: unpaid.items[0].id, quantity: 1 }] }],
  });
  assert.equal(next.status, 201, JSON.stringify(next.data));
  assert.equal(next.data.refundValue, 0);
  assert.equal((await customer('902')).totalDue, 0);
});

test('due collected outside a bill is in the drawer only when paid in cash', async () => {
  const who = { customerName: 'Pay', customerPhone: '903' };
  await sell({ ...who, amountPaid: 0 });
  const before = (await admin.get('/api/shifts/current')).data.expectedCash;
  const { id } = await customer('903');
  await admin.post(`/api/customers/${id}/settle-due`, { amount: 30 });
  await admin.post(`/api/customers/${id}/settle-due`, { amount: 20, method: 'UPI' });
  assert.equal((await admin.get('/api/shifts/current')).data.expectedCash, before + 30);
});

test('a repeated checkout request returns the same bill', async () => {
  const body = { items: [{ productId: product.id, quantity: 1 }], paymentMethod: 'UPI', clientRef: 'till-1-abcdef' };
  const [a, b] = await Promise.all([admin.post('/api/invoices', body), admin.post('/api/invoices', body)]);
  assert.equal(a.data.id, b.data.id);
});

test('CSV export includes the whole end date', async () => {
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const csv = (await admin.get(`/api/invoices/export.csv?from=${day}&to=${day}`)).data.toString();
  assert.ok(csv.split('\r\n').length > 1, csv);
  const stamp = csv.split('\r\n')[1].split(',')[1].replace(/"/g, '');
  assert.ok(stamp.startsWith(`${day} `), `export time is in shop time, got ${stamp}`);
});

test('a cashier without the reports right cannot read sales totals or export them', async () => {
  const made = await admin.post('/api/auth/users', { name: 'C', email: 'c@example.com', password: PW, role: 'cashier', permissions: [], confirmPassword: PW });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const cashier = client(srv.base);
  await cashier.post('/api/auth/login', { email: 'c@example.com', password: PW });
  for (const path of ['export.csv', 'summary', 'analytics']) {
    assert.equal((await cashier.get(`/api/invoices/${path}`)).status, 403, path);
  }
  assert.equal((await cashier.get('/api/invoices')).status, 200, 'the till still needs to look bills up');
});
