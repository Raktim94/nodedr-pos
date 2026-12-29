const express = require('express');
const prisma = require('../lib/prisma');
const { requireAuth, requireAdmin, hasPerm } = require('../middleware/auth');
const { claimSaleOpen, releaseOpen } = require('../lib/drawer');
const { buildReceiptHtml } = require('../lib/receipt');
const { buildReceiptPdf } = require('../lib/pdf');
const { buildInvoicePdf } = require('../lib/pdfInvoice');
const { buildReceiptEscPos, buildReceiptDoc, DRAWER_KICK } = require('../lib/escposReceipt');
const { buildLabel, labelLanguage } = require('../lib/labels');
const { findPrinterInterface, probeCharDevices, PrinterNotFoundError } = require('../lib/escposUsb');
const { send } = require('../lib/printerSend');
const { buildRaster } = require('../lib/raster');

const verifactu = require('../lib/verifactu/service');

const { getSettings } = require('../lib/settings');
const router = express.Router();
router.use(requireAuth);

// GET /api/print/diagnostics — read-only report of what the direct-USB path
// can actually see, so a shop can tell WHY printing does or doesn't work from
// a single button click instead of reading container logs. Does not print.
router.get('/diagnostics', async (req, res) => {
  const result = { lpDevices: [], libusbPrinter: null, canPrint: false, notes: [] };

  try {
    // Probe (open-test) rather than list, so a node we can create but that has
    // no printer bound to it isn't mistaken for a working printer.
    result.lpDevices = await probeCharDevices();
  } catch (err) {
    result.notes.push(`Could not check /dev/usb/lp* nodes: ${err.message}`);
  }

  try {
    const found = findPrinterInterface();
    if (found) {
      const d = found.device.deviceDescriptor;
      result.libusbPrinter = {
        vendorId: d.idVendor,
        productId: d.idProduct,
        id: `${d.idVendor.toString(16).padStart(4, '0')}:${d.idProduct.toString(16).padStart(4, '0')}`,
      };
      // findPrinterInterface leaves the device open on a match — release it.
      try {
        found.device.close();
      } catch {
        // already gone
      }
    }
  } catch (err) {
    result.notes.push(`USB scan failed: ${err.message}`);
  }

  result.canPrint = result.lpDevices.length > 0 || result.libusbPrinter !== null;
  if (!result.canPrint) {
    result.notes.push(
      'No printer detected. On the till, check `lsusb` lists it and `ls -l /dev/usb/lp0` exists; the backend container needs the USB passthrough from docker-compose.yml (Linux host only).'
    );
  }
  res.json(result);
});

// POST /api/print/test — sends a short test slip to the USB printer so the
// operator can confirm the hardware works end to end without ringing up a sale.
router.post('/test', async (req, res) => {
  const ESC = 0x1b;
  const GS = 0x1d;
  const buffer = Buffer.concat([
    Buffer.from([ESC, 0x40]), // initialize
    Buffer.from([ESC, 0x61, 0x01]), // center
    Buffer.from([ESC, 0x45, 0x01]), // bold on
    Buffer.from('ShopRetto\n'),
    Buffer.from([ESC, 0x45, 0x00]), // bold off
    Buffer.from('Printer test OK\n'),
    Buffer.from([ESC, 0x61, 0x00]), // left
    Buffer.from(`${new Date().toLocaleString()}\n`),
    Buffer.from('\n\n\n\n'),
    Buffer.from([GS, 0x56, 0x00]), // full cut
  ]);

  await deliver(res, req.body?.via, buffer, 'Could not print a test slip');
});

// Sends bytes to the printer and turns failures into something a cashier can
// act on. Not-found/unreachable is a 503 so its message reaches the screen.
async function deliver(res, via, buffer, failure, role) {
  try {
    await send(via, buffer, role);
    res.json({ ok: true });
    return true;
  } catch (err) {
    if (err instanceof PrinterNotFoundError) res.status(503).json({ error: err.message });
    else {
      console.error(`${failure}:`, err);
      res.status(500).json({ error: failure });
    }
    return false;
  }
}

// The drawer event for a request that wants to open the drawer. A bill gets one
// automatic open; anything else is a manual "no sale" open and needs the right.
async function claimDrawer(req, invoiceId) {
  if (invoiceId != null) {
    const [shop, invoice] = await Promise.all([getSettings(), prisma.invoice.findUnique({ where: { id: Number(invoiceId) || 0 }, include: { payments: true } })]);
    return invoice ? claimSaleOpen(shop, invoice, req.user) : null;
  }
  if (!hasPerm(req.user, 'drawer')) throw Object.assign(new Error("You don't have permission to open the cash drawer"), { status: 403 });
  const reason = String(req.body?.reason || '').trim().slice(0, 200) || null;
  return prisma.drawerEvent.create({ data: { userId: req.user.id, userName: req.user.name, reason } });
}

// POST /api/print/raster — a 1-bit picture of a receipt, drawn by the browser
// so any script prints. Only pixels are accepted; the printer commands around
// them are built here, so a client cannot smuggle commands to the printer.
router.post('/raster', async (req, res) => {
  let event = null;
  let buffer;
  try {
    buildRaster({ ...req.body, drawer: false }); // reject bad pixels before claiming the drawer
    if (req.body?.drawer === true) event = await claimDrawer(req, req.body?.invoiceId);
    buffer = buildRaster({ ...req.body, drawer: Boolean(event) });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  if (!(await deliver(res, req.body?.via, buffer, 'Could not print the receipt'))) await releaseOpen(event);
});

// POST /api/print/drawer — with invoiceId: the automatic open after a cash sale
// whose receipt printed through the browser dialog. Without: a manual open.
router.post('/drawer', async (req, res) => {
  let event;
  try {
    event = await claimDrawer(req, req.body?.invoiceId);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
  if (!event) return res.json({ ok: true, opened: false });
  // A drawer on a printer attached to the till's own browser: the till sends the pulse.
  if (req.body?.via === 'device') return res.json({ ok: true, opened: true });
  if (!(await deliver(res, req.body?.via, DRAWER_KICK, 'Could not open the cash drawer'))) await releaseOpen(event);
});

// GET /api/print/drawer/log — who opened the drawer, when and for which bill.
router.get('/drawer/log', requireAdmin, async (req, res) => {
  const events = await prisma.drawerEvent.findMany({ orderBy: { id: 'desc' }, take: 100 });
  const bills = await prisma.invoice.findMany({ where: { id: { in: events.map((e) => e.invoiceId).filter(Boolean) } }, select: { id: true, invoiceNumber: true } });
  const numbers = new Map(bills.map((b) => [b.id, b.invoiceNumber]));
  res.json(events.map((e) => ({ ...e, invoiceNumber: numbers.get(e.invoiceId) || null })));
});

// GET /api/print/label/:productId?language=zpl|epl|tspl&copies=&size=50x30 — the
// raw label program, to download or send to a label printer yourself.
router.get('/label/:productId', async (req, res) => {
  const id = Number(req.params.productId);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid product id' });
  const [product, shop] = await Promise.all([prisma.product.findUnique({ where: { id } }), getSettings()]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  const language = labelLanguage(req.query.language);
  const opts = { product, symbol: shop?.currencySymbol || '', copies: Number(req.query.copies) || 1, size: String(req.query.size || '') };
  res.type('text/plain; charset=utf-8').set('Content-Disposition', `attachment; filename="label-${product.barcode}.${language}"`).send(buildLabel(language, opts));
});

// POST /api/print/label — send the label to the USB or network label printer.
router.post('/label', async (req, res) => {
  const id = Number(req.body?.productId);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid product id' });
  const [product, shop] = await Promise.all([prisma.product.findUnique({ where: { id } }), getSettings()]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  const opts = { product, symbol: shop?.currencySymbol || '', copies: Number(req.body?.copies) || 1, size: String(req.body?.size || '') };
  await deliver(res, req.body?.via, Buffer.from(buildLabel(req.body?.language, opts), 'utf8'), 'Could not print the label', 'label');
});

async function loadInvoiceAndShop(id) {
  const [invoice, shop] = await Promise.all([
    prisma.invoice.findUnique({
      where: { id },
      include: { payments: true, items: { include: { serials: { select: { serial: true, warrantyEndsAt: true } }, product: { select: { hsn: true } } } } },
    }),
    getSettings(),
  ]);
  return { invoice: await verifactu.withQr(invoice), shop };
}

// GET /api/print/:invoiceId/receipt — a standalone, self-printing HTML page.
// Loaded into a hidden iframe on the same page (see frontend/lib/print.ts),
// it triggers window.print() so the browser's own print dialog handles
// printer selection (thermal, laser, "Save as PDF", whatever the OS/CUPS
// has configured) — we never talk to a USB device directly, and the
// cashier's screen never navigates away.
router.get('/:invoiceId/receipt', async (req, res) => {
  const id = Number(req.params.invoiceId);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid invoice id' });

  const { invoice, shop } = await loadInvoiceAndShop(id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (!shop) return res.status(400).json({ error: 'Shop settings not configured' });

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(buildReceiptHtml({ shop, invoice }));
});

// GET /api/print/:invoiceId/pdf — downloads the receipt as a PDF file.
router.get('/:invoiceId/pdf', async (req, res) => {
  const id = Number(req.params.invoiceId);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid invoice id' });

  const { invoice, shop } = await loadInvoiceAndShop(id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (!shop) return res.status(400).json({ error: 'Shop settings not configured' });

  try {
    // ?layout=a4 | receipt — defaults to the shop's chosen invoice layout.
    const layout = req.query.layout === 'a4' || req.query.layout === 'receipt' ? req.query.layout : shop.invoiceLayout;
    const pdf = layout === 'a4' ? await buildInvoicePdf({ shop, invoice }) : await buildReceiptPdf({ shop, invoice });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoiceNumber}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('PDF generation failed:', err);
    res.status(500).json({ error: 'Could not generate PDF' });
  }
});

const columnsFor = (paperMm) => (Number(paperMm) === 58 ? 32 : 42);

// GET /api/print/:invoiceId/document?width=58|80 — the receipt for a printer
// attached to the browser's own device (Bluetooth, serial, WebUSB, RawBT):
// ready-made ESC/POS bytes, plus the layout blocks for printing as a picture.
router.get('/:invoiceId/document', async (req, res) => {
  const id = Number(req.params.invoiceId);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid invoice id' });
  const { invoice, shop } = await loadInvoiceAndShop(id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (!shop) return res.status(400).json({ error: 'Shop settings not configured' });
  const width = columnsFor(req.query.width || shop.usbPrinterWidth);
  // ?open=0 previews without using up the bill's drawer open.
  // open=0: the caller only wants the layout; the drawer is claimed when printing.
  const event = req.query.open === '0' ? null : await claimSaleOpen(shop, invoice, req.user);
  res.json({
    bytes: buildReceiptEscPos({ shop, invoice, width, openDrawer: Boolean(event) }).toString('base64'),
    blocks: buildReceiptDoc({ shop, invoice, symbol: shop.currencySymbol }),
    drawer: Boolean(event),
  });
});

// POST /api/print/:invoiceId/usb|network — sends the receipt from the server
// to its USB or network thermal printer as raw ESC/POS. A POST, unlike the
// GET routes above, because it has a real side effect on physical hardware.
router.post(['/:invoiceId/usb', '/:invoiceId/network'], async (req, res) => {
  const id = Number(req.params.invoiceId);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid invoice id' });

  const { invoice, shop } = await loadInvoiceAndShop(id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (!shop) return res.status(400).json({ error: 'Shop settings not configured' });

  const via = req.path.endsWith('/network') ? 'network' : 'usb';
  const event = await claimSaleOpen(shop, invoice, req.user);
  const buffer = buildReceiptEscPos({ shop, invoice, width: columnsFor(req.body?.width || shop.usbPrinterWidth), openDrawer: Boolean(event) });
  if (!(await deliver(res, via, buffer, 'Could not print the receipt'))) await releaseOpen(event);
});

module.exports = router;
