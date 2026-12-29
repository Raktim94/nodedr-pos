// Money is rounded and printed with the shop currency's own number of decimals
// (ISO 4217): none for yen or won, three for Gulf dinars, two for most others.
// One server serves one shop, so the currency is process-wide; lib/settings.js
// keeps it current.
const ZERO_DECIMALS = new Set(['CLP', 'JPY', 'KRW', 'VND']);
const THREE_DECIMALS = new Set(['BHD', 'JOD', 'KWD', 'OMR']);

const decimalsFor = (code) => (ZERO_DECIMALS.has(code) ? 0 : THREE_DECIMALS.has(code) ? 3 : 2);

let decimals = 2;
const setCurrency = (code) => {
  decimals = decimalsFor(code);
};
const currentDecimals = () => decimals;

function roundTo(n, places) {
  const f = 10 ** places;
  return Math.round((n + Math.sign(n) * Number.EPSILON) * f) / f;
}
const roundMoney = (n) => roundTo(n, decimals);
// Percentages, weights and other non-money figures.
const round2 = (n) => roundTo(n, 2);
const formatAmount = (n) => Number(n).toFixed(decimals);

// Countries without small coins round the cash total to the nearest coin.
function roundCash(amount, increment) {
  if (!(increment > 0)) return roundMoney(amount);
  return roundMoney(Math.round(amount / increment + 1e-9) * increment);
}

module.exports = { decimalsFor, setCurrency, currentDecimals, roundTo, roundMoney, round2, formatAmount, roundCash };
