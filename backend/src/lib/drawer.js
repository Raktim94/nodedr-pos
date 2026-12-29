const prisma = require('./prisma');
const { isCashBill } = require('./tenders');

// An automatic open belongs to a bill that was just made.
const SALE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Claims the one automatic drawer open of a new cash bill and records it.
 * Returns the event, or null when this bill must not open the drawer (no
 * drawer, not cash, an old bill being reprinted, or already opened).
 */
async function claimSaleOpen(shop, invoice, user) {
  if (!opensDrawer(shop, invoice) || Date.now() - new Date(invoice.createdAt).getTime() > SALE_WINDOW_MS) return null;
  try {
    return await prisma.drawerEvent.create({ data: { userId: user.id, userName: user.name, invoiceId: invoice.id } });
  } catch (err) {
    if (err.code === 'P2002') return null;
    throw err;
  }
}

// The printer never got the pulse, so a retry may still open the drawer.
const releaseOpen = (event) => (event ? prisma.drawerEvent.delete({ where: { id: event.id } }) : null);

const opensDrawer = (shop, invoice) => Boolean(shop?.cashDrawer && invoice && isCashBill(invoice));

module.exports = { claimSaleOpen, releaseOpen, opensDrawer };
