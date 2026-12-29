// The rows every printed bill shares (screen, thermal, A4 and PDF receipts), so
// the four layouts cannot disagree about tax, rounding or how it was paid.
const { roundMoney } = require('./money');
const { packOf, paymentMethodsOf } = require('./countryPacks');
const { taxSummary } = require('./tax');

const methodLabel = (shop, code) => (code === 'SPLIT' ? 'Split' : paymentMethodsOf(shop).find((m) => m.code === code)?.label || code);

// [label, signed amount] rows between the discount and the loyalty lines.
function taxRows(shop, invoice) {
  const rows = [];
  if (invoice.taxExempt && invoice.taxInclusive !== false) {
    const relief = roundMoney(invoice.subtotal - invoice.discountAmount - invoice.items.reduce((s, i) => s + i.total, 0));
    if (relief > 0) rows.push(['Tax exempt', -relief]);
  }
  if (shop.gstEnabled && invoice.taxAmount > 0) {
    const pack = packOf(shop);
    for (const t of taxSummary(invoice, { splitGst: pack.code === 'IN', legacyName: pack.taxName })) rows.push([t.label, t.amount]);
  }
  if (invoice.roundingAmount) rows.push(['Cash rounding', invoice.roundingAmount]);
  return rows;
}

const paidRows = (shop, invoice) =>
  invoice.payments?.length
    ? invoice.payments.map((p) => [`Paid (${methodLabel(shop, p.method)})`, p.amount])
    : [[`Paid (${methodLabel(shop, invoice.paymentMethod)})`, invoice.amountPaid]];

const itemTaxName = (shop) => packOf(shop).taxName;
const taxIdLabel = (shop) => packOf(shop).taxIdLabel;

// Bill date the way the shop's country writes it. Latin digits and a plain
// space, so thermal printers can print it.
const billDate = (shop, date = new Date()) =>
  new Intl.DateTimeFormat(`${packOf(shop).locale}-u-ca-gregory-nu-latn`, { dateStyle: 'medium', timeStyle: 'short' }).format(date).replace(/[\u00a0\u202f]/g, ' ');

module.exports = { billDate, taxRows, paidRows, methodLabel, itemTaxName, taxIdLabel };
