// Minimal storefront on ShopRetto's external API. Node 20+, no dependencies.
//   SHOPRETTO_URL=http://localhost:1994 SHOPRETTO_KEY=nk_live_... node server.mjs
// The API key stays here. The browser only talks to this server.
// Orders are pay-at-pickup / cash-on-delivery; see docs/CUSTOM_STORE.md before
// adding online payment.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const { SHOPRETTO_URL = 'http://localhost:1994', SHOPRETTO_KEY, PORT = 8080 } = process.env;
if (!SHOPRETTO_KEY) {
  console.error('Set SHOPRETTO_KEY (Settings > Integrations > New API key).');
  process.exit(1);
}
const page = new URL('./index.html', import.meta.url);

async function pos(path, body) {
  const res = await fetch(`${SHOPRETTO_URL}/api/external${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${SHOPRETTO_KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, data: await res.json().catch(() => ({ error: 'Bad reply from the shop' })) };
}

// Unpaid orders reserve real stock, so one visitor cannot place them freely.
const recent = new Map();
function tooMany(ip) {
  const now = Date.now();
  const times = (recent.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  times.push(now);
  recent.set(ip, times);
  return times.length > 5;
}

// Only the fields we expect, with sane limits; prices always come from the POS.
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const cart = (items) =>
  (Array.isArray(items) ? items.slice(0, 50) : []).map((i) => ({ sku: text(i?.sku, 100), quantity: Math.min(20, Number(i?.quantity) || 0) })).filter((i) => i.sku && i.quantity > 0);

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20_000) throw new Error('too large');
  }
  return JSON.parse(raw);
}

createServer(async (req, res) => {
  const send = (status, data, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'X-Content-Type-Options': 'nosniff' });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  try {
    const { pathname } = new URL(req.url, 'http://x');
    if (req.method === 'GET' && pathname === '/') return send(200, await readFile(page), 'text/html');
    if (req.method === 'GET' && pathname === '/api/catalogue') {
      const [store, products] = await Promise.all([pos('/store'), pos('/products?limit=500')]);
      if (store.status !== 200 || products.status !== 200) return send(502, { error: 'The shop is not reachable' });
      return send(200, { store: store.data, products: products.data });
    }
    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return send(404, { error: 'Not found' });
    const body = await readJson(req);
    const fulfilment = body.fulfilment === 'DELIVERY' ? 'DELIVERY' : 'PICKUP';
    if (pathname === '/api/quote') {
      const out = await pos('/quote', { fulfilment, items: cart(body.items) });
      return send(out.status, out.data);
    }
    if (pathname === '/api/order') {
      if (!/^[\w-]{8,64}$/.test(body.ref || '')) return send(400, { error: 'Missing order reference' });
      if (tooMany(req.socket.remoteAddress)) return send(429, { error: 'Too many orders. Please try again later.' });
      const out = await pos('/orders', {
        externalId: `web-${body.ref}`, // same ref on a retry = same order
        fulfilment,
        customer: { name: text(body.name, 100), phone: text(body.phone, 30) },
        shippingAddress: fulfilment === 'DELIVERY' ? { line1: text(body.address, 200), city: text(body.city, 100), postalCode: text(body.postalCode, 20) } : undefined,
        items: cart(body.items),
        paid: false,
      });
      if (out.status >= 300) return send(out.status, out.data);
      const { pickupCode, total, status } = out.data.order;
      return send(201, { pickupCode, total, status });
    }
    return send(404, { error: 'Not found' });
  } catch {
    return send(400, { error: 'Request failed' });
  }
}).listen(PORT, () => console.log(`Storefront on http://localhost:${PORT}`));
