# Hardware setup

Scanners, cameras, labels, printers and the customer display. Back to the [README](../README.md).

## Hardware setup

## Connecting your hardware

Set it up per till in **Settings → Hardware**: each device (counter PC, tablet,
phone) keeps its own printer and scale.

| Receipt printer is… | Choose | Needs |
|---|---|---|
| USB, on the machine running ShopRetto | USB printer on the server | Linux host (see below) |
| On the LAN or Wi-Fi (port 9100) | Network printer, and enter its IP address | A fixed IP; nothing on the tills |
| Bluetooth LE | Bluetooth LE printer | Chrome or Edge, HTTPS or localhost |
| Serial, or classic Bluetooth paired as a port | Serial or classic Bluetooth port | Chrome or Edge, HTTPS or localhost |
| USB, on another tablet or laptop | USB printer on this device | Chrome or Edge, HTTPS or localhost. On Windows the installed printer driver usually blocks this; use the browser dialog there |
| Any of these, from Android | RawBT app | The [RawBT](https://play.google.com/store/apps/details?id=ru.a402d.rawbtprinter) app; works over plain HTTP |
| Anything with an OS driver (A4, AirPrint, CUPS) | Browser print dialog | Nothing |

Bluetooth, serial and WebUSB need HTTPS on any address other than `localhost`
(see [Camera scanning over HTTPS](#camera-scanning-over-https)), and are not
available in Safari, Firefox or any iPhone/iPad browser. A Bluetooth printer has
to be picked again after the page is reloaded: press the print button and choose
it in the list.

**Print as image** draws the receipt with the browser's fonts and sends it as a
picture, so Hindi, Bengali, Arabic, Chinese and other scripts print correctly.

Printers must understand **ESC/POS**. Star printers need their ESC/POS
emulation switched on; StarPRNT and Star Line Mode are not supported.

### What has been tested

The bytes each path sends are covered by automated tests and by a browser run
with a stand-in network printer and simulated Bluetooth and serial devices.
**The network, Bluetooth, serial, WebUSB, RawBT and scale paths added in 1.9
have not yet been tried on physical hardware.** If something works, or does not,
on your model, please [open an issue](https://github.com/Raktim94/shopretto/issues)
with the make, model and connection.

### Weighing scales

| Scale sends… | Protocol to pick | Default serial settings |
|---|---|---|
| The weight continuously (many Essae, CAS, iScale and generic scales in "continuous" mode) | Continuous output | 9600 8N1 |
| On request, `W` (Mettler Toledo 8217 and compatibles) | Toledo 8217 | 9600 7E1 |
| On request, MT-SICS (Mettler Toledo balances and industrial scales) | Mettler Toledo MT-SICS | 9600 8N1 |
| On request, ENQ/DC1 (CAS PD-II and compatibles) | CAS PD-II | 9600 8N1 |

Match the baud rate, data bits and parity to the scale's own setup menu; they
differ between models. An unsettled weight is refused rather than billed.
Weigh an item with the scale button next to its quantity; the product's unit
must be a weight (KGS, GMS).

### Label scales (weight or price in the barcode)

If your scale prints its own labels, no cable is needed. Under **Settings →
Hardware → Scale barcode layouts**, describe the 13 digits, one line per layout:
fixed prefix digits, `I` item code, `W` weight in grams, `P` price with two
decimals, `X` ignored, `C` check digit. `21IIIIIWWWWWC` reads `2100042012509`
as item 42, 1.250 kg. Give the product that item code as its barcode or SKU.
Copy the layout from the scale's label settings; shops and makes differ. With a
price label the quantity is worked out from the shop price, so keep the scale's
price the same as ShopRetto's.

### Label printers

Pick the language your printer speaks: **ZPL** (Zebra), **EPL** (older Zebra /
Eltron) or **TSPL** (TSC and most low-cost printers, often including Xprinter
and TVS label models). The tag button in Inventory prints to the chosen printer
or downloads the file. Label text uses the printer's built-in font, so
non-Latin names may not print on labels.

### Barcode scanner

No configuration needed for the usual setup. Any USB or Bluetooth scanner in
**HID keyboard mode** (it "types" the barcode, then a suffix key) works on POS
Checkout without focusing any field first. Enter and Tab suffixes are both
supported, and the scanner may pause between keys or send its suffix late.
Ordinary typing is not mistaken for a scan, and a scan only ever adds the
item to the cart — it never finalizes the sale. Timing rules live in
[`lib/scanDetector.ts`](../frontend/lib/scanDetector.ts).

Scanner not adding items? See the [scanner troubleshooting note](SCANNER.md).

### Camera barcode & QR scanning

No USB scanner? Every place a barcode can be typed or scanned — POS
checkout and the Add/Edit Product form — also has a **Scan with camera** /
**Scan** button that opens a live camera preview and decodes barcodes and
QR codes directly in the browser
([`CameraScannerModal`](../frontend/components/CameraScannerModal.tsx), via
[`@zxing/browser`](https://github.com/zxing-js/browser)). On a phone or
tablet it requests the back camera by default, with a **Flip camera**
button to switch to the front camera (or the device's only camera on
laptops/desktops with no back/front distinction). This works alongside the
USB scanner above, not instead of it — either input path feeds the exact
same lookup/add-to-cart logic. The camera requests a 1080p frame (not
whatever low default the browser picks), asks for continuous autofocus
where the device supports it, and only scans for the barcode/QR formats
this app actually uses — all aimed at the same problem: a small code held
close to the lens needs enough resolution and focus to resolve, not just
camera access.

#### Camera scanning over HTTPS

Browsers only allow camera access (`getUserMedia`) on a **secure context**:
an `https://` origin, or `localhost` on the machine itself. The default
Docker setup serves the app over plain `http://<lan-ip>:1994`, so opening it
from a phone/tablet works fine for everything *except* the camera — the
browser blocks it silently, with no permission prompt at all, before the app
ever gets a chance to ask. On the till machine itself this is a non-issue
(`http://localhost:1994` is always secure), the gap only shows up on a
second device over the LAN.

Three ways to fix it, depending on your devices and how you want to reach
the app:

- **Android / desktop Chrome or Edge — no server change needed.** Visit
  `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add
  `http://<this-machine's-LAN-IP>:1994`, enable the flag, and restart the
  browser. Camera access then works exactly like on `localhost`. This is a
  per-browser setting — only do it for a network you trust, and you'll need
  to repeat it on each device.
- **iPhone/iPad, or any browser without that flag (Safari has none) — turn
  on the bundled HTTPS front door.** A `caddy` service ships in
  `docker-compose.yml` behind the `https` [Compose
  profile](https://docs.docker.com/compose/how-tos/profiles/), off by
  default — a plain `docker compose up` never starts it. Turn it on with:

  ```bash
  docker compose --profile https up -d
  ```

  Then open `https://<this-machine's-LAN-IP>` (no `:1994` — Caddy listens on
  the standard HTTPS port, 443 by default, overridable via `HTTPS_PORT` in
  `.env`) on the phone/tablet instead. Caddy generates a self-signed
  certificate automatically (via its built-in CA — see
  [`Caddyfile`](../Caddyfile)); every browser, including Safari on iOS, shows a
  one-time "this certificate isn't trusted" warning to tap/click past, and
  the connection is then genuinely HTTPS, so the camera works from then on.
  Nothing else changes — it's the same app, same login, same data, just
  reached through an extra reverse-proxy hop. `install.sh` and the plain
  `http://<ip>:1994` path keep working unmodified whether or not you ever
  turn this on.
- **Any device, no cert warning at all, works from outside your LAN too —
  Cloudflare Tunnel.** Unlike Caddy's self-signed certificate above, this
  gets you a real, publicly-trusted one (Cloudflare's), so there's nothing
  to click through on any device — at the cost of your traffic routing
  through Cloudflare's network instead of staying fully local. Two modes,
  both off by default:

  ```bash
  # Free, no Cloudflare account needed — URL changes every restart. Check
  # `docker compose logs cloudflared-quick` for the current one.
  docker compose --profile cloudflare-quick up -d

  # A stable URL on your own domain, survives restarts. Requires a
  # Cloudflare account with your domain added, a tunnel created under
  # Zero Trust > Networks > Tunnels with a Public Hostname routed to
  # http://frontend:3000, and that tunnel's token set as
  # CLOUDFLARE_TUNNEL_TOKEN in .env.
  docker compose --profile cloudflare up -d
  ```

  Whichever URL you get (`*.trycloudflare.com` or your own domain), open it
  on the phone/tablet the same way you would `http://<ip>:1994` — same app,
  same login, same data. Recommended if you want a permanent, stable way
  to reach the till from staff phones/tablets without touching per-device
  browser settings.

### Barcode & QR label generator

Not every product arrives with a scannable barcode — loose produce, house
brands, or anything repackaged in-store. Rather than force a manual code,
the **Add Product** form has a **Generate** button next to the barcode
field: it produces a structurally valid EAN-13 using the `20`–`29` prefix
range GS1 reserves for restricted/internal circulation — i.e. exactly this
use case, not a real resellable product code (see
[`frontend/lib/barcode.ts`](../frontend/lib/barcode.ts)). It's checked against
your existing catalog for uniqueness and retried automatically on collision.

From the Inventory page, the barcode icon on any row opens a label with a
**Barcode** / **QR code** toggle, rendered client-side with `jsbarcode` /
`qrcode` — no network call, works fully offline. From there:

- **Print label** opens a new tab and calls `window.print()`, same as
  receipts — any printer your OS/CUPS knows about, including small label
  printers.
- **Download PNG or JPG** saves the rendered code as an image — pick the
  format with the radio buttons above the download button.

### Printing & receipts

After checkout (or from the Sales page on any past invoice), you get three
buttons:

- **Print** opens a formatted receipt in a hidden iframe and immediately
  triggers `window.print()`. The browser's own print dialog shows every
  printer your OS knows about — a USB/network thermal printer set up through
  CUPS (Linux/macOS) or the Windows print spooler, a regular office printer,
  or a "Save as PDF" virtual printer. Set up your thermal printer once at the
  OS level (CUPS, or the manufacturer's driver) the same way you would for
  any other application, and it shows up here. The backend never touches a
  USB device for this path.
- **Download PDF** generates a real PDF file server-side (via `pdfkit`, a
  pure-JS renderer — no shell-out, no native dependencies) and downloads it,
  for emailing, archiving, or printing later from any device.
- **Print via USB** sends the receipt straight to a USB thermal printer as
  raw ESC/POS commands (see
  [`backend/src/lib/escposUsb.js`](../backend/src/lib/escposUsb.js) and
  [`escposReceipt.js`](../backend/src/lib/escposReceipt.js)) — no print
  dialog, no OS driver/CUPS setup, just the receipt cutting off the roll a
  moment after you click. This needs the one-time Docker device
  passthrough described below.

Turn on **Settings → Receipt → Print automatically after every sale** to
skip the extra click on the **Print** button entirely — it does not
trigger USB printing, since that has no print-dialog "preview" step to
skip in the first place; use "Print via USB" directly when you want that.

Both the HTML and PDF layouts are kept deliberately tight, since every
extra millimetre of whitespace is real, recurring thermal paper cost: the
HTML receipt's CSS has no unnecessary paragraph margins, and the PDF's
page height is computed per-receipt (short receipts get a short page)
instead of a fixed size — a one-item receipt is roughly half the page
length it used to be.

Because Print/Download PDF are just normal browser actions, the whole
app — including checkout — works identically on a machine with no printer
attached at all; you'd simply skip those buttons, or "Print via USB" would
fail with a clear "no USB printer found" message instead of crashing
anything.

#### Direct-USB (ESC/POS) printer setup

On a **Linux till this works by default after `docker compose up`** — the
backend container ships with the USB access it needs and no vendor/product
ID to configure. "Print via USB" reaches the printer over two transports,
tried in order (see [`backend/src/lib/escposUsb.js`](../backend/src/lib/escposUsb.js)):

1. The **kernel usblp character device** (`/dev/usb/lp0`) — the exact path a
   plain `echo "hi" > /dev/usb/lp0` writes to. This is the primary transport
   because most cheap 80mm printers present a *vendor-specific* USB class,
   which the kernel binds via `usblp` but a class-based scan would miss.
2. **libusb** raw bulk transfer — a fallback for printers exposing the
   standard USB Printer class, detaching the kernel driver first so the
   interface can be claimed.

**Check it works — one click, no sale needed:** go to **Settings → Receipt
→ USB printer check** and press **Check printer** (reports the kernel
printer nodes and any USB printer-class device the backend can see) and
**Print test slip** (sends a real cut-off test receipt). Set **USB printer
paper width** (80mm standard / 58mm compact) so the fixed-width layout uses
the right column count. Optionally turn on **Print automatically after every
sale** and set **Auto-print using → Direct USB** so every receipt prints
with no dialog.

**What the container needs (already in `docker-compose.yml`, Linux host
only):** the `backend` service bind-mounts `/dev/bus/usb` and grants
`device_cgroup_rules` on two device majors — `189` (usbfs, for libusb) and
`180` (usblp, the kernel printer driver). This is **not** `privileged: true`;
the backend still can't touch anything else on the host, and the container
runs as root only so it can open the printer node. Nothing here fails at
`compose up` when no printer is attached.

##### Does it need root?

**The backend container runs as root — this is required for direct-USB
printing and is already configured, so you do not run anything extra.** The
kernel printer node `/dev/usb/lp0` is owned `root:lp` (mode `660`), and the
container creates it on demand with `mknod`; both need root inside the
container. That's why `backend/Dockerfile` has **no `USER` line** and
`docker-compose.yml` sets **no `user:`** for the backend — leave it that way.
If you add a non-root `USER`/`user:`, "Print via USB" stops working (it can't
open or create the printer node); the browser **Print** button still works.

On the **host** you run Docker the normal way — root is only needed if your
login isn't in the `docker` group:

```bash
# If your user is in the `docker` group (check with: id -nG | grep docker):
docker compose up -d --build

# Otherwise, run Docker with sudo:
sudo docker compose up -d --build
```

To print a receipt straight from the host terminal (bypassing the app, e.g.
to confirm the hardware), you need root or membership of the `lp` group,
because of that `root:lp 660` node:

```bash
sudo sh -c 'printf "test\n\n\n" > /dev/usb/lp0'   # one-off, as root
# ...or grant your user ongoing access and skip sudo next time:
sudo usermod -aG lp "$USER"      # then log out and back in
printf "test\n\n\n" > /dev/usb/lp0
```

**Windows / macOS:** the USB passthrough above is Linux-only. On a Windows
till, install the printer's own driver and use the **Print** button (the
browser print dialog) — set **Auto-print using → Browser print dialog**. If
`docker compose up` errors on the `/dev/bus/usb` mount on Docker Desktop,
delete the `volumes:` `/dev/bus/usb` line and the `device_cgroup_rules:`
block from the `backend` service — only direct-USB printing needs them.

##### Printer compatibility

Any **USB thermal receipt printer that speaks ESC/POS** works — the
overwhelming majority of 58mm and 80mm receipt printers, cheap to premium:

- **Budget / generic 58mm & 80mm:** Xprinter (XP-58, XP-80, XP-T80), Everycom
  (EC-58, EC-80), Rugtek, Retsol, TVS RP series, Pos-80 / POS-5890 clones,
  Black Copper, Hoin, Gprinter — the typical `₹1,500–5,000` counter printers.
- **Mid / premium:** Epson TM-T82 / TM-T88, Bixolon SRP series, Citizen
  CT-S series, TVS RP 3200/3230.

For other connections, see [Connecting your hardware](#connecting-your-hardware).

##### Troubleshooting (Linux till)

Run these on the **host** (the machine with the printer), not inside Docker:

```bash
lsusb                          # confirm the printer is listed at all
ls -l /dev/usb/lp0             # confirm the kernel bound it (usblp)
dmesg | grep -i usblp          # what happened when you plugged it in
echo -e "TEST\n\n\n" > /dev/usb/lp0   # print directly, bypassing the app
```

- If `echo > /dev/usb/lp0` prints but the app's **Print via USB** doesn't,
  re-run **Check printer** in Settings — and make sure the backend container
  has the `/dev/bus/usb` mount and `device_cgroup_rules` (see above).
- **Permission denied** writing to `/dev/usb/lp0`: add your user to the
  `lp` group — `sudo usermod -aG lp $USER`, then log out and back in.
- **"Printer is busy"**: another program or the OS/CUPS print queue is
  holding the device. Close it (or remove the printer from CUPS) and retry —
  the raw USB path wants exclusive access.
- **Nothing detected**: try a different USB cable/port; some printers only
  bind `usblp` when powered on *before* being plugged in.

Text mode on these printers uses a single-byte code page (usually CP437), so
accented Latin letters are simplified (café → cafe), other currency symbols fall
back to the three-letter code (€ → EUR) and non-Latin scripts print as `?`.
Turn on **Print as image** to print them correctly.

### Receipt layout

Both the print view and the PDF share the same data: shop header/footer,
GST/CGST/SGST breakdown, discount, and loyalty summary, driven by your
settings. The HTML template lives in
[`backend/src/lib/receipt.js`](../backend/src/lib/receipt.js) (`buildReceiptHtml`)
and the PDF renderer in [`backend/src/lib/pdf.js`](../backend/src/lib/pdf.js)
(`buildReceiptPdf`).

```
================================================
                  Raktim Store
                   1 MG Road
                    Pune, MH
             GSTIN: 27ABCDE1234F1Z5
================================================
Date: 11-07-2026 18:06     Bill: #INV-2026-00002
Cust: Rahul
Ph:   9990001111
------------------------------------------------
Item                      Qty     Rate    Amount
------------------------------------------------
Biscuits                    1   118.00    118.00
  GST @ 18%
------------------------------------------------
Subtotal                              Rs. 118.00
CGST (incl.)                            Rs. 9.00
SGST (incl.)                            Rs. 9.00
Loyalty (100 pts)                     Rs. -10.00
================================================
GRAND TOTAL                           Rs. 108.00
================================================
Paid (UPI)                            Rs. 108.00
------------------------------------------------
         You earned 108 loyalty points!
================================================
            Thank You! Visit Again.
================================================
```

The "Rate" you enter on a product is its MRP — GST-inclusive, as required
by law — so CGST/SGST are a breakup of tax already inside that price, not
an addition to it: Subtotal is the MRP total, and GRAND TOTAL is Subtotal
minus discounts, full stop.

The header, footer, currency, GSTIN, and whether the GST breakdown shows are
all driven by your settings, so this layout adapts to how you configure the
shop.

## Customer display (phone, tablet or second screen)

The customer display shows the cart and total, and the **UPI payment QR for the
exact amount** (INR shops with a UPI id set). It works on any device on the same
network — no cables, no app.

1. On the POS page press **Customer display**.
2. Open the link it shows on the phone/tablet/second PC, or scan its QR code.
   The link looks like `http://<machine>:1994/display?key=<secret>` — for
   example `http://192.168.1.40:1994/display?key=…`.
3. That's it. The display follows the till automatically (about once a second)
   and reconnects by itself if Wi-Fi drops. The POS shows how many displays are
   connected.

Notes: the `key` is a secret generated on first use and stored in
`data/display-key` — anyone with the link can watch the cart, so keep it to your
own screens. Opening `/display` without a key only mirrors a window in the same
browser as the till. Use the browser's fullscreen / "Add to Home screen" on a
tablet for a kiosk look. Completing a sale also plays a chime (and speaks the
amount for UPI/card) on the till; toggle it with **Payment sound** on the POS
page.
