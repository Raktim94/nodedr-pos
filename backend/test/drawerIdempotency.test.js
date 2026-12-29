const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const { startServer, client } = require('./helpers');
const { backupBeforeMigrate } = require('../src/preMigrate');

const PW = 'correct-horse-battery';
const KICK = Buffer.from([0x1b, 0x70]);
let srv, admin, cashier, rice, key;

before(async () => {
  srv = await startServer(0, { NODEDR_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'drw-')) });
  admin = client(srv.base);
  await admin.post('/api/auth/register', { name: 'Owner', email: 'o@example.com', password: PW });
  await admin.post('/api/settings', { shopName: 'Shop', address1: '1 Main St', cashDrawer: true });
  rice = (await admin.post('/api/products', { barcode: 'R', sku: 'R-1', name: 'Rice', purchasePrice: 1, sellingPrice: 100, stock: 100 })).data;
  await admin.post('/api/auth/users', { name: 'Cashier', email: 'c@example.com', password: PW, role: 'cashier', permissions: [], confirmPassword: PW });
  cashier = client(srv.base);
  await cashier.post('/api/auth/login', { email: 'c@example.com', password: PW });
  key = (await admin.post('/api/api-keys', { name: 'shop', scopes: ['stock:write', 'products:read'], confirmPassword: PW })).data;
});
after(() => {
  srv?.stop();
});

const stock = async () => (await admin.get('/api/products')).data.find((p) => p.id === rice.id).stock;
const patch = (body) =>
  fetch(`${srv.base}/api/external/products/R-1/stock`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key.apiKey}` },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

test('one idempotency key changes stock once, concurrently and on replay', async () => {
  const start = await stock();
  const all = await Promise.all(Array.from({ length: 5 }, () => patch({ delta: -2, idempotencyKey: 'order-1' })));
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200, 200], JSON.stringify(all));
  assert.equal(await stock(), start - 2);
  const reused = await patch({ delta: -3, idempotencyKey: 'order-1' });
  assert.equal(reused.status, 409);
  // Stored in the database, so it survives a restart.
  const db = new Database(srv.dbPath, { readonly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM IdempotencyKey').get().n, 1);
  db.close();
});

test('a cashier without the right cannot open the drawer; a new cash sale still does, once', async () => {
  assert.equal((await cashier.post('/api/print/drawer', {})).status, 403);
  assert.equal((await cashier.post('/api/print/raster', { width: 8, height: 1, data: Buffer.from([0]).toString('base64'), drawer: true })).status, 403);
  const sale = (await cashier.post('/api/invoices', { items: [{ productId: rice.id, quantity: 1 }], paymentMethod: 'CASH', amountPaid: 100 })).data;
  const doc = () => cashier.get(`/api/print/${sale.id}/document`);
  const first = (await doc()).data;
  assert.equal(first.drawer, true);
  assert.ok(Buffer.from(first.bytes, 'base64').includes(KICK));
  const reprint = (await doc()).data;
  assert.equal(reprint.drawer, false);
  assert.ok(!Buffer.from(reprint.bytes, 'base64').includes(KICK));
  assert.equal((await cashier.post('/api/print/drawer', { invoiceId: sale.id })).data.opened, false);
  const log = (await admin.get('/api/print/drawer/log')).data;
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].userName, log[0].invoiceNumber], ['Cashier', sale.invoiceNumber]);
  assert.equal((await cashier.get('/api/print/drawer/log')).status, 403);
});

test('an upgrade with pending migrations backs the database up first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  const dbFile = path.join(dir, 'pos.db');
  const migrationsDir = path.join(__dirname, '..', 'prisma', 'migrations');
  assert.equal(backupBeforeMigrate({ dbFile, migrationsDir }), null);
  execFileSync(process.execPath, ['node_modules/.bin/prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, cwd: path.join(__dirname, '..'), stdio: 'pipe' });
  assert.equal(backupBeforeMigrate({ dbFile, migrationsDir }), null);
  const db = new Database(dbFile);
  db.prepare('DELETE FROM _prisma_migrations WHERE migration_name = (SELECT MAX(migration_name) FROM _prisma_migrations)').run();
  db.close();
  const made = backupBeforeMigrate({ dbFile, migrationsDir });
  assert.ok(made && fs.existsSync(made));
});
