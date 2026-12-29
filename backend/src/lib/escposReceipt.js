// Builds a raw ESC/POS byte buffer for direct-USB thermal printing — a third
// receipt renderer alongside receipt.js (browser-print HTML) and pdf.js
// (PDF download). It mirrors the same invoice content as those two, but the
// layout technique is different on purpose: ESC/POS text mode is a truly
// fixed-width monospace grid at a known column count (42 for 80mm paper, 32
// for 58mm, passed in as `width`), so plain string padding lines up exactly —
// none of the proportional-font wrapping/gap issues that pdf.js had to work
// around with vector-drawn rules apply here.
//
// Unicode limitation (unlike receipt.js/pdf.js, which are full Unicode):
// generic ESC/POS thermal printers default to a single-byte codepage
// (usually CP437/PC850), not UTF-8. Sending raw UTF-8 bytes for anything
// outside printable ASCII would print as mojibake, which is worse than not
// printing it at all, so `toPrinterText` normalizes accented Latin letters
// down to their base letter (café -> cafe) and replaces anything else
// (Devanagari, Arabic, CJK, etc.) with "?". This is a real, documented
// trade-off of the USB path specifically — the HTML/PDF receipts remain the
// correct choice whenever exact non-Latin text matters.

const { escposQr } = require('./verifactu/qr');

const { formatMoney } = require('./format');
const { usesSpanishInvoices } = require('./region');
const ESC = 0x1b;
const GS = 0x1d;

const CMD = {
  init: Buffer.from([ESC, 0x40]),
  codepagePc437: Buffer.from([ESC, 0x74, 0x00]),
  // Left alignment is set once, up front — centering (shop header, footer)
  // is done in software via the `center()` string helper's space padding,
  // not the printer's own ESC a 1 command, so alignment never needs to
  // change mid-receipt.
  alignLeft: Buffer.from([ESC, 0x61, 0x00]),
  boldOn: Buffer.from([ESC, 0x45, 0x01]),
  boldOff: Buffer.from([ESC, 0x45, 0x00]),
  // Feed a few blank lines before cutting so the cut lands below the last
  // printed line rather than through it, then a full-cut command (GS V 0)
  // — the same bytes the widely-used `escpos` npm package sends for a full
  // cut, kept identical here since it's a proven-compatible byte sequence
  // across generic ESC/POS clones without pulling in that whole package.
  feedAndCut: Buffer.concat([Buffer.from('\n\n\n\n'), Buffer.from([GS, 0x56, 0x00])]),
};

const ASCII_ONLY = /^[\x20-\x7e]*$/;

// Strips accents (NFKD splits "é" into "e" + a combining accent mark, which
// the second regex then removes) and replaces anything still outside
// printable ASCII with "?" — see the file-level comment for why.
function toPrinterText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '?');
}

function center(s, width) {
  s = s.slice(0, width);
  const total = width - s.length;
  const left = Math.floor(total / 2);
  return ' '.repeat(left) + s + ' '.repeat(total - left);
}

// A "label ......... value" line, right-aligning value and truncating label
// if the two can't both fit — used for every totals row (Subtotal, GST,
// discounts, grand total, etc).
function row(label, value, width) {
  label = String(label);
  value = String(value);
  const space = width - label.length - value.length;
  if (space < 1) {
    label = label.slice(0, Math.max(0, width - value.length - 1));
    return label + ' '.repeat(Math.max(0, width - label.length - value.length)) + value;
  }
  return label + ' '.repeat(space) + value;
}

function rule(width) {
  return '-'.repeat(width);
}

// Greedy word-wrap to `width` columns; a single word longer than the width
// is hard-broken so it can't overflow the line.
function wrap(text, width) {
  const lines = [];
  for (const paragraph of toPrinterText(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      let w = word;
      while (w.length > width) {
        lines.push(w.slice(0, width));
        w = w.slice(width);
      }
      const candidate = line ? `${line} ${w}` : w;
      if (candidate.length > width) {
        if (line) lines.push(line);
        line = w;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines.length > 0 ? lines : [''];
}

// ESC p m t1 t2 — pulse pin 2 for 50ms on / 500ms off: the standard
// "open cash drawer" kick wired through the receipt printer's RJ11 port.
const DRAWER_KICK = Buffer.from([ESC, 0x70, 0x00, 0x19, 0xfa]);

// The receipt as layout blocks, independent of paper width and code page, so
// the same content can be typed as ESC/POS text or drawn as an image (which
// is how Hindi, Arabic, Chinese… reach a thermal printer).
function buildReceiptDoc({ shop, invoice, symbol }) {
  const es = usesSpanishInvoices(shop); // Spain: IVA wording and the NIF instead of India's GST
  // Only fall back to the currency CODE (e.g. "EUR") instead of the symbol
  // when the symbol itself isn't plain ASCII (€, £, ﷼, ₱, ...) — a generic
  // printer's default codepage can't render those reliably, but a 3-letter
  // code always prints cleanly and stays unambiguous.
  const sym = symbol ?? (shop.currencySymbol && ASCII_ONLY.test(shop.currencySymbol) ? shop.currencySymbol : shop.currencyCode || '');
  const money = (n) => formatMoney(sym, n);
  const date = new Date(invoice.createdAt || Date.now());

  const blocks = [];
  const text = (s, o) => blocks.push({ t: 'text', s: String(s), ...o });
  const center = (s, o) => blocks.push({ t: 'center', s: String(s), ...o });
  const row = (l, r, o) => blocks.push({ t: 'row', l: String(l), r: String(r), ...o });
  const rule = () => blocks.push({ t: 'rule' });

  center(shop.shopName, { bold: true });
  if (shop.legalName) center(shop.legalName);
  const addr = [shop.address1, shop.address2].filter(Boolean).join(', ');
  if (addr) center(addr, { wrap: true });
  const cityState = [shop.city, shop.state].filter(Boolean).join(', ');
  if (cityState) center(cityState);
  if (shop.phone) center(`Ph: ${shop.phone}`);
  if (es && shop.vfNif) center(`NIF: ${shop.vfNif}`);
  else if (shop.gstEnabled && shop.gstNumber) center(`GSTIN: ${shop.gstNumber}`);
  rule();
  text(date.toLocaleString());
  text(`Bill: #${invoice.invoiceNumber}`);
  text(`Cust: ${invoice.customerName || 'Walk-in Customer'}${invoice.customerPhone ? ` - ${invoice.customerPhone}` : ''}`, { wrap: true });
  rule();
  // Two lines per item rather than a 4-column table: "qty x rate" columns
  // narrow enough to survive a 32-col (58mm) printer without truncating
  // would make item names unreadably short, so each item gets its own full-
  // width name line, then a second line with qty/rate on the left and the
  // line amount right-aligned — the same information as the HTML/PDF
  // receipts' table, just laid out for a narrow fixed-width strip instead
  // of a wide proportional-font table.
  for (const item of invoice.items) {
    text(item.name, { wrap: true });
    const qty = `${item.quantity}${item.unit ? ` ${item.unit}` : ''}`;
    row(`  ${qty} x ${money(item.price)}`, money(item.price * item.quantity));
    if (shop.gstEnabled && shop.showGst && item.taxRate > 0) {
      text(`  ${es ? 'IVA' : 'GST'} @ ${item.taxRate}%`);
    }
    for (const s of item.serials || []) text(`  S/N ${s.serial}`);
  }
  rule();

  row('Subtotal', money(invoice.subtotal));
  if (invoice.discountAmount > 0) {
    const label = invoice.discountType === 'percent' ? `Discount (${invoice.discountValue}%)` : 'Discount';
    row(label, `-${money(invoice.discountAmount)}`);
  }
  if (shop.gstEnabled && invoice.taxAmount > 0) {
    if (es) {
      row('IVA (incl.)', money(invoice.taxAmount));
    } else {
      const half = Math.round((invoice.taxAmount / 2 + Number.EPSILON) * 100) / 100;
      row('CGST (incl.)', money(half));
      row('SGST (incl.)', money(invoice.taxAmount - half));
    }
  }
  if (invoice.loyaltyDiscount > 0) {
    row(`Loyalty (${invoice.pointsRedeemed} pts)`, `-${money(invoice.loyaltyDiscount)}`);
  }
  if (invoice.returnValue > 0) row('Returns', `-${money(invoice.returnValue)}`);
  if (invoice.creditApplied > 0) row('Store credit used', `-${money(invoice.creditApplied)}`);

  const payable = Math.max(0, Math.round((invoice.totalAmount - invoice.returnValue - invoice.creditApplied) * 100) / 100);
  const hasRefund = invoice.refundValue > 0;
  if (hasRefund && invoice.previousDuePaid > 0) {
    row('Old Due Cleared', `-${money(invoice.previousDuePaid)}`);
  }
  const grandLabel = hasRefund
    ? `REFUND (${invoice.refundMode === 'CREDIT' ? 'store credit' : 'cash'})`
    : invoice.returnValue > 0 || invoice.creditApplied > 0
      ? 'NET PAYABLE'
      : 'GRAND TOTAL';
  const grandValue = hasRefund ? invoice.refundValue : payable;
  rule();
  row(grandLabel, money(grandValue), { bold: true });

  if (!hasRefund) {
    rule();
    row(`Paid (${invoice.paymentMethod})`, money(invoice.amountPaid));
    if (invoice.previousDuePaid > 0) {
      row('Old Due Cleared', money(invoice.previousDuePaid));
      row('Total Collected', money(invoice.amountPaid + invoice.previousDuePaid));
    }
    if (invoice.changeDue > 0) row('Change', money(invoice.changeDue));
    if (invoice.dueAmount > 0) row('Balance Due', money(invoice.dueAmount));
  }

  if (shop.loyaltyEnabled && invoice.pointsEarned > 0) {
    center(`You earned ${invoice.pointsEarned} loyalty points!`);
  }
  if (invoice.verifactu) {
    const vf = invoice.verifactu;
    rule();
    center(`Factura simplificada ${vf.invoiceNumber}`, { bold: true });
    center(vf.heading);
    blocks.push({ t: 'qr', url: vf.url });
    center(vf.legend);
    center(vf.short, { bold: true });
  }
  rule();
  center(shop.receiptFooter || 'Thank You! Visit Again.', { wrap: true });

  return blocks;
}

// Whether printing this bill should also pulse the cash drawer.
const opensDrawer = (shop, invoice) => Boolean(shop.cashDrawer && invoice.paymentMethod === 'CASH');

function buildReceiptEscPos({ shop, invoice, width = 42 }) {
  const segments = [CMD.init, CMD.codepagePc437, CMD.alignLeft];
  const line = (s, bold) => {
    const buf = Buffer.from(`${s}\n`, 'latin1');
    segments.push(bold ? Buffer.concat([CMD.boldOn, buf, CMD.boldOff]) : buf);
  };
  for (const b of buildReceiptDoc({ shop, invoice })) {
    if (b.t === 'rule') line(rule(width));
    else if (b.t === 'row') line(row(toPrinterText(b.l), toPrinterText(b.r), width), b.bold);
    else if (b.t === 'qr') {
      segments.push(escposQr(b.url));
    } else {
      const lines = b.wrap ? wrap(b.s, width) : [toPrinterText(b.s)];
      for (const l of lines) line(b.t === 'center' ? center(l, width) : l, b.bold);
    }
  }
  segments.push(CMD.feedAndCut);
  if (opensDrawer(shop, invoice)) segments.push(DRAWER_KICK);
  return Buffer.concat(segments);
}

module.exports = { buildReceiptEscPos, buildReceiptDoc, opensDrawer, DRAWER_KICK };
