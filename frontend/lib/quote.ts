import type { CartItem, Product, ShopSettings } from "./types";
import { roundMoney } from "./format.ts";
import { componentsFor, taxLines, type TaxedLine } from "./tax.ts";

// A product's standing per-product discount (set in Inventory) is applied
// before anything else — this is the price actually charged for one unit.
// Mirrors backend/src/lib/pricing.js's `effectivePrice` exactly.
export function effectivePrice(product: Product): number {
  const { discountType, discountValue } = product;
  if (!discountType || !discountValue) return product.sellingPrice;
  if (discountType === "percent") {
    const pct = Math.min(100, Math.max(0, discountValue));
    return roundMoney(product.sellingPrice * (1 - pct / 100));
  }
  const amt = Math.min(product.sellingPrice, Math.max(0, discountValue));
  return roundMoney(product.sellingPrice - amt);
}

export interface QuoteInput {
  cart: CartItem[];
  discountType: "percent" | "amount" | null;
  discountValue: number;
  pointsRedeemed: number;
  settings: ShopSettings | undefined;
  exempt?: boolean;
}

export interface Quote {
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  loyaltyDiscount: number;
  total: number;
  pointsEarned: number;
  /** One per cart line, in the same order. */
  lines: TaxedLine[];
}

// Client-side preview of the sale totals. Mirrors the backend pricing engine
// (backend/src/lib/pricing.js) so the cashier sees accurate numbers before
// checkout — the server always recomputes authoritatively on submit.
export function quoteSale({ cart, discountType, discountValue, pointsRedeemed, settings, exempt = false }: QuoteInput): Quote {
  const inclusive = settings?.taxMode !== "exclusive";
  const effectivePrices = cart.map((c) => effectivePrice(c.product));
  const bases = cart.map((c, i) => roundMoney(effectivePrices[i] * c.quantity));
  const subtotal = roundMoney(bases.reduce((a, b) => a + b, 0));

  let discountAmount = 0;
  if (discountType === "percent") discountAmount = roundMoney(subtotal * (Math.min(discountValue, 100) / 100));
  else if (discountType === "amount") discountAmount = roundMoney(Math.min(discountValue, subtotal));
  discountAmount = Math.max(0, Math.min(discountAmount, subtotal));

  const lines = taxLines(
    cart.map((c, i) => {
      const share = subtotal > 0 ? bases[i] / subtotal : 0;
      return { amount: roundMoney(bases[i] - roundMoney(discountAmount * share)), components: componentsFor(c.product, settings) };
    }),
    { inclusive, exempt, rounding: settings?.taxRounding }
  );
  const taxAmount = roundMoney(lines.reduce((s, l) => s + l.taxAmount, 0));

  const loyaltyEnabled = !!settings?.loyaltyEnabled;
  const pointValue = loyaltyEnabled ? settings!.pointValue || 0 : 0;
  const preLoyalty = inclusive && !exempt ? roundMoney(subtotal - discountAmount) : roundMoney(lines.reduce((s, l) => s + l.total, 0));
  let loyaltyDiscount = roundMoney(Math.max(0, Math.floor(pointsRedeemed)) * pointValue);
  if (loyaltyDiscount > preLoyalty) loyaltyDiscount = preLoyalty;

  const total = roundMoney(preLoyalty - loyaltyDiscount);
  const pointsPerUnit = loyaltyEnabled ? settings!.pointsPerUnit || 0 : 0;
  const pointsEarned = loyaltyEnabled ? Math.floor(total * pointsPerUnit) : 0;

  return { subtotal, discountAmount, taxAmount, loyaltyDiscount, total, pointsEarned, lines };
}
