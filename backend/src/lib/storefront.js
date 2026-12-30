// What an online store needs beyond orders: catalogue, shop details, cart quote
// and product management. Shared by the REST External API and MCP.
const { z } = require('zod');
const prisma = require('./prisma');
const { productData } = require('./catalogView');
const { priceOrder } = require('./orderPricing');
const orders = require('./orders');
const { getSettings } = require('./settings');
const { lacksStock, quantityByProduct } = require('./stock');
const { saveProductImage } = require('./productImages');
const { notifyProduct, notifyStockChange } = require('./webhooks');
const { decimalsFor } = require('./money');
const { qtySchema, r3 } = require('./qty');
const { httpError } = require('./http');

const cartItem = z
  .object({ sku: z.string().trim().min(1).max(64).optional(), barcode: z.string().trim().min(1).max(64).optional(), quantity: qtySchema })
  .refine((i) => i.sku || i.barcode, { message: 'sku or barcode required' });

const addressSchema = z.object({
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().max(100).optional(),
  state: z.string().trim().max(100).optional(),
  postalCode: z.string().trim().max(20).optional(),
  country: z.string().trim().max(60).optional(),
});

const orderSchema = z.object({
  externalId: z.string().trim().min(1).max(120),
  fulfilment: z.enum(['PICKUP', 'DELIVERY']).default('PICKUP'),
  customer: z.object({ name: z.string().trim().max(160).optional(), phone: z.string().trim().max(30).optional(), email: z.string().trim().max(200).optional() }).optional(),
  items: z.array(cartItem).min(1).max(200),
  note: z.string().trim().max(300).optional(),
  paid: z.boolean().default(false),
  paymentRef: z.string().trim().max(120).optional(),
  shippingAddress: addressSchema.optional(),
  // Cancel the order and free the stock if it is still unpaid after this long.
  holdMinutes: z.number().int().min(1).max(10080).optional(),
});

const quoteSchema = z.object({ items: z.array(cartItem).min(1).max(200), fulfilment: z.enum(['PICKUP', 'DELIVERY']).default('PICKUP') });

// Only SKU-linked products are ever reachable from outside.
async function resolveItems(items) {
  const codes = [...new Set(items.flatMap((i) => [i.sku, i.barcode].filter(Boolean)))];
  const products = await prisma.product.findMany({ where: { sku: { not: null }, OR: [{ sku: { in: codes } }, { barcode: { in: codes } }] } });
  return items.map((i) => {
    const product = products.find((x) => (i.sku && x.sku === i.sku) || (i.barcode && x.barcode === i.barcode));
    if (!product) throw httpError(`No product found for ${i.sku || i.barcode}`, 404);
    return { product, quantity: i.quantity };
  });
}

async function placeOrder(input, apiKeyId) {
  const data = orderSchema.parse(input);
  // A repeat of an order already placed is answered even if a product has since gone.
  const prior = await prisma.order.findFirst({ where: { apiKeyId, channel: 'API', externalId: data.externalId }, include: { items: true } });
  if (prior) return { order: prior, deduplicated: true };
  if (data.fulfilment === 'DELIVERY' && !data.shippingAddress) throw httpError('A delivery order needs a shippingAddress', 400);
  const items = (await resolveItems(data.items)).map((l) => ({ productId: l.product.id, quantity: l.quantity }));
  return orders.createOrder({ ...data, items, channel: 'API', apiKeyId });
}

async function quote(input) {
  const { items, fulfilment } = quoteSchema.parse(input);
  const lines = await resolveItems(items);
  const settings = await getSettings();
  const held = await orders.reservedByProduct(prisma, lines.map((l) => l.product.id));
  const wanted = quantityByProduct(lines.map((l) => ({ productId: l.product.id, quantity: l.quantity })));
  const sums = priceOrder(lines, { settings, fulfilment });
  const out = sums.items.map((it, i) => {
    const p = lines[i].product;
    const available = Math.max(0, r3(p.stock - (held.get(p.id) || 0)));
    return { sku: p.sku, name: p.name, quantity: it.quantity, price: it.price, taxRate: it.taxRate, taxAmount: it.taxAmount, total: it.total, available, inStock: !lacksStock(settings, available, wanted.get(p.id)) };
  });
  const problems = out.filter((l) => !l.inStock).map((l) => `Not enough stock for "${l.name}" (available ${l.available})`);
  if (sums.belowMinimum) problems.push(`The minimum order is ${sums.minOrderValue}`);
  return {
    items: out,
    subtotal: sums.subtotal,
    taxAmount: sums.taxAmount,
    taxInclusive: sums.taxInclusive,
    deliveryFee: sums.deliveryFee,
    total: sums.total,
    canOrder: problems.length === 0,
    problems: [...new Set(problems)],
  };
}

async function storeInfo() {
  const s = await getSettings();
  if (!s) throw httpError('Shop settings not configured', 409);
  return {
    name: s.shopName,
    address: [s.address1, s.address2, s.city, s.state, s.pincode].filter(Boolean).join(', '),
    phone: s.phone || null,
    email: s.email || null,
    currency: { code: s.currencyCode, symbol: s.currencySymbol, decimals: decimalsFor(s.currencyCode) },
    taxInclusive: s.taxMode !== 'exclusive',
    delivery: { fee: s.deliveryFee, freeAbove: s.freeDeliveryAbove || null },
    minOrderValue: s.minOrderValue,
  };
}

async function categories() {
  const rows = await prisma.product.groupBy({ by: ['category'], where: { sku: { not: null }, category: { not: null } }, _count: { _all: true }, orderBy: { category: 'asc' } });
  return rows.filter((r) => r.category).map((r) => ({ name: r.category, products: r._count._all }));
}

async function productViews(rows, baseUrl) {
  const held = await orders.reservedByProduct(prisma, rows.map((p) => p.id));
  return rows.map((p) => productData(p, { baseUrl, reserved: held.get(p.id) || 0 }));
}

const upsertSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  price: z.number().min(0).max(100_000_000).optional(),
  purchasePrice: z.number().min(0).max(100_000_000).optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  category: z.string().trim().max(80).nullable().optional(),
  barcode: z.string().trim().min(1).max(64).optional(),
  unit: z.string().trim().max(10).nullable().optional(),
  taxRate: z.number().min(0).max(100).optional(),
  // Opening stock, for a new product only; later changes need stock:write.
  stock: z.number().min(0).max(1_000_000).optional(),
  // PNG / JPEG / WebP as base64 or a data URL; null removes the photo.
  image: z.string().max(1_200_000).nullable().optional(),
});

/** Creates the product with this SKU, or changes only the fields sent. */
async function upsertProduct(sku, input) {
  const code = z.string().trim().min(1).max(64).parse(sku);
  const { price, image, stock, ...data } = upsertSchema.strict().parse(input);
  if (price !== undefined) data.sellingPrice = price;
  const existing = await prisma.product.findUnique({ where: { sku: code } });
  if (existing && stock !== undefined) throw httpError('Stock of an existing product changes through PATCH /products/:sku/stock', 400);
  if (!existing && (!data.name || data.sellingPrice === undefined)) throw httpError('A new product needs a name and a price', 400);
  if (image !== undefined) data.imageFile = image === null ? null : saveProductImage(image);
  try {
    const product = existing
      ? await prisma.product.update({ where: { id: existing.id }, data })
      : await prisma.product.create({ data: { purchasePrice: 0, ...data, sku: code, barcode: data.barcode || code, stock: stock || 0 } });
    notifyProduct(existing ? 'product.updated' : 'product.created', product);
    if (!existing && product.stock) notifyStockChange([{ sku: code, stock: product.stock }]);
    return { product, created: !existing };
  } catch (err) {
    if (err.code === 'P2002') throw httpError('That barcode belongs to another product', 409);
    throw err;
  }
}

// One error shape for the handlers that call into this module.
function errorOf(err, fallback) {
  if (err.name === 'ZodError') return { status: 400, body: { error: 'Invalid input', details: err.flatten() } };
  if (!err.status) console.error(err);
  return { status: err.status || 500, body: { error: err.status ? err.message : fallback } };
}

module.exports = { cartItem, addressSchema, orderSchema, quoteSchema, upsertSchema, placeOrder, quote, storeInfo, categories, productViews, upsertProduct, errorOf };
