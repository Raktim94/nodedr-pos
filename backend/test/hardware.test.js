const { test, before, after } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { startServer, client } = require('./helpers');
const { isLanAddress, schema } = require('../src/lib/hardwareSettings');
const { buildRaster } = require('../src/lib/raster');
const { buildReceiptDoc, buildReceiptEscPos } = require('../src/lib/escposReceipt');
const { buildLabel } = require('../src/lib/labels');

test('only LAN addresses can be a network printer', () => {
  for (const ok of ['10.0.0.5', '172.16.4.4', '192.168.1.50']) assert.ok(isLanAddress(ok), ok);
  for (const bad of ['8.8.8.8', '169.254.169.254', '172.32.0.1', '0.0.0.0', '127.0.0.1', 'printer.local', '192.168.1.999', '010.0.0.1', '::1'])
    assert.ok(!isLanAddress(bad), bad);
  assert.ok(!schema.safeParse({ networkPrinter: { host: '192.168.1.5', port: 22 } }).success);
});

test('scale barcode templates are validated', () => {
  const ok = (t) => schema.safeParse({ scaleBarcodes: [t] }).success;
  assert.ok(ok('21IIIIIWWWWWC'));
  assert.ok(ok('28IIIIXPPPPPC'));
  for (const bad of ['21IIIIIC', '21IIIIIIIIIIC', '21IIIIIWWPPPC', 'IIIIIIIWWWWWC', '21IIIIIWWWWWW']) assert.ok(!ok(bad), bad);
});

test('raster wraps pixels in bands and rejects a wrong size', () => {
  const data = Buffer.alloc(2 * 300, 0xaa).toString('base64');
  const out = buildRaster({ width: 16, height: 300, data, drawer: true });
  assert.deepStrictEqual([...out.subarray(2, 10)], [0x1d, 0x76, 0x30, 0, 2, 0, 255, 0]);
  assert.deepStrictEqual([...out.subarray(-5)], [0x1b, 0x70, 0, 0x19, 0xfa]);
  assert.throws(() => buildRaster({ width: 16, height: 301, data }));
  assert.throws(() => buildRaster({ width: 15, height: 1, data: '' }));
});

test('image receipts keep non-Latin text that text mode cannot print', () => {
  const shop = { shopName: 'दुकान', currencySymbol: '₹', currencyCode: 'INR', receiptFooter: 'شكرا' };
  const invoice = { invoiceNumber: '1', items: [{ name: 'চাল', quantity: 1, price: 5 }], subtotal: 5, totalAmount: 5, paymentMethod: 'UPI', amountPaid: 5 };
  const doc = JSON.stringify(buildReceiptDoc({ shop, invoice, symbol: shop.currencySymbol }));
  for (const s of ['दुकान', 'شكرا', 'চাল', '₹']) assert.ok(doc.includes(s), s);
  assert.ok(!buildReceiptEscPos({ shop, invoice }).includes('दुकान'));
});

test('TSPL label cannot be injected through a product name', () => {
  const out = buildLabel('tspl', { product: { name: 'A"\r\nPRINT 99', barcode: '8901234567894', sellingPrice: 5 }, symbol: 'Rs', size: '50x30' });
  assert.match(out, /^SIZE 50 mm,30 mm\r\n/);
  assert.match(out, /"EAN13"/);
  assert.strictEqual(out.split('\r\n').filter((l) => l.startsWith('PRINT')).length, 1);
});

let server;
let admin;
let printer;
const received = [];
before(async () => {
  printer = net.createServer((s) => {
    const chunks = [];
    s.on('data', (d) => chunks.push(d));
    s.on('end', () => received.push(Buffer.concat(chunks)));
  });
  await new Promise((r) => printer.listen(9100 + Math.floor(Math.random() * 10), '127.0.0.1', r));
  server = await startServer(0, { NODEDR_ALLOW_LOOPBACK_PRINTER: '1', NODEDR_DATA_DIR: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'hw-')) });
  admin = client(server.base);
  await admin.post('/api/auth/register', { name: 'Admin', email: 'a@example.com', password: 'password123' });
});
after(() => {
  server?.stop();
  printer?.close();
});

test('network printer: saved by an admin with a password, then receives bytes', async () => {
  const none = await admin.post('/api/print/test', { via: 'network' });
  assert.strictEqual(none.status, 503);
  const target = { host: '127.0.0.1', port: printer.address().port };
  const denied = await admin.put('/api/hardware', { networkPrinter: target });
  assert.strictEqual(denied.status, 401);
  const saved = await admin.put('/api/hardware', { networkPrinter: target, confirmPassword: 'password123' });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.data));
  // A later partial save keeps the printer.
  const again = await admin.put('/api/hardware', { scaleBarcodes: ['21IIIIIWWWWWC'], confirmPassword: 'password123' });
  assert.deepStrictEqual(again.data.networkPrinter, target);
  const ok = await admin.post('/api/print/test', { via: 'network' });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(received.at(-1).includes('Printer test OK'));
  const raster = await admin.post('/api/print/raster', { via: 'network', width: 8, height: 1, data: Buffer.from([0xff]).toString('base64') });
  assert.strictEqual(raster.status, 200);
});

test('hardware settings need a login', async () => {
  assert.strictEqual((await client(server.base).get('/api/hardware')).status, 401);
});
