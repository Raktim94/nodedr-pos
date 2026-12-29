const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, client } = require('./helpers');
const { taxLines } = require('../src/lib/tax');
const { setCurrency } = require('../src/lib/money');

const PW = 'correct-horse-battery';
const c = (name, rate, compound) => ({ name, rate, compound });
const rows = (out) => out.map((l) => [l.total, l.taxAmount, l.taxes.map((t) => t.amount)]);

test('tax engine: India, US, Quebec, EU VAT, Japan, compound and exempt', () => {
  setCurrency('INR');
  assert.deepEqual(rows(taxLines([{ amount: 118, components: [c('GST', 18)] }], { inclusive: true })), [[118, 18, [18]]]);
  assert.deepEqual(rows(taxLines([{ amount: 19.99, components: [c('Sales tax', 8.875)] }], { inclusive: false })), [[21.76, 1.77, [1.77]]]);
  assert.deepEqual(rows(taxLines([{ amount: 100, components: [c('GST', 5), c('QST', 9.975)] }], { inclusive: false })), [[114.98, 14.98, [5, 9.98]]]);
  assert.deepEqual(rows(taxLines([{ amount: 119, components: [c('MwSt.', 19)] }], { inclusive: true })), [[119, 19, [19]]]);
  assert.deepEqual(rows(taxLines([{ amount: 100, components: [c('A', 10), c('B', 10, true)] }], { inclusive: false })), [[121, 21, [10, 11]]]);
  assert.deepEqual(rows(taxLines([{ amount: 119, components: [c('MwSt.', 19)] }], { inclusive: true, exempt: true })), [[100, 0, []]]);
  // Japan: yen have no decimals and each rate is rounded once per bill, not per line.
  setCurrency('JPY');
  const lines = [{ amount: 105, components: [c('CT', 8)] }, { amount: 105, components: [c('CT', 8)] }, { amount: 105, components: [c('CT', 8)] }];
  const byLine = taxLines(lines, { inclusive: false });
  const byBill = taxLines(lines, { inclusive: false, rounding: 'invoice' });
  assert.equal(byLine.reduce((s, l) => s + l.taxAmount, 0), 24);
  assert.equal(byBill.reduce((s, l) => s + l.taxAmount, 0), 25);
  assert.equal(byBill.reduce((s, l) => s + l.total, 0), 340);
  setCurrency('INR');
});

async function shop(settings) {
  const srv = await startServer(0, { NODEDR_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'glob-')) });
  const admin = client(srv.base);
  await admin.post('/api/auth/register', { name: 'Owner', email: 'o@example.com', password: PW });
  const made = await admin.post('/api/settings', { shopName: 'Shop', address1: '1 Main St', gstEnabled: true, ...settings });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const add = async (barcode, sellingPrice, extra) => (await admin.post('/api/products', { barcode, name: barcode, purchasePrice: 1, sellingPrice, stock: 100, ...extra })).data;
  return { srv, admin, add, settings: made.data };
}
const text = (buf) => (Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf));

test('a Kuwaiti shop bills and prints three decimals', async (t) => {
  const { srv, admin, add, settings } = await shop({ currencyCode: 'KWD', region: 'KW', gstEnabled: false });
  t.after(() => srv.stop());
  assert.equal(settings.decimals, 3);
  const p = await add('DATE', 1.255);
  const sale = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 3 }], paymentMethod: 'CASH', amountPaid: 5 });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.deepEqual([sale.data.totalAmount, sale.data.changeDue], [3.765, 1.235]);
  assert.match(text((await admin.get(`/api/print/${sale.data.id}/receipt`)).data), /3\.765/);
});

test('a US shop adds tax at the till and takes a split payment', async (t) => {
  const { srv, admin, add, settings } = await shop({ currencyCode: 'USD', region: 'US' });
  t.after(() => srv.stop());
  assert.equal(settings.taxMode, 'exclusive');
  const p = await add('MUG', 10, { taxRate: 8.875 });
  await admin.post('/api/shifts/open', { openingFloat: 0 });
  const sale = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 2 }], payments: [{ method: 'CARD', amount: 15 }, { method: 'CASH', amount: 10 }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  const bill = sale.data;
  assert.deepEqual([bill.subtotal, bill.taxAmount, bill.totalAmount, bill.paymentMethod, bill.changeDue, bill.dueAmount], [20, 1.78, 21.78, 'SPLIT', 3.22, 0]);
  assert.deepEqual(bill.payments.map((x) => [x.method, x.amount]), [['CARD', 15], ['CASH', 6.78]]);
  const shift = (await admin.get('/api/shifts/current')).data;
  assert.deepEqual([shift.expectedCash, shift.salesByMethod], [6.78, { CARD: 15, CASH: 6.78 }]);
  const mix = (await admin.get('/api/invoices/analytics')).data.paymentMethods;
  assert.deepEqual(mix.map((m) => [m.method, m.revenue]).sort(), [['CARD', 15], ['CASH', 6.78]]);
  const html = text((await admin.get(`/api/print/${bill.id}/receipt`)).data);
  assert.match(html, /Sales tax<\/td>[^<]*<td class="num">\$ 1\.78/);
  assert.match(html, /Paid \(Card\)/);
  // Card may not take more than is owed, and the method must be enabled.
  const over = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], payments: [{ method: 'CARD', amount: 50 }] });
  assert.equal(over.status, 400, JSON.stringify(over.data));
  const upi = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'UPI' });
  assert.equal(upi.status, 400, JSON.stringify(upi.data));
  // Returning one of two refunds its price with its tax.
  const items = (await admin.get(`/api/invoices/${bill.id}`)).data.items;
  const back = await admin.post('/api/returns', { invoiceId: bill.id, items: [{ invoiceItemId: items[0].id, quantity: 1 }], refundMethod: 'CASH', confirmPassword: PW });
  assert.equal(back.status, 201, JSON.stringify(back.data));
  assert.equal(back.data.totalRefund, 10.89);
});

test('cash rounds to the nearest coin, card does not; tax classes and exemption', async (t) => {
  const { srv, admin, add } = await shop({ currencyCode: 'CAD', region: 'CA' });
  t.after(() => srv.stop());
  const p = await add('BOOK', 10.02, { taxClass: 'QC' });
  const cash = (await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', amountPaid: 20 })).data;
  assert.deepEqual([cash.taxAmount, cash.totalAmount, cash.roundingAmount, cash.changeDue], [1.5, 11.5, -0.02, 8.5]);
  const card = (await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CARD' })).data;
  assert.deepEqual([card.totalAmount, card.roundingAmount], [11.52, 0]);
  const html = text((await admin.get(`/api/print/${card.id}/receipt`)).data);
  assert.match(html, /GST 5%/);
  assert.match(html, /QST 9\.975%/);
  const exempt = (await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CARD', taxExempt: true })).data;
  assert.deepEqual([exempt.taxAmount, exempt.totalAmount, exempt.taxExempt], [0, 10.02, true]);
});

test('India keeps CGST and SGST and checks the GSTIN; an older shop keeps UPI', async (t) => {
  const { srv, admin, add } = await shop({ currencyCode: 'INR', region: 'IN' });
  t.after(() => srv.stop());
  const p = await add('PEN', 118, { taxRate: 18 });
  const bad = await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'UPI', customerGstin: 'ABC' });
  assert.equal(bad.status, 400);
  const sale = (await admin.post('/api/invoices', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'UPI' })).data;
  const html = text((await admin.get(`/api/print/${sale.id}/receipt`)).data);
  assert.match(html, /CGST \(incl\.\)<\/td>[^<]*<td class="num">Rs\. 9\.00/);
  assert.match(html, /SGST \(incl\.\)/);
});

test('bill dates follow the shop country', () => {
  const { billDate } = require('../src/lib/billRows');
  const date = new Date(2026, 11, 29, 13, 45);
  assert.match(billDate({ region: 'IN' }, date), /^29 Dec 2026, 1:45 pm$/);
  assert.match(billDate({ region: 'DE' }, date), /^29\.12\.2026, 13:45$/);
  assert.match(billDate({ region: 'JP' }, date), /^2026\/12\/29 13:45$/);
});
