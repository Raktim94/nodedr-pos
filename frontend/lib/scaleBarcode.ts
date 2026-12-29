// Barcodes printed by label scales: an EAN-13 carrying an item code plus the
// weighed amount or its price. The layout differs between shops and scale
// makes, so it is described by a template, one letter per digit:
//   digits = fixed prefix, I = item code, W = grams, P = price (2 decimals),
//   X = ignored, C = the EAN check digit.  Example: 21IIIIIWWWWWC
export interface ScaleBarcode {
  item: string;
  weightKg?: number;
  price?: number;
}

function validEan13(code: string) {
  if (!/^\d{13}$/.test(code)) return false;
  const sum = [...code.slice(0, 12)].reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

export function parseScaleBarcode(code: string, templates: string[]): ScaleBarcode | null {
  if (!validEan13(code)) return null;
  for (const template of templates) {
    const prefix = /^\d*/.exec(template)![0];
    if (template.length !== 13 || !code.startsWith(prefix)) continue;
    const pick = (letter: string) => [...template].map((c, i) => (c === letter ? code[i] : "")).join("");
    const item = pick("I");
    const weight = pick("W");
    const price = pick("P");
    const amount = Number(weight || price);
    if (!item || !amount) continue;
    return weight ? { item, weightKg: amount / 1000 } : { item, price: amount / 100 };
  }
  return null;
}

/** Item codes to try in the catalogue: as printed, then without leading zeros. */
export const itemCandidates = (item: string) => [...new Set([item, item.replace(/^0+/, "")])].filter(Boolean);
