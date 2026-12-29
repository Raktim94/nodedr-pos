// What differs between markets, chosen once at setup. Every value is a default
// the shop can change; nothing country-specific is hard-coded elsewhere.
const gst = (code, name, rate, label = 'GST') => ({ code, name, components: [{ name: label, rate }] });
const cls = (code, name, components) => ({ code, name, components: components.map(([n, rate, compound]) => ({ name: n, rate, ...(compound ? { compound: true } : {}) })) });

const M = {
  CASH: { code: 'CASH', label: 'Cash' },
  CARD: { code: 'CARD', label: 'Card' },
  UPI: { code: 'UPI', label: 'UPI' },
};
const method = (code, label) => ({ code, label });

const base = { taxMode: 'inclusive', taxRounding: 'line', cashRounding: 0, taxName: 'Tax', taxIdLabel: 'Tax ID', taxClasses: [], paymentMethods: [M.CASH, M.CARD] };
const pack = (code, name, currencyCode, locale, extra) => ({ ...base, code, name, currencyCode, locale, ...extra });

const PACKS = [
  pack('IN', 'India', 'INR', 'en-IN', { taxName: 'GST', taxIdLabel: 'GSTIN', taxIdPattern: '^[0-9A-Z]{15}$', paymentMethods: [M.CASH, M.UPI, M.CARD], taxClasses: [0, 5, 18, 40].map((r) => gst(`GST${r}`, `GST ${r}%`, r)) }),
  pack('ES', 'Spain', 'EUR', 'es-ES', { taxName: 'IVA', taxIdLabel: 'NIF', paymentMethods: [M.CASH, M.CARD, method('BIZUM', 'Bizum')], taxClasses: [21, 10, 4].map((r) => gst(`IVA${r}`, `IVA ${r}%`, r, 'IVA')) }),
  pack('US', 'United States', 'USD', 'en-US', { taxMode: 'exclusive', taxName: 'Sales tax', taxIdLabel: 'EIN' }),
  pack('CA', 'Canada', 'CAD', 'en-CA', { taxMode: 'exclusive', taxName: 'GST', taxIdLabel: 'BN', cashRounding: 0.05, paymentMethods: [M.CASH, M.CARD, method('INTERAC', 'Interac')], taxClasses: [cls('GST', 'GST 5%', [['GST', 5]]), cls('HST_ON', 'Ontario HST 13%', [['HST', 13]]), cls('QC', 'Quebec GST + QST', [['GST', 5], ['QST', 9.975]]), cls('BC', 'British Columbia GST + PST', [['GST', 5], ['PST', 7]])] }),
  pack('GB', 'United Kingdom', 'GBP', 'en-GB', { taxName: 'VAT', taxIdLabel: 'VAT number', taxClasses: [20, 5].map((r) => gst(`VAT${r}`, `VAT ${r}%`, r, 'VAT')) }),
  pack('DE', 'Germany', 'EUR', 'de-DE', { taxName: 'MwSt.', taxIdLabel: 'USt-IdNr.', taxClasses: [19, 7].map((r) => gst(`MWST${r}`, `MwSt. ${r}%`, r, 'MwSt.')) }),
  pack('FR', 'France', 'EUR', 'fr-FR', { taxName: 'TVA', taxIdLabel: 'SIRET', taxClasses: [20, 10, 5.5].map((r) => gst(`TVA${r}`, `TVA ${r}%`, r, 'TVA')) }),
  pack('JP', 'Japan', 'JPY', 'ja-JP', { taxName: 'Consumption tax', taxRounding: 'invoice', taxIdLabel: 'Registration number', paymentMethods: [M.CASH, M.CARD, method('PAYPAY', 'PayPay')], taxClasses: [gst('STD', 'Standard 10%', 10, 'Consumption tax'), gst('REDUCED', 'Reduced 8%', 8, 'Consumption tax')] }),
  pack('AE', 'United Arab Emirates', 'AED', 'en-AE', { taxName: 'VAT', taxIdLabel: 'TRN', taxClasses: [gst('VAT5', 'VAT 5%', 5, 'VAT')] }),
  pack('SA', 'Saudi Arabia', 'SAR', 'en-SA', { taxName: 'VAT', taxIdLabel: 'VAT number', paymentMethods: [M.CASH, M.CARD, method('MADA', 'mada')], taxClasses: [gst('VAT15', 'VAT 15%', 15, 'VAT')] }),
  pack('KW', 'Kuwait', 'KWD', 'en-KW', {}),
  pack('AU', 'Australia', 'AUD', 'en-AU', { taxName: 'GST', taxIdLabel: 'ABN', cashRounding: 0.05, taxClasses: [gst('GST10', 'GST 10%', 10)] }),
  pack('NZ', 'New Zealand', 'NZD', 'en-NZ', { taxName: 'GST', taxIdLabel: 'GST number', cashRounding: 0.1, taxClasses: [gst('GST15', 'GST 15%', 15)] }),
  pack('SG', 'Singapore', 'SGD', 'en-SG', { taxName: 'GST', taxIdLabel: 'UEN', cashRounding: 0.05, paymentMethods: [M.CASH, M.CARD, method('PAYNOW', 'PayNow')], taxClasses: [gst('GST9', 'GST 9%', 9)] }),
  pack('BR', 'Brazil', 'BRL', 'pt-BR', { taxIdLabel: 'CNPJ', paymentMethods: [M.CASH, M.CARD, method('PIX', 'Pix')] }),
  pack('KE', 'Kenya', 'KES', 'en-KE', { taxName: 'VAT', taxIdLabel: 'KRA PIN', paymentMethods: [M.CASH, M.CARD, method('MPESA', 'M-Pesa')], taxClasses: [gst('VAT16', 'VAT 16%', 16, 'VAT')] }),
  pack('OTHER', 'Other country', 'USD', 'en-US', {}),
];

const BY_CODE = new Map(PACKS.map((p) => [p.code, p]));
const packByCode = (code) => BY_CODE.get(code) || BY_CODE.get('OTHER');

// Shops set up before country packs have no region: infer it, and keep offering
// the three payment methods they always had.
const LEGACY_REGION = { INR: 'IN', AUD: 'AU', NZD: 'NZ', SGD: 'SG', CAD: 'CA', GBP: 'GB', JPY: 'JP', AED: 'AE', SAR: 'SA', KWD: 'KW', BRL: 'BR', KES: 'KE', USD: 'US' };
const regionOf = (shop) => shop?.region || (shop?.vfEnabled ? 'ES' : LEGACY_REGION[shop?.currencyCode] || 'OTHER');
const packOf = (shop) => packByCode(regionOf(shop));

const LEGACY_METHODS = [M.CASH, M.UPI, M.CARD];
function paymentMethodsOf(shop) {
  let list = shop?.paymentMethods;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = null;
    }
  }
  return Array.isArray(list) && list.length ? list : LEGACY_METHODS;
}

module.exports = { PACKS, packByCode, regionOf, packOf, paymentMethodsOf };
