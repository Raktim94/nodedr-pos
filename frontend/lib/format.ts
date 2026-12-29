// Formats a numeric amount with the shop's currency symbol. Kept trivial and
// symbol-based (rather than Intl locale currency) so the shop's chosen symbol
// always renders exactly as configured, including "Rs.".
export const DEFAULT_CURRENCY_SYMBOL = "Rs.";

// The symbol every screen shows before the shop settings have loaded (or when
// none is configured).
export const currencySymbolOf = (shop: { currencySymbol?: string | null } | null | undefined): string =>
  shop?.currencySymbol || DEFAULT_CURRENCY_SYMBOL;

// The shop currency's decimals (0 for yen, 3 for Gulf dinars), taken from the
// settings when they load. Mirrors backend/src/lib/money.js.
let decimals = 2;
export const setMoneyDecimals = (n: number | undefined) => {
  decimals = n ?? 2;
};
export const moneyDecimals = () => decimals;

export function roundTo(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round((n + Math.sign(n) * Number.EPSILON) * f) / f;
}
export const roundMoney = (n: number) => roundTo(n, decimals);
export const formatAmount = (n: number) => (Number.isFinite(n) ? n : 0).toFixed(decimals);
export const formatMoney = (amount: number, symbol = DEFAULT_CURRENCY_SYMBOL): string => `${symbol} ${formatAmount(amount)}`;
export const roundCash = (amount: number, increment: number) => (increment > 0 ? roundMoney(Math.round(amount / increment + 1e-9) * increment) : roundMoney(amount));
