# Connect your own website (custom e-commerce)

You can build any storefront — plain HTML + a backend, Next.js, Laravel, Django,
a mobile app — and connect it to ShopRetto with a small REST API. Your website
takes the order and the payment; the POS reserves stock, lets the shop pack and
hand the order over, and tells your site every time the status changes.

**Who issues the invoice depends on whether the order was paid online:**

| Order | At hand-over | Where the sale is recorded |
| --- | --- | --- |
| Paid online (`paid`) | Stock goes down. No POS bill | Your website's invoice. It is **not** in the POS sales reports |
| Not paid (pay at pickup, cash on delivery) | The POS bills the goods at the prices quoted when the order was placed | POS invoice and reports. The delivery charge is **not** on that bill; collect and record it separately |

## What you build, and what ShopRetto does

| ShopRetto | Your website |
| --- | --- |
| Products, photos, price and sellable stock | Catalogue pages, search, cart, checkout screens |
| Cart pricing (`/quote`), stock reservation, unpaid-hold expiry | Payment gateway, server-side payment check, refunds |
| Shop-side order board, pickup code, hand-over | Invoice for online payments, shopper accounts |
| Status webhooks with retries | Email/SMS to shoppers, delivery and courier, returns policy |

A small working example (Node, no dependencies, pay-later orders only) is in
[`examples/storefront`](../examples/storefront).

```bash
SHOPRETTO_URL=http://localhost:1994 SHOPRETTO_KEY=nk_live_… node examples/storefront/server.mjs
```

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
price), `imageUrl` and `available` (stock minus open orders). Always sell against
`available`, never `stock`. Listen for `stock.updated` (`{sku, stock, available}`)
and `product.*` webhooks, and re-read the catalogue now and then: `updatedSince`
does not reflect reservations made by orders.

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
  -H "Content-Type: application/json" -d '{"paymentRef":"pay_abc123","amount":540}'
```

Send `amount` so a short payment is refused. A `409` means the order was not
marked paid: read the message. If the order had already been cancelled (the hold
ran out), the payment is recorded on it and flagged **Refund required** for the
shop; refund the shopper. One `paymentRef` can pay only one order.

Only call this after your **server** has verified the payment with the gateway
(signature or API lookup). Never trust a "payment succeeded" message from the
browser.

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
Stock goes down then. Billing follows the table at the top. While an order is
open its quantities are held: the till cannot sell them.

Cancelling a paid order marks it **Refund required**. ShopRetto does not move
money. Refund through your gateway, then staff record the refund reference on the
order.

## Running it safely

* HTTPS for anything outside the shop's own network.
* One key per website, with only the scopes it needs. Revoke it if it leaks.
* Retry failed calls with the same `externalId` / `paymentRef`; both are safe to repeat.
* After downtime, catch up with `GET /orders?updatedSince=…`.
* Unpaid orders reserve real stock: rate-limit and bot-protect your checkout, and
  use `holdMinutes` for online payments.
* Back up the POS database (see the [user guide](GUIDE.md#backing-up-your-data)).

## Before you take real orders (staging checklist)

Use a copy of the shop with test products and your gateway's test mode.

- [ ] Order reduces `available`; the till refuses to sell the held units
- [ ] Sending the same order twice creates one order
- [ ] Test payment marks it paid; a wrong amount is refused
- [ ] Unpaid order with `holdMinutes` cancels itself and frees the stock
- [ ] Payment after expiry shows **Refund required**
- [ ] Pack, ready and hand over reach your webhook with a valid signature
- [ ] Cancel a paid order, refund it at the gateway, record the reference
- [ ] Stop your webhook receiver, change an order, start it: the update arrives
- [ ] Hand over one unpaid order and check the bill and the delivery charge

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
**Custom website (signed webhook)** option there. See
[STORE_INTEGRATIONS.md](STORE_INTEGRATIONS.md); [API.md](API.md) has the REST and
MCP reference.
