# ShopRetto user guide

Daily use: the sales workflow, returns, customer dues, reference data and your data. Back to the [README](../README.md).

## How to use ShopRetto

Start at the dashboard, then follow this workflow. The [full step-by-step
tutorial](../TUTORIAL.md) includes the complete setup guide and screenshot gallery.

### 1. Create your shop

On first launch, create an administrator account with your name, email, and a
strong password. Choose your country, enter your shop name and address, then
check the currency and tax options that fit your business. The country sets the
tax name, rates, rounding and payment methods; edit them under **Settings → Tax
& Loyalty**. At checkout, **Split payment** takes one bill in several methods. Finish setup to open the dashboard. Company
and tax details can be changed later in **Settings**.

![ShopRetto dashboard showing sales, inventory alerts, and online orders](screenshots/dashboard.png)

### 2. Add products and set stock

Open **Inventory → Add product**. Enter the product name, cost and selling
prices, opening stock, and reorder level. Add a SKU, scan an existing barcode,
or use **Generate** when an item has no barcode. Set a category and tax rate
where applicable, then save. Products are then ready for checkout. Use CSV or
Excel import for a larger catalogue.

![Inventory list with product quantities](screenshots/inventory.png)

![Add-product form with barcode scan and generate options](screenshots/add-product.png)

Optional product features include weighted items and IMEI/serial tracking.
Turn on IMEI tracking in **Settings → Features** if you sell phones, laptops,
or appliances. It is off by default. When enabled, enter the identifier of
each unit at checkout; there is no need to register identifiers in stock first.

![Settings with optional IMEI tracking](screenshots/features.png)

### 3. Complete a sale

Open **POS Checkout**, scan a barcode or search for a product, and add it to
the cart. Scan again or adjust quantity to sell multiple units. Review the
items and total, optionally attach a customer, choose an available payment
method, enter the amount received, and complete the sale. From the confirmation
you can print a receipt or download a PDF. Past invoices are available in
**Sales** for review and reprinting.

![POS checkout with a weighed item and payment QR](screenshots/pos.png)

For IMEI-tracked items, checkout asks for each unit's identifier and the bill
can include its warranty details.

![IMEI captured during checkout](screenshots/imei-sale.png)

### 4. Manage customers, suppliers, and orders

- **Customers:** add and search customer records, link them to sales, and
  share a loyalty page when needed.
- **Purchasing:** add suppliers, create and review purchase orders, and use
  **Reorder** suggestions. Products appear there when stock reaches their
  configured reorder level.
- **Online orders:** connected website orders move through **New**, **Packing**,
  **Ready**, and **Collected**. Connect WooCommerce or Shopify in
  **Settings → Online stores**, or connect a custom website using the
  [API guide](CUSTOM_STORE.md). Products are matched by SKU. Orders paid
  online can be handed over; pay-at-pickup orders can be billed at collection.
- **Team:** administrators can add staff accounts and assign access roles.

![Online orders board with New, Packing, Ready, and Collected columns](screenshots/orders.png)

### 5. Review reports, invoices, and warranty

In **Reports**, choose 7, 30, or 90 days to review revenue, gross profit,
average bill, category sales, hourly trends, and top products. Tax summaries
are available as CSV; review tax figures with your accountant before filing.
Configure **Settings → Receipt** for receipt details and **Settings → Invoice
& signature** for A4 invoices and the shop signature.

![Reports with revenue, margin, category, and hourly trends](screenshots/reports.png)

![A4 tax invoice with warranty table and signature](screenshots/invoice-a4.png)

When serial tracking is enabled, open **Warranty** and scan or enter an
identifier to find its sale and warranty status.

![Warranty lookup showing sale date and warranty status](screenshots/warranty.png)

### Back up and update

Docker Compose and CasaOS installations store app data in persistent Docker
storage. Back it up regularly. Use the in-product updater when an update is
available, or update a manual Compose installation with
`docker compose pull && docker compose up -d`. See [Backing up your data](#backing-up-your-data)
and [Updating](#updating) for details.

### Screenshot gallery

All tutorial screenshots are in [`docs/screenshots/`](screenshots/):

| App screen | Screenshot |
| --- | --- |
| Dashboard | [View screenshot](screenshots/dashboard.png) |
| Inventory | [View screenshot](screenshots/inventory.png) |
| Add product | [View screenshot](screenshots/add-product.png) |
| Product features | [View screenshot](screenshots/features.png) |
| POS checkout | [View screenshot](screenshots/pos.png) |
| IMEI product setup | [View screenshot](screenshots/product-imei.png) |
| IMEI checkout | [View screenshot](screenshots/imei-sale.png) |
| Online orders | [View screenshot](screenshots/orders.png) |
| Reports | [View screenshot](screenshots/reports.png) |
| A4 invoice | [View screenshot](screenshots/invoice-a4.png) |
| Warranty lookup | [View screenshot](screenshots/warranty.png) |

## Customer dues ("udhaar")

A cash sale can be finalized with **Amount received** less than the total
whenever a customer (with a phone number) is attached — the shortfall is
added to that customer's running due balance instead of blocking the sale.
The POS warns you before checkout if a looked-up customer already has an
outstanding due, and again if the current sale will add to it.

Record a payment against a due from the **Customers** page — click the due
amount next to any customer to open a small form; it's capped at their
current balance and kept as its own history (`CustomerDuePayment`) rather
than just decrementing a number, so there's an audit trail of who paid
what and when.

## Returns & exchanges

The **Return / Exchange** panel on the POS screen lets a cashier look up
any past bill by invoice number, then choose which lines — and what
quantity of each — to return. There's no separate "returns" page: it's
part of the same checkout screen as a new sale, so a customer swapping one
item for another is a single transaction, not two.

- **Standalone return.** Queue lines from a past bill with nothing else in
  the cart and finalize — the returned quantity restocks immediately, and
  the refund pays out as **Cash, UPI, Card**, or is kept as the customer's
  **store credit** (a running `creditBalance`, separate from an
  udhaar/due balance) for them to spend on a future purchase.
- **Exchange.** Queue a return *and* ring up new items in the same
  checkout. The return's value is netted against the new sale total before
  anything else: if the new items cost more, the customer pays the
  difference as usual; if the return is worth more, the leftover pays down
  any outstanding due first, then refunds as cash/UPI/card or store credit
  for whatever's still left over. A return netted this way is recorded
  with `refundMethod: "BILL_OFFSET"` rather than one of the payment
  methods above, since no money actually changed hands for that portion.
- **Partial & repeat returns are safe.** How much of a line is still
  returnable is computed by summing every prior `ReturnItem` against that
  invoice line (not a running counter), so returning 1 of 3 units today
  and the remaining 2 next week works correctly, and a unit that's already
  been returned can never be returned again.
- **Refund amount is capped, not just quantity.** The refund per line
  defaults to what was actually charged for that quantity (accounting for
  any per-line discount already applied), and the cashier can lower it —
  but never raise it above what the customer paid.

See [`backend/src/routes/returns.js`](../backend/src/routes/returns.js) for
the standalone flow and the `returns` handling inside
[`backend/src/routes/invoices.js`](../backend/src/routes/invoices.js) for how
an exchange nets against a new sale; both share the same `Return` /
`ReturnItem` tables so a bill's full return history is queryable either
way.

## Reference data & validation

### Built-in (small, stable lists)

[`frontend/lib/masters.ts`](../frontend/lib/masters.ts) bundles small, stable
reference data used across the app's forms:

| Data | Used for |
| --- | --- |
| `GST_RATES` | Quick-select chips (0/5/12/18/28%) on the product GST rate field |
| `GST_STATE_CODES` | Decoding a GSTIN's first two digits to a state name in Settings |
| `UQC_UNITS` | The Unit dropdown on each product (KGS, PCS, BOX, …) — see [below](#product-units-uqc) |
| `BUSINESS_TYPES` | Common Indian business registration types |
| `GENERIC_PRODUCT_CATEGORIES` | Datalist suggestions on the product Category field (plus whatever categories are already in your catalog) |
| `isValidGstinFormat` / `isValidPanFormat` | Live, non-blocking format hints on the GSTIN/PAN fields in Settings |

These are **structural/format checks only** (regex, not the GSTIN checksum
digit algorithm) — deliberately advisory rather than hard validation, so a
real GSTIN/PAN is never rejected by a subtly wrong client-side rule.

### Bulk data (admin-imported CSV)

Full HSN/SAC code catalogs (tens of thousands of entries), PIN codes, and
IFSC codes are **deliberately not bundled** — these are large, frequently-
revised government/RBI datasets, and shipping a fixed snapshot in an
offline app would go stale and risks being silently wrong on real tax
filings or bank transfers.

Instead, **Settings → Reference Data** (admin only) lets you import a CSV
of the current official file yourself, at any time:

| Dataset | CSV columns | Official source |
| --- | --- | --- |
| HSN codes | `code, description, gstRate` (rate optional) | CBIC HSN directory |
| SAC codes | `code, description, gstRate` (rate optional) | CBIC SAC directory |
| PIN codes | `pincode, area, district, state` | India Post / data.gov.in |
| IFSC codes | `ifsc, bank, branch, address, district, state` | RBI IFSC directory |

Each import **replaces** the existing rows for that dataset — re-importing
an updated file is always safe, there's no incremental merge to reason
about. Once loaded:

- The product **HSN/SAC field** autocompletes against the imported tax codes.
- **Company settings** gets a PIN-code lookup that autofills city/state.
- **Reference Data** also has a standalone IFSC search box, for looking up
  a bank/branch by code without it being tied to any other field.

Nothing here is required — the app works fully without ever visiting this
tab; it only adds autocomplete/autofill convenience once you've loaded data.

### Product units (UQC)

Each product has an optional **Unit** (e.g. `KGS`, `PCS`, `BOX`, from the
standard GST Unit Quantity Codes). It's snapshotted onto each invoice line
at sale time — same pattern as `name`/`taxRate` — so it shows on receipts
("3 KGS") and doesn't change retroactively if you edit the product later.

## Updating

To pull the latest code and redeploy:

```bash
# 1. Get the latest commits. Run this from inside your nodedr-pos
#    directory — if you're not already there, cd into it first:
#    cd nodedr-pos
git pull

# 2. Rebuild the images and recreate the containers with the new code.
#    Re-running install.sh does exactly this too.
docker compose up -d --build
```

Your data is safe across updates — the SQLite database and session secret
live in the `nodedr-pos_data` Docker volume, entirely separate from the
container filesystem, so rebuilding or recreating containers never touches
them. Run `docker volume ls` to see it.

## Backing up your data

The database lives inside a Docker-managed volume. Recent sales can still be in
the `pos.db-wal` file beside it, so stop the shop for a moment and copy both:

```bash
docker compose stop
docker run --rm -v nodedr-pos_data:/data:ro -v "$PWD":/backup alpine \
  sh -c 'd=/backup/pos-backup-$(date +%Y%m%d); mkdir -p $d && cp /data/pos.db* $d/'
docker compose start
```

That drops a dated folder in your current directory. Keep the files together.

## Resetting / clearing data

To wipe everything (admin account, shop settings, products, invoices) and
go through onboarding again — useful after testing, or to start a real shop
from a clean slate:

```bash
# 1. Stop the stack AND remove the named volume (the -v is what deletes
#    the database and session secret; without it, `down` only removes
#    the containers and your data is untouched).
docker compose down -v

# 2. Start back up — a fresh volume is created automatically and
#    you'll land on the onboarding wizard again.
docker compose up -d
```

To remove the volume without also touching the containers:
`docker volume rm nodedr-pos_data` (stack must be stopped first).

If you only want to clear the *catalog and sales history* but keep your
admin login and shop settings, don't delete the files — instead delete
products/invoices from inside the app (Inventory page), since there's no
current admin-account-preserving "factory reset" endpoint.
