const { getSettings } = require('./settings');

const { httpError } = require('./http');
const { r3 } = require('./qty');
const { OPEN_ORDER_STATUSES } = require('./statuses');

// The one place that decides whether stock may go below what is on hand.
// `available` is what can still be taken (on-hand, less anything reserved).
function lacksStock(settings, available, quantity) {
  return !settings?.allowNegativeStock && available + 1e-9 < quantity;
}

// Units held by open online orders. Every path that sells or removes stock
// must subtract these. An order being handed over is claimed (its status
// leaves the open set) before its goods are checked, so it never blocks itself.
async function reservedByProduct(db, productIds) {
  const rows = await db.orderItem.groupBy({
    by: ['productId'],
    where: { productId: { in: productIds }, order: { status: { in: OPEN_ORDER_STATUSES } } },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.productId, r3(r._sum.quantity || 0)]));
}

const availableOf = (product, reserved) => r3(product.stock - (reserved.get(product.id) || 0));

// Writes an absolute stock level for a product inside `tx`. A level below
// zero is refused unless the shop allows negative stock; otherwise it is
// clamped to zero. A *sale* (`keepReserved`) may not eat into units held for
// online orders either; a stock count correction may, because it records what
// is physically there. `insufficientMessage` is the 409 text the caller wants.
async function writeStockLevel(tx, product, next, insufficientMessage, { keepReserved = false } = {}) {
  const settings = await getSettings(tx);
  if (!settings?.allowNegativeStock) {
    const floor = keepReserved ? (await reservedByProduct(tx, [product.id])).get(product.id) || 0 : 0;
    if (next + 1e-9 < floor) throw httpError(floor ? `${insufficientMessage}; ${floor} held for online orders` : insufficientMessage, 409);
  }
  return tx.product.update({ where: { id: product.id }, data: { stock: Math.max(0, r3(next)) } });
}

// Total quantity asked for per product across a bill's lines, so the same
// product repeated on several lines is checked against stock once, as a whole.
function quantityByProduct(items) {
  const totals = new Map();
  for (const { productId, quantity } of items) totals.set(productId, r3((totals.get(productId) || 0) + quantity));
  return totals;
}

module.exports = { lacksStock, reservedByProduct, availableOf, writeStockLevel, quantityByProduct };
