// Mirrors backend/src/lib/tax.js so the till shows the same figures the server
// will bill. The server always recomputes.
import { moneyDecimals, roundMoney } from "./format.ts";

export interface TaxComponent {
  name: string;
  rate: number;
  compound?: boolean;
}
export interface TaxClass {
  code: string;
  name: string;
  components: TaxComponent[];
}
export interface TaxedLine {
  total: number;
  taxAmount: number;
  taxRate: number;
}

export function componentsFor(
  product: { taxRate: number; taxClass?: string | null },
  settings: { gstEnabled?: boolean; taxClasses?: TaxClass[]; taxName?: string } | undefined
): TaxComponent[] {
  if (!settings?.gstEnabled) return [];
  const cls = product.taxClass ? settings.taxClasses?.find((c) => c.code === product.taxClass) : undefined;
  const list = cls ? cls.components : [{ name: settings.taxName ?? "Tax", rate: product.taxRate || 0 }];
  return list.filter((c) => c.rate > 0);
}

export function taxLines(
  lines: { amount: number; components: TaxComponent[] }[],
  { inclusive = true, exempt = false, rounding = "line" }: { inclusive?: boolean; exempt?: boolean; rounding?: string } = {}
): TaxedLine[] {
  const worked = lines.map((l) => {
    let added = 0;
    const parts = l.components.map((c) => {
      const part = (c.rate / 100) * (c.compound ? 1 + added : 1);
      added += part;
      return { key: `${c.name}|${c.rate}`, part };
    });
    const net = inclusive ? l.amount / (1 + added) : l.amount;
    return { amount: l.amount, sum: added, net, raw: exempt ? [] : parts.map((p) => ({ key: p.key, value: net * p.part, amount: 0 })) };
  });

  if (rounding === "invoice") {
    const unit = 10 ** -moneyDecimals();
    const groups = new Map<string, { value: number; amount: number }[]>();
    for (const w of worked) for (const t of w.raw) groups.set(t.key, [...(groups.get(t.key) ?? []), t]);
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
  } else {
    for (const w of worked) {
      const total = roundMoney(inclusive ? w.amount - w.net : w.net * w.sum);
      let used = 0;
      w.raw.forEach((t, i) => {
        t.amount = i === w.raw.length - 1 ? roundMoney(total - used) : roundMoney(t.value);
        used += t.amount;
      });
    }
  }

  return worked.map((w) => {
    const taxAmount = roundMoney(w.raw.reduce((s, t) => s + t.amount, 0));
    const total = exempt ? roundMoney(w.net) : roundMoney(inclusive ? w.amount : w.amount + taxAmount);
    return { total, taxAmount, taxRate: exempt ? 0 : Math.round(w.sum * 1e6) / 1e4 };
  });
}
