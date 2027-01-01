// OpenAPI description of /api/external. A test fails if a route is missing here.
const str = { type: 'string' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const arr = (items) => ({ type: 'array', items });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema) => ({ content: { 'application/json': { schema } } });
const qp = (name, schema = str) => ({ name, in: 'query', schema });
const pp = (name) => ({ name, in: 'path', required: true, schema: str });

function op(summary, scope, { params = [], body, ok = '200', result, open = false } = {}) {
  return {
    summary,
    description: open ? 'No API key needed.' : scope ? `Needs the \`${scope}\` permission.` : 'Any valid API key.',
    ...(open ? { security: [] } : {}),
    ...(params.length ? { parameters: params } : {}),
    ...(body ? { requestBody: { required: true, ...json(body) } } : {}),
    responses: { [ok]: { description: 'OK', ...(result ? json(result) : {}) }, ...(open ? {} : { 401: { description: 'Missing or revoked key', ...json(ref('Error')) } }) },
  };
}

const cartItem = obj({ sku: str, barcode: str, quantity: num }, ['quantity']);
const fulfilment = { type: 'string', enum: ['PICKUP', 'DELIVERY'] };
const address = obj({ line1: str, line2: str, city: str, state: str, postalCode: str, country: str }, ['line1']);

const paths = {
  '/store': { get: op('Shop name, currency, delivery charge and minimum order', 'products:read') },
  '/categories': { get: op('Product categories', 'products:read', { result: arr(obj({ name: str, products: num })) }) },
  '/products': { get: op('List products (X-Total-Count header)', 'products:read', { params: [qp('limit', num), qp('offset', num), qp('q'), qp('category'), qp('updatedSince')], result: arr(ref('Product')) }) },
  '/products/{sku}': {
    get: op('One product by SKU or barcode', 'products:read', { params: [pp('sku')], result: ref('Product') }),
    put: op('Create or update a product by SKU', 'products:write', { params: [pp('sku')], result: ref('Product'), body: obj({ name: str, price: num, purchasePrice: num, description: str, category: str, barcode: str, unit: str, taxRate: num, stock: num, image: str }) }),
  },
  '/products/{sku}/stock': { patch: op('Change stock by delta or set it', 'stock:write', { params: [pp('sku')], body: obj({ delta: num, set: num, idempotencyKey: str }), result: ref('Product') }) },
  '/images/{name}': { get: op('Product photo', null, { params: [pp('name')], open: true }) },
  '/quote': { post: op('Price a cart and check stock', 'products:read', { body: obj({ items: arr(cartItem), fulfilment }, ['items']), result: ref('Quote') }) },
  '/orders': {
    get: op('Your orders, newest change first', 'orders:write', { params: [qp('status'), qp('updatedSince'), qp('limit', num)], result: arr(ref('Order')) }),
    post: op('Place an order (idempotent on externalId)', 'orders:write', {
      ok: '201',
      body: obj({ externalId: str, fulfilment, customer: obj({ name: str, phone: str, email: str }), shippingAddress: address, items: arr(cartItem), note: str, paid: bool, paymentRef: str, holdMinutes: num }, ['externalId', 'items']),
      result: obj({ deduplicated: bool, order: ref('Order') }),
    }),
  },
  '/orders/{ref}': { get: op('One order by your externalId or the POS id', 'orders:write', { params: [pp('ref')], result: ref('Order') }) },
  '/orders/{ref}/payment': { post: op('Record that the website was paid', 'orders:write', { params: [pp('ref')], body: obj({ paymentRef: str, amount: num }, ['paymentRef']), result: ref('Order') }) },
  '/orders/{ref}/cancel': { post: op('Cancel an open order', 'orders:write', { params: [pp('ref')], result: ref('Order') }) },
  '/bills': { post: op('Take a bill (idempotent on externalRef)', 'bills:write', { ok: '201', body: obj({ externalRef: str, customer: obj({ name: str, phone: str }), items: arr(cartItem), paymentMethod: str, amountPaid: num, discountType: str, discountValue: num }, ['externalRef', 'items']) }) },
  '/bills/{ref}': { get: op('A bill made with this key', 'bills:read', { params: [pp('ref')] }) },
  '/bills/{ref}/pdf': { get: op('Bill PDF', 'bills:read', { params: [pp('ref'), qp('layout')] }) },
  '/warranty/{serial}': { get: op('Warranty by IMEI / serial', 'warranty:read', { params: [pp('serial')] }) },
  '/webhooks/test': { post: op('Send a test webhook to this key', null, { ok: '202' }) },
  '/webhooks/deliveries': { get: op('Recent webhook deliveries', null) },
  '/openapi.json': { get: op('This document', null, { open: true }) },
};

const openapi = (serverUrl) => ({
  openapi: '3.0.3',
  info: { title: 'ShopRetto External API', version: require('../../package.json').version, description: 'Catalogue, cart, orders, bills and webhooks for your own online store. Server-side use only.' },
  servers: [{ url: serverUrl }],
  security: [{ apiKey: [] }],
  paths,
  components: {
    securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } },
    schemas: {
      Error: obj({ error: str, details: { type: 'object' } }),
      Product: obj({ sku: str, barcode: str, name: str, description: str, category: str, stock: num, available: num, unit: str, price: num, sellingPrice: num, taxRate: num, imageUrl: str, trackSerial: bool, warrantyMonths: num, updatedAt: str }),
      Quote: obj({ items: arr(obj({ sku: str, name: str, quantity: num, price: num, taxRate: num, taxAmount: num, total: num, available: num, inStock: bool })), subtotal: num, taxAmount: num, taxInclusive: bool, deliveryFee: num, total: num, canOrder: bool, problems: arr(str) }),
      Order: obj({ id: num, channel: str, externalId: str, status: { type: 'string', enum: ['NEW', 'PACKING', 'READY', 'COLLECTED', 'CANCELLED'] }, fulfilment, pickupCode: str, customerName: str, customerPhone: str, customerEmail: str, total: num, taxAmount: num, deliveryFee: num, paid: bool, paymentRef: str, note: str, shippingAddress: address, holdExpiresAt: str, sourceTotals: { type: 'object' }, unmatched: arr(obj({ sku: str, name: str, quantity: num, price: num })), attention: arr(obj({ code: str, message: str })), refundStatus: { type: 'string', enum: ['REQUIRED', 'PARTIAL', 'REFUNDED'] }, invoiceId: num, createdAt: str, updatedAt: str, items: arr(obj({ productId: num, name: str, quantity: num, price: num })) }),
    },
  },
});

module.exports = { openapi };
