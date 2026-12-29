// The tax engine. A product is taxed by the components of its tax class (GST,
// PST + QST, VAT…), or by its single rate when it has no class. Prices either
// include the tax (India, EU, Japan) or have it added at the till (US, Canada).
// Frontend mirror: frontend/lib/tax.ts.
const { roundMoney, currentDecimals } = require('./money');

function parseJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

const taxClassesOf = (settings) => (Array.isArray(settings?.taxClasses) ? settings.taxClasses : parseJson(settings?.taxClasses, []));

function componentsFor(product, settings, taxName) {
  if (!settings?.gstEnabled) return [];
  const cls = product.taxClass && taxClassesOf(settings).find((c) => c.code === product.taxClass);
  const list = cls ? cls.components : [{ name: taxName, rate: product.taxRate || 0 }];
  return list.filter((c) => c.rate > 0);
}

// Each component's share of the net amount. A compound component is charged on
// the net plus the components before it.
function shares(components) {
  let added = 0;
  return components.map((c) => {
    const part = (c.rate / 100) * (c.compound ? 1 + added : 1);
    added += part;
    return { name: c.name, rate: c.rate, part };
  });
}

/**
 * @param {Array<{amount:number, components:Array}>} lines  amount = what the price list says for the line, after discounts
 * @returns per line { total (what is charged, tax in), taxAmount, taxRate, taxes:[{name,rate,amount}] }
 */
function taxLines(lines, { inclusive = true, exempt = false, rounding = 'line' } = {}) {
  const worked = lines.map((l) => {
    const parts = shares(l.components);
    const sum = parts.reduce((s, p) => s + p.part, 0);
    const net = inclusive ? l.amount / (1 + sum) : l.amount;
    return { amount: l.amount, sum, net, raw: exempt ? [] : parts.map((p) => ({ name: p.name, rate: p.rate, value: net * p.part })) };
  });

  // Line rounding rounds each line's tax; bill rounding (Japan) rounds each
  // rate's total once and spreads it back over the lines.
  if (rounding === 'invoice') spread(worked);
  else {
    for (const w of worked) {
      const total = roundMoney(inclusive ? w.amount - w.net : w.net * w.sum);
      let used = 0;
      w.raw.forEach((t, i) => {
        // The last component takes the remainder, so the parts add up exactly.
        t.amount = i === w.raw.length - 1 ? roundMoney(total - used) : roundMoney(t.value);
        used += t.amount;
      });
    }
  }

  return worked.map((w) => {
    const taxes = w.raw.map(({ name, rate, amount }) => ({ name, rate, amount }));
    const taxAmount = roundMoney(taxes.reduce((s, t) => s + t.amount, 0));
    // Exempt with tax-inclusive prices: the customer pays the price without it.
    const total = exempt ? roundMoney(w.net) : roundMoney(inclusive ? w.amount : w.amount + taxAmount);
    return { total, taxAmount, taxRate: exempt ? 0 : Math.round(w.sum * 1e6) / 1e4, taxes };
  });
}

function spread(worked) {
  const unit = 10 ** -currentDecimals();
  const groups = new Map();
  for (const w of worked) {
    for (const t of w.raw) {
      const key = `${t.name}|${t.rate}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
  }
  for (const taxes of groups.values()) {
    const target = roundMoney(taxes.reduce((s, t) => s + t.value, 0));
    for (const t of taxes) t.amount = roundMoney(Math.floor(t.value / unit + 1e-7) * unit);
    let left = Math.round((target - taxes.reduce((s, t) => s + t.amount, 0)) / unit);
    for (const t of [...taxes].sort((a, b) => b.value - b.amount - (a.value - a.amount))) {
      if (left <= 0) break;
      t.amount = roundMoney(t.amount + unit);
      left -= 1;
    }
  }
}

// The tax rows printed on a bill: one per component and rate. India's GST is
// shown as its CGST and SGST halves.
function taxSummary(invoice, { splitGst = false, legacyName = 'Tax' } = {}) {
  const rows = new Map();
  let fromItems = 0;
  for (const item of invoice.items || []) {
    for (const t of parseJson(item.taxBreakdown, [])) {
      const key = `${t.name}|${t.rate}`;
      const row = rows.get(key) || { name: t.name, rate: t.rate, amount: 0 };
      row.amount = roundMoney(row.amount + t.amount);
      rows.set(key, row);
      fromItems = roundMoney(fromItems + t.amount);
    }
  }
  // Bills made before per-component records existed carry only the total.
  let list = rows.size && fromItems === roundMoney(invoice.taxAmount) ? [...rows.values()] : invoice.taxAmount > 0 ? [{ name: legacyName, rate: null, amount: invoice.taxAmount }] : [];
  if (splitGst) {
    const gst = list.filter((r) => r.name === 'GST');
    if (gst.length) {
      const total = roundMoney(gst.reduce((s, r) => s + r.amount, 0));
      const half = roundMoney(total / 2);
      list = [{ name: 'CGST', rate: null, amount: half }, { name: 'SGST', rate: null, amount: roundMoney(total - half) }, ...list.filter((r) => r.name !== 'GST')];
    }
  }
  const suffix = invoice.taxInclusive === false ? '' : ' (incl.)';
  return list.map((r) => ({ label: `${r.name}${r.rate == null || list.length === 1 ? '' : ` ${r.rate}%`}${suffix}`, amount: r.amount }));
}

module.exports = { parseJson, taxClassesOf, componentsFor, taxLines, taxSummary };
