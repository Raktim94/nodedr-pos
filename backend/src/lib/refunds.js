// What a return is worth. One place, so the Sales-page return and the
// return-on-a-new-bill path can never disagree about money.
const { roundMoney } = require('./money');

const sum = (rows, pick) => rows.reduce((s, r) => s + pick(r), 0);

// Share of a bill's line value the customer actually owed. Below 1 when loyalty
// points paid part of it, so points can never come back out as cash.
function paidFraction(invoice) {
  const lineValue = sum(invoice.items, (i) => i.total);
  return lineValue > 0 ? Math.min(1, invoice.totalAmount / lineValue) : 0;
}

const maxLineRefund = (invoice, item, quantity) => roundMoney((item.total / item.quantity) * quantity * paidFraction(invoice));

// The part of a bill still unpaid ("udhaar"), after what earlier returns cancelled.
async function unpaidOnBill(tx, invoice) {
  const prior = await tx.return.aggregate({ where: { invoiceId: invoice.id }, _sum: { dueAdjusted: true } });
  return roundMoney(Math.max(0, invoice.dueAmount - (prior._sum.dueAdjusted || 0)));
}

// Returned goods give back the points that paid for them and take back the
// points they earned. Call BEFORE the new ReturnItem rows are written.
// Rounded on the running total so partial returns add up exactly.
async function reversePoints(tx, invoice, lines) {
  if (!invoice.customerId || !(invoice.pointsRedeemed || invoice.pointsEarned)) return;
  const lineValue = sum(invoice.items, (i) => i.total);
  if (lineValue <= 0) return;
  const byId = new Map(invoice.items.map((i) => [i.id, i]));
  const valueOf = (rows) => sum(rows, (r) => (byId.get(r.invoiceItemId).total / byId.get(r.invoiceItemId).quantity) * r.quantity);
  const prior = await tx.returnItem.findMany({ where: { invoiceItemId: { in: [...byId.keys()] } } });
  const before = valueOf(prior) / lineValue;
  const after = Math.min(1, before + valueOf(lines) / lineValue);
  const moved = (points) => Math.round(points * after) - Math.round(points * before);
  const delta = moved(invoice.pointsRedeemed) - moved(invoice.pointsEarned);
  if (!delta) return;
  const customer = await tx.customer.findUnique({ where: { id: invoice.customerId } });
  await tx.customer.update({ where: { id: customer.id }, data: { loyaltyPoints: Math.max(0, customer.loyaltyPoints + delta) } });
}

module.exports = { paidFraction, maxLineRefund, unpaidOnBill, reversePoints };
