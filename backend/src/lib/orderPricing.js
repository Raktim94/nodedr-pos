// What an online order costs. Used by the cart quote and by order creation, so
// the total a shopper is shown is the total the order gets.
const { computeSale } = require('./pricing');
const { roundMoney } = require('./money');

/** @param lines [{ product, quantity }] */
function priceOrder(lines, { settings, fulfilment = 'PICKUP', storeRules = true }) {
  const sale = computeSale(lines, { settings: settings || {} });
  const goods = sale.totalAmount;
  const freeAbove = settings?.freeDeliveryAbove || 0;
  const charged = storeRules && fulfilment === 'DELIVERY' && !(freeAbove > 0 && goods >= freeAbove);
  const deliveryFee = charged ? roundMoney(settings?.deliveryFee || 0) : 0;
  const minOrderValue = storeRules ? settings?.minOrderValue || 0 : 0;
  return {
    items: sale.items,
    subtotal: sale.subtotal,
    taxAmount: sale.taxAmount,
    taxInclusive: sale.taxInclusive,
    deliveryFee,
    total: roundMoney(goods + deliveryFee),
    minOrderValue,
    belowMinimum: goods < minOrderValue,
  };
}

module.exports = { priceOrder };
