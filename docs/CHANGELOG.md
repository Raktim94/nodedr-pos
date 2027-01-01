# What changed

Highlights by version. Full notes are on the [releases page](https://github.com/Raktim94/shopretto/releases). Back to the [README](../README.md).

## What's new in 1.12.0 (not released yet)

**Run your own online store on ShopRetto.**
- API and MCP: product photos and descriptions, categories, shop details, cart quote, add and edit products.
- Orders: delivery address, delivery charge, minimum order, mark as paid, automatic release of unpaid holds.
- Webhooks are saved and retried for about 8 hours, with new product events and a test button in the API.
- OpenAPI description at `/api/external/openapi.json`.
- Fixed: the API now returns the discounted `price`; order totals include tax added at the till; links behind the web proxy use your address.
- Fixed overselling: the till, bills API, stock changes and hand-over all respect stock held by open online orders.
- WooCommerce and Shopify orders now follow later payment, cancellation and refund updates, keep the store's amounts and address, and flag unknown SKUs instead of dropping them. Shopify moved to Admin API 2026-10.
- Pushes to the store are queued in the database, retried, and shown under Settings → Online stores → Activity.
- Android app (scans barcodes with the camera, prints to Bluetooth receipt printers) and an example storefront.
- Upgrade note: adds columns and two tables; nothing existing is rewritten. Shopify custom apps need `read_products`, `write_inventory` and `write_orders`.

## What's new in 1.11.0

- **Choose your country** at setup, or later under Settings → Tax & Loyalty. It fills in the tax name, tax-ID
  label, rates, rounding and payment methods, all of which you can edit.
- **Tax added at the till** (US, Canada) as well as tax inside the price. Tax classes can hold several taxes, one
  on top of another if needed. Admins can bill tax-exempt.
- **Split payments:** part cash, part card, part anything else. Shifts and reports count each method.
- **Your own payment methods**, such as gift card, PIX or M-Pesa. They record the payment; they do not move money.
- **Currencies with 0 or 3 decimals** (yen, won, Kuwaiti dinar) total and print correctly, and cash totals can be
  rounded to the nearest coin.
- **Less India outside India:** GSTIN, HSN, PIN, PAN, GSTR-1 and UPI fields only show where they apply. Printed
  bill dates follow your country.

Existing shops keep tax-inclusive prices and Cash, UPI and Card until you change them. The database is backed up
before the upgrade.

## What's new in 1.10.0

- **Cash drawer:** opening it without a sale now needs the new **Open the cash drawer** right and there is an
  **Open drawer** button at checkout. Every open is logged (Settings → Payments). Reprinting an old cash bill no
  longer opens the drawer.
- **External stock API:** a retried request with the same `idempotencyKey` is applied once, also after a restart.
- **Upgrades:** Docker, CasaOS and `.deb` installs copy the database to `data/backups/` before changing it.

## What's new in 1.9.1

- **Fixed** a card payment for the bill alone also clearing the customer's old due.
- **Shop time zone:** choose it under Settings → Company (new shops get it at setup), so days start at your
  midnight on Docker and CasaOS too.
- **Fixed** best sellers and payment mix on the dashboard ignoring returns.
- **Fixed** line totals being cut off at checkout on phones.
- Docker images now run on Node.js 26.

## What's new in 1.9

- **Settings → Hardware** sets up each till's own receipt printer, label printer and scale.
- **More printer connections:** network (LAN/Wi-Fi), Bluetooth LE, serial or classic Bluetooth, USB on the till's
  own device, and RawBT on Android, besides USB on the server and the browser dialog.
- **Print as image** prints Hindi, Arabic, Chinese and other scripts on thermal printers.
- **Scales:** Toledo 8217, Mettler MT-SICS and CAS PD-II requests, adjustable serial settings, and unsettled
  weights are refused. Scanning a label scale's barcode bills the weight or price in it.
- **TSPL labels**, printed straight to the label printer.
- **Fixed** a scale reading in kilograms being entered unconverted for products sold in grams.

The new connections are tested against simulated devices, not yet physical hardware:
[what was tested](HARDWARE.md#what-has-been-tested).

## What's new in 1.8.1

- **Security** — patched advisories in `hono`, `mysql2` and `node-forge`; updated `helmet` to 9.
- **Fixed** the sales CSV export showing UTC instead of shop time.
- **In-app dialogs** replace the browser's confirm and alert pop-ups.

## What's new in 1.8

- **NodeDR POS is now ShopRetto.**
- **Fixed** refunds, unpaid balances, shift drawer totals, reports net of returns, and repeated checkouts.

## What's new in 1.7

- **Security hardening** — sign-in is limited per account as well as per address; changing or
  resetting a password signs that account out everywhere else; staff without the Reports or
  Inventory right no longer see what stock cost you; returns, VERI\*FACTU settings and
  exchange rates ask for your password; repeated lines on one bill can no longer slip past
  stock checks; CSV exports cannot carry spreadsheet formulas; Excel imports refuse oversized
  files. Libraries with known vulnerabilities were updated.
- **English and Spanish interface** with a language switch.
- **Fixed** physical barcode scanners at POS Checkout; a card-terminal payment can pay for
  only one bill.
- Set `TRUST_PROXY_HOPS` if Caddy or a tunnel sits in front of the app.

## What's new in 1.6

- **Spain VERI\*FACTU (implemented, not certified)** — every sale becomes a simplified
  invoice in a tamper-evident, hash-chained log; returns become corrective invoices;
  receipts print the AEAT QR code (native on 80 mm thermal paper); records are reported to
  the tax agency with your own certificate. Off by default and invisible outside Spain. It
  has not been run against the live AEAT portal and no *Declaración Responsable* has been
  issued, so it is **not** claimed compliant. Details and limits:
  [docs/verifactu.md](verifactu.md).

## What's new in 1.5

- **Find products online** — Inventory → *Find online* searches free community
  databases (Open Food / Beauty / Products Facts) by name or barcode. Results are
  validated (barcode check digit, junk names, wrong-code records) and shown with
  warnings (only the barcode or search text leaves your server, never shop data);
  *Review & add* opens the normal form pre-filled. Scanning an unknown
  barcode in Inventory does this automatically. In any product form, *Check online*
  compares the barcode with the online record and lets you replace the name,
  category or photo field by field. Nothing is saved until you press Save.
- **Product photos** — add a photo (file or phone camera) when registering or
  editing a product; shown in the inventory list.
- **Customer display on any device** — open the link from POS → *Customer display*
  on a phone, tablet or second PC on the same network; it follows the till live,
  including the UPI payment QR. See [Customer display](HARDWARE.md#customer-display-phone-tablet-or-second-screen).
  A chime (and a spoken amount for UPI/card) confirms each completed sale.
- **Online orders** — billing follows who took the money: orders *paid on the
  website* are handed over without a POS bill; *pay-at-pickup* orders are billed
  in the POS at hand-over (the cashier can override). **Connect your own website**
  through the API — see [docs/CUSTOM_STORE.md](CUSTOM_STORE.md).
- **Purchasing** — edit/delete suppliers, create purchase orders by hand, cancel
  orders.
- **Smarter installs** — `install.sh` picks a free port if 1994 is taken, and the
  CasaOS README explains the "ports in use" orphan-container fix.

Update an existing install from **Settings → Updates → Update now** (see
[Updating](GUIDE.md#updating)).

## What's new in 1.2

optional IMEI / serial-number tracking with warranty lookup (off by default, captured at sale) · bulk product import (CSV/XLSX) ·
an e-commerce **REST API + MCP server** that can take bills, reserve click-and-collect
orders and check warranty · A4 tax-invoice PDFs with your authorised signature and a
UPI QR · UPI QR / multi-currency / card-terminal payments · profit, category and
hourly-sales reports with GSTR-1 exports · suppliers & purchase orders · shifts and
granular staff permissions · online-orders board for e-commerce orders, customer loyalty page ·
WooCommerce/Shopify order sync · optional self-hosted multi-branch sync · an
optional desktop tray helper · a redesigned light forest-green UI.

Per-item status (what is verified and what still needs real hardware or accounts):
[docs/ROADMAP.md](ROADMAP.md). API and MCP reference: [docs/API.md](API.md).
Security review: [docs/SECURITY-AUDIT.md](SECURITY-AUDIT.md).
