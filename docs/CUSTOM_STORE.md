# Connect your own website (custom e-commerce)

You can build any storefront — plain HTML + a backend, Next.js, Laravel, Django,
a mobile app — and connect it to ShopRetto with a small REST API. Your website
takes the order **and the payment and issues the customer's invoice**; the POS
only reserves stock, lets the shop pack and hand the order over, and tells your
site every time the status changes. **The POS never bills online orders.**

```
 your website ──POST /api/external/orders──▶  POS  (reserves stock, returns a pickup code)
 your website ◀── order.updated webhook ─────  POS  (packing → ready → collected / cancelled)
 your website ──GET  /api/external/products─▶  POS  (live price & stock for your catalogue)
```

Base URL: `http://<pos-machine>:1994/api/external` (use your HTTPS address when
the POS is public). Every call needs `Authorization: Bearer nk_live_…`.

## 1. One-time setup (in the POS)

1. **Settings → Integrations → New API key.** A website normally needs
   `products:read` and `orders:write`; add `products:write` if it (or an AI
   agent) should fill in the catalogue. The key is shown once.
2. Give each product you sell online a **SKU**, a photo and a description
   (Inventory → edit product, or `PUT /products/:sku`). Only products with a SKU
   are visible to the API.
3. **Settings → Online stores → Delivery:** delivery charge, free-delivery
   threshold and minimum order.
4. Optional: set the key's **webhook URL** (`https://…`) and keep the **webhook
   secret** it shows.
5. A website on the internet must reach the POS over HTTPS. Set
   `PUBLIC_BASE_URL` to that address so image and receipt links use it.

Keep the key on your server. Never put it in browser or app code.

## 2. Show the catalogue

```bash
KEY=nk_live_…; BASE=https://pos.example.com/api/external
curl -H "Authorization: Bearer $KEY" $BASE/store        # name, currency, delivery
curl -H "Authorization: Bearer $KEY" $BASE/categories
curl -H "Authorization: Bearer $KEY" "$BASE/products?limit=200"
```

Show `price` (it includes the product's own discount; `sellingPrice` is the list
price), `imageUrl` and `available` (stock minus open orders). Poll with
`updatedSince=<ISO date>` or listen for `product.*` and `stock.updated` webhooks.

## 3. Price the cart

```bash
curl -X POST $BASE/quote -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"fulfilment":"DELIVERY","items":[{"sku":"COLA-1","quantity":2}]}'
```

Charge the shopper `total`: it has discounts, tax and the delivery charge. If
`canOrder` is `false`, show `problems`.

## 4. Place the order, then take payment

```bash
curl -X POST $BASE/orders -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "externalId": "web-1001",
    "fulfilment": "DELIVERY",
    "customer": { "name": "Meena", "phone": "9876500000" },
    "shippingAddress": { "line1": "12 Station Road", "city": "Siliguri", "postalCode": "734001" },
    "items": [ { "sku": "COLA-1", "quantity": 2 } ],
    "holdMinutes": 30
  }'
```

* `externalId` is **your** order number; sending it again returns the first order.
* `holdMinutes` cancels the order and frees the stock if no payment arrives and
  the shop has not started packing. Leave it out for cash on delivery or pay at
  pickup.
* Errors: `404` unknown SKU, `409` not enough stock, `400` bad input or below
  the minimum order. Nothing is reserved on an error.

Then run your payment gateway (Razorpay, Stripe, PayPal…). ShopRetto does not
charge cards. **Verify the payment on your server**, then:

```bash
curl -X POST $BASE/orders/web-1001/payment -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"paymentRef":"pay_abc123"}'
```

A `409` here means the order was already cancelled: refund the shopper.

## 5. Follow the order

The shop moves it on the **Online orders** board (`NEW → PACKING → READY →
COLLECTED`, or `CANCELLED`) and each change reaches your webhook:

```js
// Node / Express: use express.raw() so you keep the exact bytes
const crypto = require('crypto');
function verify(rawBody, header, secret) {
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return header && header.length === expected.length &&
         crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}
```

Reply `2xx` quickly. Retries and event names are in [API.md](API.md). You can also
poll `GET /orders?updatedSince=…`, or cancel with `POST /orders/:ref/cancel`.

## 6. What happens at the shop

Staff see the items, address, phone and note, pack, and press **Hand over**.
Stock goes down then. A `paid` order is not billed again by the POS. An unpaid
one is billed at hand-over; the bill covers the goods, and the POS tells staff to
collect the delivery charge separately.

## Python example

```python
import requests
KEY, BASE = "nk_live_…", "http://192.168.1.40:1994/api/external"
H = {"Authorization": f"Bearer {KEY}"}
r = requests.post(f"{BASE}/orders", headers=H, timeout=10, json={
    "externalId": "web-1002", "customer": {"name": "Ravi", "phone": "9876500001"},
    "items": [{"sku": "COLA-1", "quantity": 1}], "paid": False})
r.raise_for_status()
print(r.json()["order"]["pickupCode"])
```

## Don't want to write code?

WooCommerce and Shopify connect with a signed webhook instead (Settings →
Online stores). A different platform that can send webhooks can use the
**Custom website (signed webhook)** option there. See [API.md](API.md) for the
complete reference, including the MCP endpoint for AI agents.
