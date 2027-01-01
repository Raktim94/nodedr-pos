# WooCommerce, Shopify and generic stores

**Status:** covered by automated tests with fixtures and mock servers built from
the platforms' public documentation. **Not yet run against a live WooCommerce or
Shopify store.** Pilot on a staging store with the checklist below.

## Setup

1. Give every product you sell online a **SKU** in the POS, identical to the
   store's SKU (for variable products, one SKU per variation). Matching is exact.
2. POS: Settings → Online stores → Connect. Copy the webhook URL and the signing
   secret (shown once). The store must be able to reach that URL over HTTPS.
3. **WooCommerce:** WooCommerce → Settings → Advanced → Webhooks: add
   *Order created*, *Order updated* and *Order deleted* with that URL and secret.
   For pushing stock back, create a REST API key with **Read/Write** access.
4. **Shopify:** create webhooks (JSON) for `orders/create`, `orders/updated`,
   `orders/cancelled`, `orders/delete` and `refunds/create`, signed with the same
   secret. For pushing back, a custom app needs `read_products`,
   `write_inventory` and `write_orders`, plus the location id to stock.
5. **Generic:** POST JSON, signed as `X-Webhook-Signature: <hex HMAC-SHA256 of
   the raw body>`:

```json
{ "id": "A-1001", "updatedAt": "2027-01-05T10:00:00Z", "status": "open",
  "customer": { "name": "Meena", "phone": "9876500000" }, "fulfilment": "DELIVERY",
  "shippingAddress": { "line1": "12 Station Road", "city": "Siliguri", "postalCode": "734001" },
  "items": [ { "sku": "COLA-1", "quantity": 2, "price": 40 } ],
  "paid": true, "paymentRef": "pay_1", "currency": "INR", "shipping": 30, "total": 110,
  "refunds": [] }
```

`status` may be `cancelled`, `fulfilled` or `refunded`.

## What comes in

* Customer, address, pickup or delivery, note, lines, and the store's own
  discount, tax, shipping, currency and total. Store amounts are kept, not
  recalculated from the POS catalogue.
* A repeated delivery updates the same order. A delivery older than what is
  already applied is ignored. Payment, cancellation and refunds only move forward.
* Address and items follow the store until packing starts; later changes are
  flagged for staff.
* Cash on delivery is treated as **unpaid**.

## Paid and unpaid orders in the books

| | Hand-over | In POS sales reports |
| --- | --- | --- |
| Paid in the store | Stock goes down, no POS bill | No. The store's invoice is the record |
| Cash on delivery / unpaid | Billed in the POS at the store's line prices | Yes. Shipping is not on the POS bill |

Do not also issue a POS bill for a paid order, or the sale is counted twice.

## Needs attention

These appear on the Online orders board.

| Flag | Meaning and what to do |
| --- | --- |
| Unmatched SKU | A line has no product here. Add the SKU and press **Match**, or dismiss it. Hand-over is blocked until then |
| Stock short | The store sold more than is available. Restock or cancel |
| Currency mismatch | Cannot be billed here; hand over without a bill |
| Payment pending | Shopify shows an authorised or partial payment. Check Shopify |
| Fulfilled in store | Hand it over here too so stock goes down |
| Refund required | Refund in the store or gateway, then record the reference |
| Store refund / changed | Check the store before handing over |
| Paid twice | Billed here and paid online: refund one |
| Cancelled after hand-over | Check whether the goods come back |

ShopRetto never refunds money and never reports a refund the store or a person
has not confirmed.

## What goes back

* **Stock:** what is sellable (stock minus open orders), whole units, never below
  zero, within seconds of a change.
* **WooCommerce status:** `processing` (paid orders only), `completed`,
  `cancelled`, plus a customer note with the pickup code when ready.
* **Shopify:** tags `nodedr-packing`, `nodedr-ready`, `nodedr-collected`;
  cancellation without restock or customer notice. No fulfilment or refund is
  created in Shopify.

Pushes are queued in the database and survive restarts. Failures retry after
5 s, 15 s, 1 min, 5 min, 15 min, 1 h, 1 h, 3 h and 6 h; errors that cannot fix
themselves (wrong key, unknown SKU) stop at once. See Settings → Online stores →
**Activity** for errors, **Retry**, and **Resync stock**. Failed incoming
webhooks can be run again there for 30 days.

## Limits

* One POS backend process per database. Do not run two against the same file.
* The store can still sell the last unit in the moment before the push arrives.
  That order is taken and flagged **Stock short**.
* Stock is matched to one location per Shopify connection.
* Attention messages are in English.

## Staging checklist

- [ ] Connect a staging store; its test webhook is accepted
- [ ] Order with a known SKU arrives with address, amounts and pickup code
- [ ] Order with an unknown SKU is flagged, then matched
- [ ] Cash-on-delivery order shows unpaid; card test order shows paid
- [ ] Edit the order, cancel one, partially and fully refund one
- [ ] Sell at the till: the store's stock follows, including a variation
- [ ] Use a wrong API key: the error shows in Activity; fix it and Retry
- [ ] Restart the POS with pushes queued: they are delivered
