# External API & MCP

> Building your own online store? Start with [CUSTOM_STORE.md](CUSTOM_STORE.md).

One key, two doors: a REST API for e-commerce stores and an MCP endpoint for AI
agents. Both are authenticated with an API key created in **Settings →
Integrations**, and both expose only what the key's permissions allow.

**Only products that have a SKU are reachable** (set it in Inventory → edit
product). A product without a SKU is invisible to the API and MCP.

## Permissions (scopes)

| Scope | Allows |
| --- | --- |
| `products:read` | List/look up SKU-linked products with live stock and price |
| `stock:write` | Adjust stock |
| `bills:write` | Take bills — the POS computes price, GST, discount, stock |
| `bills:read` | Read bills **created through the same key** and download their PDFs |
| `products:write` | Create a product by SKU; change its name, price, description, category, tax rate and photo (never the stock of an existing one) |
| `orders:write` | Create / read / pay / cancel online orders (reserve stock). `paid:true` orders are handed over without a POS bill; `paid:false` (pay at pickup) are billed at hand-over |
| `warranty:read` | Warranty status from an IMEI / serial number (needs the *IMEI tracking* switch on in Settings → Features) |

## REST (`/api/external`, `Authorization: Bearer nk_live_…`)

| Request | Notes |
| --- | --- |
| `GET /store` | Shop name, address, currency, tax mode, delivery charge, minimum order (`products:read`) |
| `GET /categories` | Category names with product counts (`products:read`) |
| `POST /quote` | `{fulfilment, items:[{sku,quantity}]}` → line prices, tax, delivery charge, `total`, `canOrder`, `problems`. Creates nothing (`products:read`) |
| `PUT /products/:sku` | `{name, price, description, category, barcode, unit, taxRate, purchasePrice, stock, image}`. Creates (name + price required, `201`) or changes only what is sent. `stock` is for a new product only; `image` is base64 PNG/JPEG/WebP, about 750 KB at most; `null` removes it |
| `GET /images/:name` | Product photo, **no key**, safe to use in `<img>` (the `imageUrl` of a product) |
| `GET /openapi.json` | OpenAPI 3 description of this API, no key |
| `POST /webhooks/test`, `GET /webhooks/deliveries` | Send a `ping` to your webhook; see the last 50 deliveries |
| `GET /products?limit=200&offset=0&updatedSince=ISO&q=&category=` | Paginated (≤500), incremental; `X-Total-Count` header; each row has `stock` and `available` (stock minus open-order reservations) |
| `GET /products/:skuOrBarcode` | One product |
| `PATCH /products/:sku/stock` | `{delta}` or `{set}`, optional `idempotencyKey` (stored 30 days per API key, so a retry is applied once even after a restart; the same key with a different request is `409`) |
| `POST /bills` | `{externalRef, customer:{name,phone}, items:[{sku\|barcode, quantity, serials?}] (`serials` = the IMEI of each unit, only for products flagged IMEI-tracked, only when the feature is on), paymentMethod, amountPaid, discountType, discountValue}` → `201 {invoice, receiptUrl}`. **Idempotent on `externalRef`** (a repeat returns the first bill, `200`, `deduplicated:true`). UPI/CARD are paid in full; CASH uses `amountPaid` (a shortfall needs a customer phone and becomes their due) |
| `GET /bills/:invoiceNumberOrExternalRef` | Only bills made with this key |
| `GET /bills/:ref/pdf?layout=a4\|receipt` | PDF bill |
| `POST /orders` | `{externalId, fulfilment, customer, items:[{sku,quantity}], paid, paymentRef, note, shippingAddress:{line1,line2,city,state,postalCode,country}, holdMinutes}` → reserves stock, returns a `pickupCode`. `DELIVERY` needs `shippingAddress`. Idempotent on `externalId` |
| `POST /orders/:ref/payment` | `{paymentRef}` after your payment gateway confirms. Repeating it is safe; `409` if the order is cancelled or handed over |
| `GET /orders?status=NEW,READY&updatedSince=ISO&limit=100` | Poll your own orders — newest change first. Use it as a fallback or to catch up after downtime |
| `GET /orders/:ref`, `POST /orders/:ref/cancel` | Own orders only |
| `GET /warranty/:serial` | Product, sale date, warranty end, days left, history (buyer name/phone omitted) |

`receiptUrl` is a signed, expiring (30-day) link to the bill PDF that anyone can
open — share it with the customer.

The External API allows 600 requests a minute per caller address (`EXTERNAL_RATE_LIMIT`); MCP allows 120.

Tax follows the shop's settings: if it adds tax at the till, a bill's total is higher than the sum of your item prices, so read `totalAmount` from the response.

### Webhooks (optional, per key, `https://` only)

HMAC-SHA256 of the raw body in `X-ShopRetto-Signature: sha256=<hex>`. `X-ShopRetto-Event`
names the event and `X-ShopRetto-Delivery` stays the same across retries, so use it
to drop repeats.

| Event | Sent to |
| --- | --- |
| `stock.updated` | every key with a webhook |
| `product.created`, `product.updated`, `product.deleted` | keys with `products:read`. CSV imports send `stock.updated` only; catch up with `updatedSince` |
| `order.created`, `order.updated` | **only the key that owns the order** |
| `ping` | the key that asked for a test |

Deliveries are queued in the database, so they survive a restart. A failed one is
retried after 2 s, 6 s, 18 s, 1 min, 5 min, 30 min, 2 h and 6 h, then given up.
Retries can arrive out of order: compare `updatedAt`.

```json
{ "event": "order.updated", "timestamp": "2026-10-07T09:30:00.000Z",
  "data": { "id": 41, "externalId": "web-1001", "status": "READY", "previousStatus": "PACKING",
            "pickupCode": "K7M2QX", "total": 540, "paid": true, "updatedAt": "…", "items": [ … ] } }
```

## MCP

* Remote: `POST https://<shop>/mcp` (Streamable HTTP, stateless), `Authorization: Bearer nk_live_…`
* Local desktop client (stdio), on the POS machine:

```json
{ "mcpServers": { "nodedr-pos": {
  "command": "node", "args": ["backend/src/mcp/stdio.js"],
  "env": { "SHOPRETTO_API_KEY": "nk_live_…", "DATABASE_URL": "file:./data/pos.db" } } } }
```

Tools (shown only if the key has the scope): `search_products`, `get_stock`,
`get_store`, `list_categories`, `quote_cart`, `save_product`, `adjust_stock`,
`create_bill`, `get_bill`, `create_order`, `get_order`, `list_orders`,
`mark_order_paid`, `cancel_order`, `check_warranty`. They call the same services as the REST API and the till, so
money rules are identical.

## Stores (WooCommerce / Shopify / generic)

Settings → Online stores → Connect. You get a webhook URL and a signing secret
(shown once). Orders become click-and-collect/delivery orders matched by SKU.
Stock changes here are pushed back (debounced, one call per SKU per ~2.5 s).
**Order status is pushed back too:** WooCommerce orders are set to
`processing` / `completed` / `cancelled` and get a customer note with the
pickup code when ready; Shopify orders get a `nodedr-packing` / `nodedr-ready` /
`nodedr-collected` tag (and are cancelled when cancelled here). Needs the
store's outbound credentials saved on the integration.
