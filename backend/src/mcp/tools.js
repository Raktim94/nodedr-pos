// MCP tools exposing the POS to an AI agent or storefront automation. Each
// tool is registered only if the API key behind the connection holds the
// matching scope, so an agent can never see — let alone call — a tool its
// key wasn't granted. Money rules are NOT reimplemented here: bills go
// through the same checkout service as the till and the REST External API.
const { z } = require('zod');
const prisma = require('../lib/prisma');
const { createExternalBill, publicInvoice, findOwnBill } = require('../lib/externalBills');
const { lookupWarranty } = require('../lib/warranty');
const { receiptUrl } = require('../lib/publicLink');
const { notifyStockChange } = require('../lib/webhooks');
const orders = require('../lib/orders');
const storefront = require('../lib/storefront');
const { productData } = require('../lib/catalogView');

const { writeStockLevel } = require('../lib/stock');
const { httpError } = require('../lib/http');
const text = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true });

function wrap(fn) {
  return async (args) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err.name === 'ZodError') return fail(`Invalid input: ${err.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      if (!err.status) console.error('mcp tool error', err);
      return fail(err.status && err.status < 500 ? err.message : 'Tool failed');
    }
  };
}

function registerTools(server, { apiKey, scopes, baseUrl }) {
  const has = (s) => scopes.includes(s);

  if (has('products:read')) {
    server.registerTool(
      'search_products',
      {
        title: 'Search products',
        description: 'Search the shop catalog by name, category, SKU or barcode. Returns price, GST rate and live stock.',
        inputSchema: { query: z.string().max(80).optional(), limit: z.number().int().min(1).max(50).default(20) },
      },
      wrap(async ({ query, limit }) => {
        const q = query?.trim();
        const rows = await prisma.product.findMany({
          // SKU-linked products only — same exposure rule as the REST API.
          where: { sku: { not: null }, ...(q ? { OR: [{ name: { contains: q } }, { category: { contains: q } }, { sku: q }, { barcode: q }] } : {}) },
          orderBy: { name: 'asc' },
          take: limit,
        });
        return text(await storefront.productViews(rows, baseUrl));
      })
    );

    server.registerTool(
      'get_stock',
      {
        title: 'Get stock',
        description: 'Live stock and price for one product by SKU or barcode.',
        inputSchema: { code: z.string().min(1).max(64) },
      },
      wrap(async ({ code }) => {
        const p = await prisma.product.findFirst({ where: { sku: { not: null }, OR: [{ sku: code }, { barcode: code }] } });
        return p ? text((await storefront.productViews([p], baseUrl))[0]) : fail('No product with that SKU/barcode');
      })
    );
  }

  if (has('products:read')) {
    server.registerTool('get_store', { title: 'Get store', description: 'Shop name, address, currency, delivery charge and minimum order.', inputSchema: {} }, wrap(async () => text(await storefront.storeInfo())));
    server.registerTool('list_categories', { title: 'List categories', description: 'Product categories with how many products each has.', inputSchema: {} }, wrap(async () => text(await storefront.categories())));
    server.registerTool(
      'quote_cart',
      {
        title: 'Quote a cart',
        description: 'Price a cart (discounts, tax, delivery charge) and check stock without creating an order.',
        inputSchema: { fulfilment: z.enum(['PICKUP', 'DELIVERY']).default('PICKUP'), items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().positive() })).min(1).max(200) },
      },
      wrap(async (a) => text(await storefront.quote(a)))
    );
  }

  if (has('products:write')) {
    server.registerTool(
      'save_product',
      {
        title: 'Create or update a product',
        description: 'Create the product with this SKU (name and price required) or change only the fields given. stock is the opening stock of a new product only. image is base64 PNG/JPEG/WebP.',
        inputSchema: {
          sku: z.string().min(1).max(64),
          name: z.string().min(1).max(200).optional(),
          price: z.number().min(0).optional(),
          purchasePrice: z.number().min(0).optional(),
          description: z.string().max(5000).optional(),
          category: z.string().max(80).optional(),
          barcode: z.string().max(64).optional(),
          unit: z.string().max(10).optional(),
          taxRate: z.number().min(0).max(100).optional(),
          stock: z.number().min(0).optional(),
          image: z.string().max(1_200_000).optional(),
        },
      },
      wrap(async ({ sku, ...fields }) => {
        const { product, created } = await storefront.upsertProduct(sku, fields);
        return text({ created, product: productData(product, { baseUrl }) });
      })
    );
  }

  if (has('stock:write')) {
    server.registerTool(
      'adjust_stock',
      {
        title: 'Adjust stock',
        description: 'Change stock of a SKU-linked product by a signed delta (e.g. -2 after an online sale) or set an absolute value. Provide exactly one of delta or set.',
        inputSchema: { sku: z.string().min(1).max(64), delta: z.number().optional(), set: z.number().min(0).optional() },
      },
      wrap(async ({ sku, delta, set }) => {
        if ((delta === undefined) === (set === undefined)) return fail('Send exactly one of delta or set');
        const updated = await prisma.$transaction(async (tx) => {
          const p = await tx.product.findUnique({ where: { sku } });
          if (!p) throw httpError('No product linked to that SKU', 404);
          const next = set !== undefined ? set : p.stock + delta;
          return writeStockLevel(tx, p, next, `Insufficient stock (have ${p.stock})`, { keepReserved: delta < 0 });
        });
        notifyStockChange([{ sku: updated.sku, stock: updated.stock }]);
        return text(productData(updated, { baseUrl }));
      })
    );
  }

  if (has('bills:write')) {
    server.registerTool(
      'create_bill',
      {
        title: 'Create bill',
        description:
          'Take a bill from the POS for an online order. Prices/GST/stock are computed by the POS. externalRef is your order id and makes the call idempotent. Serial-tracked items (phones etc.) need `serials` (IMEI) per unit. UPI/CARD = paid in full; CASH uses amountPaid (shortfall becomes customer due, which needs a customer phone).',
        inputSchema: {
          externalRef: z.string().min(1).max(120),
          customerName: z.string().max(200).optional(),
          customerPhone: z.string().max(30).optional(),
          items: z
            .array(z.object({ sku: z.string().optional(), barcode: z.string().optional(), quantity: z.number().positive(), serials: z.array(z.string()).optional() }))
            .min(1)
            .max(200),
          paymentMethod: z.enum(['CASH', 'UPI', 'CARD']).default('UPI'),
          amountPaid: z.number().min(0).default(0),
          discountType: z.enum(['percent', 'amount']).optional(),
          discountValue: z.number().min(0).default(0),
        },
      },
      wrap(async (a) => {
        const out = await createExternalBill(
          {
            externalRef: a.externalRef,
            customer: { name: a.customerName, phone: a.customerPhone },
            items: a.items,
            paymentMethod: a.paymentMethod,
            amountPaid: a.amountPaid,
            discountType: a.discountType,
            discountValue: a.discountValue,
          },
          apiKey,
          baseUrl
        );
        return text(out);
      })
    );
  }

  if (has('orders:write')) {
    server.registerTool(
      'create_order',
      {
        title: 'Create online order',
        description: 'Reserve stock for an online order (pickup or delivery) without billing it. externalId makes it idempotent. holdMinutes cancels an unpaid order. Returns a pickup code.',
        inputSchema: {
          externalId: z.string().min(1).max(120),
          customerName: z.string().max(160).optional(),
          customerPhone: z.string().max(30).optional(),
          customerEmail: z.string().max(200).optional(),
          fulfilment: z.enum(['PICKUP', 'DELIVERY']).default('PICKUP'),
          shippingAddress: storefront.addressSchema.optional().describe('Required for DELIVERY'),
          note: z.string().max(300).optional(),
          paid: z.boolean().default(false),
          paymentRef: z.string().max(120).optional(),
          holdMinutes: z.number().int().min(1).max(10080).optional(),
          items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().positive() })).min(1).max(200),
        },
      },
      wrap(async ({ customerName, customerPhone, customerEmail, ...a }) => {
        const { order, deduplicated } = await storefront.placeOrder({ ...a, customer: { name: customerName, phone: customerPhone, email: customerEmail } }, apiKey.id);
        return text({ deduplicated, order: orders.publicOrder(order) });
      })
    );

    const ownOrder = async (externalId) => {
      const o = await prisma.order.findFirst({ where: { apiKeyId: apiKey.id, externalId }, include: { items: true } });
      if (!o) throw httpError('Order not found', 404);
      return o;
    };

    server.registerTool(
      'list_orders',
      { title: 'List orders', description: 'Orders created through this key, newest change first.', inputSchema: { status: z.enum(['NEW', 'PACKING', 'READY', 'COLLECTED', 'CANCELLED']).optional(), limit: z.number().int().min(1).max(100).default(20) } },
      wrap(async ({ status, limit }) => {
        const rows = await prisma.order.findMany({ where: { apiKeyId: apiKey.id, ...(status ? { status } : {}) }, include: { items: true }, orderBy: { updatedAt: 'desc' }, take: limit });
        return text(rows.map(orders.publicOrder));
      })
    );

    server.registerTool(
      'mark_order_paid',
      { title: 'Mark order paid', description: 'Record that the website received payment for an order. Only call after the payment is really confirmed.', inputSchema: { externalId: z.string().min(1).max(120), paymentRef: z.string().min(1).max(120) } },
      wrap(async ({ externalId, paymentRef }) => text(orders.publicOrder(await orders.markPaid((await ownOrder(externalId)).id, paymentRef))))
    );

    server.registerTool(
      'cancel_order',
      { title: 'Cancel order', description: 'Cancel an open order and free its stock.', inputSchema: { externalId: z.string().min(1).max(120) } },
      wrap(async ({ externalId }) => text(orders.publicOrder(await orders.setStatus((await ownOrder(externalId)).id, 'CANCELLED'))))
    );

    server.registerTool(
      'get_order',
      { title: 'Get order', description: 'Status of an order created through this key (by your externalId).', inputSchema: { externalId: z.string().min(1).max(120) } },
      wrap(async ({ externalId }) => text(orders.publicOrder(await ownOrder(externalId))))
    );
  }

  if (has('bills:read')) {
    server.registerTool(
      'get_bill',
      {
        title: 'Get bill',
        description: 'Fetch a bill created through this API key by invoice number or your externalRef, with a shareable PDF link.',
        inputSchema: { ref: z.string().min(1).max(120) },
      },
      wrap(async ({ ref }) => {
        const inv = await findOwnBill(apiKey.id, ref);
        return inv ? text({ invoice: publicInvoice(inv), receiptUrl: receiptUrl(baseUrl, inv.id) }) : fail('Bill not found');
      })
    );
  }

  if (has('warranty:read')) {
    server.registerTool(
      'check_warranty',
      {
        title: 'Check warranty',
        description: 'Warranty status for a scanned IMEI / serial number: product, sale date, warranty end, days left and history.',
        inputSchema: { serial: z.string().min(4).max(64) },
      },
      wrap(async ({ serial }) => {
        const w = await lookupWarranty(serial, { includePrivate: false });
        return w ? text(w) : fail('No unit with that serial/IMEI');
      })
    );
  }
}

module.exports = { registerTools };
