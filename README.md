<div align="center">

<img src="docs/logo.png" alt="ShopRetto logo" width="120">

# ShopRetto

**Free, open-source POS and inventory software for small shops. Self-hosted, offline-first, no subscription.**

Barcode checkout, stock, purchasing, customers, loyalty, returns, online orders and reports. It runs on a computer in your shop, so you keep selling when the internet drops, and your data stays with you.

Designed, built and maintained by **[Raktim Ranjit](https://www.raktimranjit.com/)**

[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Offline-first](https://img.shields.io/badge/offline--first-yes-success)](#why-shopretto)
[![Languages](https://img.shields.io/badge/languages-English%20%7C%20Espa%C3%B1ol-orange)](#around-the-world)
[![Node](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)](backend/Dockerfile)
[![Docker Compose](https://img.shields.io/badge/deploy-docker%20compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![CasaOS / ZimaOS](https://img.shields.io/badge/CasaOS%20%2F%20ZimaOS-one--click%20app-1F6FEB)](casaos/README.md)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

<a href="https://shopretto.nodedr.com/"><img src="https://img.shields.io/badge/Visit-shopretto.nodedr.com-176B45?style=for-the-badge" alt="Visit the ShopRetto website"></a>
<a href="https://apps.microsoft.com/store/detail/9N4D0GW2XZ37?cid=DevShareMCLPCS"><img src="https://img.shields.io/badge/Get%20it%20from-Microsoft%20Store-0078D4?style=for-the-badge" alt="Get ShopRetto from the Microsoft Store"></a>

<img src="docs/assets/hero-animated.svg" alt="ShopRetto overview with an illustrative sample bill" width="100%">

[Install](#install) ·
[Screenshots](#screenshots) ·
[Features](#features) ·
[Around the world](#around-the-world) ·
[Documentation](#documentation) ·
[Contributing](#contributing)

</div>

---

## Why ShopRetto

- **Works without the internet.** Checkout and inventory run on your own machine.
- **Your data, your server.** No account with us, no per-till fee, no vendor lock-in.
- **Fast at the counter.** Scan, press **Enter**, print. A USB or Bluetooth scanner, or a phone camera.
- **Use the devices you have.** Any phone, tablet or PC on the same Wi-Fi opens it in a browser.
- **Honest money.** Prices, tax, discounts and loyalty are calculated on the server.

## Who it is for

Grocers, convenience stores, stationers, hardware and gift shops, phone and electronics retailers, and other small shops that want a POS with no subscription and can install it (or have someone do it).

Running a restaurant or café? See [OrderRestro](https://github.com/Raktim94/orderrestro).

## Limits

Check these before you choose it.

- **Tax presets are a starting point,** not advice. Check the rates with your accountant. Country-specific filing and fiscal hardware are not included, apart from India's GSTR-1 export and Spain's VERI\*FACTU.
- **Extra payment methods only record the payment.** UPI QR and card terminals are the only built-in payment links.
- **Money is stored as decimals,** rounded to your currency. Moving to whole minor units is [still open](https://github.com/Raktim94/shopretto/issues/65).
- **Two interface languages:** English and Spanish.
- **Printing from the server over USB needs a Linux till.** Elsewhere use a [network, Bluetooth or other printer](docs/HARDWARE.md#connecting-your-hardware), or the browser dialog.
- **Newer hardware paths are not yet tried on physical devices.** See [what was tested](docs/HARDWARE.md#what-has-been-tested).
- **Built for one shop.** Multi-branch sync is optional and self-hosted.
- **You run it.** Installing, backups and updates are your job. Support is through [GitHub issues](https://github.com/Raktim94/shopretto/issues).

## Install

| I have… | Best option |
| --- | --- |
| **Windows 10 or 11** | [Microsoft Store app](https://apps.microsoft.com/store/detail/9N4D0GW2XZ37?cid=DevShareMCLPCS) |
| **Ubuntu 24.04 / Debian 12+** (amd64, arm64) | `curl -fsSL https://shopretto.nodedr.com/install-linux.sh \| sudo bash` or the [.deb](https://shopretto.nodedr.com/) |
| **CasaOS / ZimaOS** | [CasaOS app](casaos/README.md) |
| **Docker host, NAS or VPS** | The one-command install below |

<p align="center">
  <img src="docs/assets/install-animated.svg" alt="Animated terminal: clone the repository and run install.sh" width="100%">
</p>

### One-command install

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/Raktim94/shopretto/master/scripts/quickstart.ps1 | iex
```

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/Raktim94/shopretto/master/scripts/quickstart.sh | bash
```

Then open <http://localhost:1994>, or `http://<computer-ip>:1994` from another device on the same network. The script installs Docker where it can if it is missing. Windows may ask for one restart to enable WSL2 (run the command again afterwards), Linux may need `sudo`, and macOS needs Homebrew if Docker is not already installed.

On a public server, copy `.env.example` to `.env`, set `FRONTEND_ORIGIN` and `PUBLIC_BASE_URL` to your `https://` address and `COOKIE_SECURE=true`, and put HTTPS in front. See [Where to run it](docs/DEVELOPMENT.md#where-to-run-it).

### First five minutes

1. Create the admin account.
2. Enter your shop name, address and currency (and tax number if you charge tax).
3. Add products in **Inventory**, or bulk import a CSV or Excel file.
4. Open **POS Checkout**, scan and sell.

The [tutorial](TUTORIAL.md) walks through each step with screenshots.

## Screenshots

Sample data, shown in Indian rupees. Pick your own currency at setup.

| Dashboard | Checkout |
| :---: | :---: |
| ![Dashboard with today's revenue and low-stock alerts](docs/screenshots/dashboard.png) | ![POS checkout with a cart and totals](docs/screenshots/pos.png) |
| **Inventory** | **Online orders** |
| ![Inventory list with stock quantities](docs/screenshots/inventory.png) | ![Online orders board](docs/screenshots/orders.png) |
| **Reports** | **A4 invoice** |
| ![Reports with revenue, margin and category trends](docs/screenshots/reports.png) | ![A4 tax invoice with warranty table and signature](docs/screenshots/invoice-a4.png) |

## Features

| Area | What you get |
| --- | --- |
| **Checkout** | Barcode and camera scanning, per-product and per-bill discounts, cash with change, card, UPI QR, split payments, your own payment methods, customer display on a second screen |
| **Inventory** | Stock levels and low-stock alerts, CSV/Excel import, product photos, online product lookup, label printing with EAN-13 and QR |
| **Purchasing** | Suppliers, purchase orders, reorder suggestions |
| **Customers** | Loyalty points, store credit, pay-later balances |
| **Returns** | Partial returns and exchanges against any past bill |
| **Receipts** | Browser print, PDF, ESC/POS over USB, network, Bluetooth or serial, A4 tax invoice with signature |
| **Hardware** | Scanners, weighing scales, label-scale barcodes, ZPL / EPL / TSPL labels, cash drawer |
| **Reports** | Revenue, gross profit, categories, hourly trends, top products, CSV tax summaries |
| **Team** | Staff accounts, roles and shifts |
| **Online store** | WooCommerce and Shopify order sync, REST API and [MCP server](docs/API.md) for your own site |
| **Warranty** | Optional IMEI and serial tracking with lookup |

## Around the world

- **Money:** more than 50 currencies, including those with no decimals or three, and cash rounding.
- **Countries:** presets for India, Spain, US, Canada, UK, Germany, France, Japan, the Gulf, Australia, New Zealand, Singapore, Brazil, Kenya, or set your own.
- **Languages:** English and Spanish, switched from the top bar.
- **Tax:** inside the price or added at the till, several taxes per item, exemptions, and a tax summary export.
- **India:** GSTIN, HSN/SAC codes, GSTR-1 exports and UPI QR.
- **Spain:** VERI\*FACTU is implemented but **not certified** and not tested against the live AEAT portal. Read [the details](docs/verifactu.md) before relying on it.

Want your language or tax system? [Open an issue](https://github.com/Raktim94/shopretto/issues) or send a pull request.

## How it works

```
Phone / tablet / PC ──▶ http://<shop-computer>:1994 ──▶ Next.js ──▶ Express + Prisma ──▶ SQLite
```

Only port 1994 is exposed. The API stays on the internal Docker network, and data lives in a named volume that survives updates.

**Update:** Settings → Updates → **Update now**, or `docker compose pull && docker compose up -d`.
**Back up:** see [Backing up your data](docs/GUIDE.md#backing-up-your-data).

## Documentation

| Read | For |
| --- | --- |
| [Tutorial](TUTORIAL.md) | Setup, step by step with screenshots |
| [User guide](docs/GUIDE.md) | Daily use, returns, customer dues, backups |
| [Hardware setup](docs/HARDWARE.md) | Scanners, cameras, printers, customer display |
| [Developer reference](docs/DEVELOPMENT.md) | Architecture, local development, API, security |
| [API and MCP](docs/API.md) · [Custom store](docs/CUSTOM_STORE.md) · [WooCommerce/Shopify](docs/STORE_INTEGRATIONS.md) · [Android app](android/README.md) | Connecting a website |
| [Roadmap](docs/ROADMAP.md) | What is verified and what still needs real hardware |
| [Changelog](docs/CHANGELOG.md) | What changed |
| [AI integration prompt](prompts/AI_INTEGRATION_PROMPT.md) | Let a coding agent connect your store ([AGENTS.md](AGENTS.md), [llms.txt](llms.txt)) |

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). If ShopRetto is useful to you, **[star the repository](https://github.com/Raktim94/shopretto)** so other shop owners can find it.

## License

Copyright © 2026 [Raktim Ranjit](https://www.raktimranjit.com/). Licensed under [AGPL-3.0](LICENSE): use, self-host and modify it freely. If you run a modified version as a network service for others, you must share your changes with them. A [commercial licence](COMMERCIAL-LICENSE.md) is available, and the ShopRetto name and logo are not covered by the AGPL. See [MAINTAINERS.md](MAINTAINERS.md).

[Case study](https://www.raktimranjit.com/projects/nodedr-pos) · [Maintainer](https://www.raktimranjit.com/)
