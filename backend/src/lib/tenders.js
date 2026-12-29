// How a bill was paid. Only split bills store payment rows; every other bill
// has one tender named by paymentMethod.
const { roundMoney } = require('./money');

const isCashBill = (invoice) => invoice.paymentMethod === 'CASH' || Boolean(invoice.payments?.some((p) => p.method === 'CASH'));

// Money received for this bill, by method (goods plus any old due cleared).
const tendersOf = (invoice) =>
  invoice.payments?.length ? invoice.payments.map((p) => ({ method: p.method, amount: p.amount, reference: p.reference })) : [{ method: invoice.paymentMethod, amount: roundMoney(invoice.amountPaid + (invoice.previousDuePaid || 0)) }];

// The bill's sales value shared between its payment methods.
function salesShares(invoice) {
  if (!invoice.payments?.length) return [{ method: invoice.paymentMethod, amount: invoice.totalAmount }];
  const paid = invoice.payments.reduce((s, p) => s + p.amount, 0);
  let left = invoice.totalAmount;
  return invoice.payments.map((p, i) => {
    const amount = i === invoice.payments.length - 1 ? roundMoney(left) : roundMoney((invoice.totalAmount * p.amount) / paid);
    left -= amount;
    return { method: p.method, amount };
  });
}

module.exports = { isCashBill, tendersOf, salesShares };
