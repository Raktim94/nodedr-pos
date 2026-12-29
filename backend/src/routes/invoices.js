const express = require('express');
const prisma = require('../lib/prisma');
const { requireAuth, requirePerm, verifyPassword, hasPerm } = require('../middleware/auth');
const { roundMoney } = require('../lib/money');
const { checkoutSchema, performCheckout } = require('../lib/checkout');

const { invoiceFor } = require('../lib/serialize');
const { csvCell } = require('../lib/format');
const { salesShares } = require('../lib/tenders');
const router = express.Router();
router.use(requireAuth);

// POST /api/invoices — finalize a sale (see lib/checkout.js: everything
// money-related is computed server-side; fully transactional).
router.post('/', async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input', details: parsed.error.flatten() });
  }
  const body = parsed.data;

  // Step-up re-auth: only a bill that actually returns/refunds something
  // needs the password re-confirmed — the overwhelming majority of
  // checkouts are plain sales and must not be interrupted by this.
  if (body.returns.length > 0) {
    if (!hasPerm(req.user, 'returns')) return res.status(403).json({ error: "You don't have permission to process returns", code: 'PERMISSION_DENIED' });
    const ok = await verifyPassword(req.user.id, req.body?.confirmPassword);
    if (!ok) {
      return res.status(401).json({ error: 'Confirm your password to process this refund', code: 'PASSWORD_CONFIRM_REQUIRED' });
    }
  }

  try {
    const { invoice } = await performCheckout(body, { source: 'POS', cashierName: req.user.name, user: req.user });
    res.status(201).json(invoiceFor(req.user, invoice));
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: err.message || 'Checkout failed', ...(err.code && typeof err.code === 'string' && err.code.includes('_') ? { code: err.code } : {}) });
  }
});

// GET /api/invoices?q=&from=&to=
router.get('/', async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  const where = q
    ? { OR: [{ invoiceNumber: { contains: q } }, { customerName: { contains: q } }, { customerPhone: { contains: q } }] }
    : undefined;
  const invoices = await prisma.invoice.findMany({ where, orderBy: { createdAt: 'desc' }, take: 300 });
  res.json(invoices);
});

// GET /api/invoices/summary — dashboard totals for today
router.get('/summary', requirePerm('reports'), async (req, res) => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const [todays, all, todayReturns, allReturns] = await Promise.all([
    prisma.invoice.findMany({ where: { createdAt: { gte: start } } }),
    prisma.invoice.aggregate({ _sum: { totalAmount: true }, _count: true }),
    prisma.return.aggregate({ where: { createdAt: { gte: start } }, _sum: { totalRefund: true } }),
    prisma.return.aggregate({ _sum: { totalRefund: true } }),
  ]);
  const todaysRevenue = roundMoney(todays.reduce((s, i) => s + i.totalAmount, 0) - (todayReturns._sum.totalRefund || 0));
  res.json({
    todaysCount: todays.length,
    todaysRevenue,
    totalSales: all._count,
    totalRevenue: roundMoney((all._sum.totalAmount || 0) - (allReturns._sum.totalRefund || 0)),
  });
});

// Calendar-day key in the server's local timezone. Using toISOString().slice(0, 10)
// here would convert to UTC first — in any timezone ahead of UTC (e.g. IST,
// UTC+5:30) that silently shifts "today" back a day, so a bucket built from
// local midnight and a bucket looked up from an invoice's own timestamp would
// key to DIFFERENT dates and every invoice would land outside the whole
// window (see git history for the bug this replaced: every invoice missed
// every bucket, so the trend chart always showed "not enough sales").
function localDateKey(d) {
  const dt = new Date(d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

const localDateTime = (d) => `${localDateKey(d)} ${new Date(d).toTimeString().slice(0, 8)}`;

// GET /api/invoices/analytics — feeds the dashboard charts: revenue trend
// over the last 14 days, top-selling products, and payment method mix.
router.get('/analytics', requirePerm('reports'), async (req, res) => {
  const since = new Date();
  since.setDate(since.getDate() - 13);
  since.setHours(0, 0, 0, 0);

  const [recent, returned, topItems, byMethod, returnedItems, returnsWithSale, splitBills] = await Promise.all([
    prisma.invoice.findMany({
      where: { createdAt: { gte: since } },
      select: { createdAt: true, totalAmount: true, paymentMethod: true },
    }),
    prisma.return.findMany({ where: { createdAt: { gte: since } }, select: { createdAt: true, totalRefund: true } }),
    prisma.invoiceItem.groupBy({
      by: ['productId', 'name'],
      _sum: { quantity: true, total: true },
    }),
    prisma.invoice.groupBy({
      by: ['paymentMethod'],
      _sum: { totalAmount: true },
      _count: true,
    }),
    prisma.returnItem.groupBy({ by: ['productId', 'name'], _sum: { quantity: true, refundAmount: true } }),
    prisma.return.findMany({ select: { totalRefund: true, invoice: { select: { paymentMethod: true, totalAmount: true, id: true, payments: true } } } }),
    prisma.invoice.findMany({ where: { paymentMethod: 'SPLIT' }, select: { paymentMethod: true, totalAmount: true, payments: true } }),
  ]);

  const trendMap = new Map();
  for (let i = 0; i < 14; i++) {
    const d = new Date(since);
    d.setDate(d.getDate() + i);
    const key = localDateKey(d);
    trendMap.set(key, { date: key, revenue: 0, count: 0 });
  }
  for (const inv of recent) {
    const key = localDateKey(inv.createdAt);
    const bucket = trendMap.get(key);
    if (bucket) {
      bucket.revenue = roundMoney(bucket.revenue + inv.totalAmount);
      bucket.count += 1;
    }
  }

  for (const r of returned) {
    const bucket = trendMap.get(localDateKey(r.createdAt));
    if (bucket) bucket.revenue = roundMoney(bucket.revenue - r.totalRefund);
  }

  res.json({
    trend: Array.from(trendMap.values()),
    topProducts: netTopProducts(topItems, returnedItems),
    paymentMethods: netPaymentMethods(byMethod, returnsWithSale, splitBills),
  });
});

// Best sellers after returns: a product sold and brought back did not sell.
function netTopProducts(sold, returned) {
  const key = (r) => `${r.productId}\u0000${r.name}`;
  const back = new Map(returned.map((r) => [key(r), r._sum]));
  return sold
    .map((r) => ({
      name: r.name,
      quantity: Math.round(((r._sum.quantity || 0) - (back.get(key(r))?.quantity || 0)) * 1000) / 1000,
      revenue: roundMoney((r._sum.total || 0) - (back.get(key(r))?.refundAmount || 0)),
    }))
    .filter((r) => r.quantity > 0)
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 10);
}

// The payment mix after returns, counted against how the original bill was
// paid; a split bill is shared between its methods. A bill refunded in full
// drops out of the count as well.
function netPaymentMethods(byMethod, returns, splitBills) {
  const mix = new Map(byMethod.filter((m) => m.paymentMethod !== 'SPLIT').map((m) => [m.paymentMethod, { count: m._count, revenue: m._sum.totalAmount || 0 }]));
  const entry = (method) => {
    if (!mix.has(method)) mix.set(method, { count: 0, revenue: 0 });
    return mix.get(method);
  };
  for (const bill of splitBills) {
    for (const share of salesShares(bill)) {
      const m = entry(share.method);
      m.count += 1;
      m.revenue += share.amount;
    }
  }
  const perBill = new Map();
  for (const r of returns) {
    const bill = perBill.get(r.invoice.id) ?? { ...r.invoice, refunded: 0 };
    bill.refunded += r.totalRefund;
    perBill.set(r.invoice.id, bill);
  }
  for (const bill of perBill.values()) {
    const full = bill.refunded + 0.0005 >= bill.totalAmount;
    for (const share of salesShares(bill)) {
      const m = mix.get(share.method);
      if (!m) continue;
      m.revenue -= bill.totalAmount > 0 ? (bill.refunded * share.amount) / bill.totalAmount : 0;
      if (full) m.count -= 1;
    }
  }
  return [...mix]
    .map(([method, m]) => ({ method, count: m.count, revenue: roundMoney(m.revenue) }))
    .filter((m) => m.count > 0 || m.revenue > 0);
}

// GET /api/invoices/export.csv?from=&to= — one row per invoice. Defaults to
// all invoices; from/to (ISO dates) narrow the range for a period report.
router.get('/export.csv', requirePerm('reports'), async (req, res) => {
  const where = {};
  if (req.query.from || req.query.to) {
    where.createdAt = {};
    // A bare date means the whole local day, so `to` includes that day's bills.
    const bound = (value, endOfDay) => {
      const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}` : value);
      return Number.isNaN(d.getTime()) ? undefined : d;
    };
    if (req.query.from) where.createdAt.gte = bound(req.query.from, false);
    if (req.query.to) where.createdAt.lte = bound(req.query.to, true);
  }
  const invoices = await prisma.invoice.findMany({ where, orderBy: { createdAt: 'desc' }, include: { payments: true } });

  const header = [
    'Invoice Number',
    'Date',
    'Customer',
    'Phone',
    'Payment Method',
    'Subtotal',
    'Discount',
    'Tax',
    'Loyalty Discount',
    'Total',
    'Amount Paid',
    'Change Due',
  ];
  const rows = invoices.map((inv) => [
    inv.invoiceNumber,
    localDateTime(inv.createdAt), // shop time, the same clock the from/to filter uses
    inv.customerName,
    inv.customerPhone || '',
    inv.payments.length ? inv.payments.map((p) => `${p.method} ${p.amount}`).join(' + ') : inv.paymentMethod,
    inv.subtotal,
    inv.discountAmount,
    inv.taxAmount,
    inv.loyaltyDiscount,
    inv.totalAmount,
    inv.amountPaid,
    inv.changeDue,
  ]);
  const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sales-export-${localDateKey(new Date())}.csv"`);
  res.send(csv);
});

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid invoice id' });
  const invoice = await prisma.invoice.findUnique({ where: { id }, include: { items: true, payments: true } });
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  res.json(invoiceFor(req.user, invoice));
});

module.exports = router;
