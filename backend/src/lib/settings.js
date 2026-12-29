const prisma = require('./prisma');
const { setCurrency } = require('./money');

// ShopSettings is a single-row table; every reader goes through here so that
// assumption lives in one place. Pass a transaction client to read inside it.
// Reading (or writing) it also tells lib/money.js the currency's decimals.
async function getSettings(db = prisma) {
  const settings = await db.shopSettings.findFirst();
  if (settings) setCurrency(settings.currencyCode);
  return settings;
}

module.exports = { getSettings };
