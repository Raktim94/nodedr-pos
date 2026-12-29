import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { quoteSale } from "../lib/quote.ts";
import { setMoneyDecimals } from "../lib/format.ts";

const require = createRequire(import.meta.url);
const { computeSale } = require("../../backend/src/lib/pricing.js");
const { setCurrency } = require("../../backend/src/lib/money.js");

// The till's preview must equal the bill the server writes.
test("the till preview matches the server for every tax and currency setup", () => {
  const qc = { code: "QC", name: "Quebec", components: [{ name: "GST", rate: 5 }, { name: "QST", rate: 9.975 }] };
  const prices = [0.99, 10.02, 19.99, 105, 1234.567];
  for (const [currencyCode, decimals] of [["INR", 2], ["JPY", 0], ["KWD", 3]] as const) {
    setMoneyDecimals(decimals);
    setCurrency(currencyCode);
    for (const taxMode of ["inclusive", "exclusive"] as const)
      for (const taxRounding of ["line", "invoice"] as const)
        for (const exempt of [false, true])
          for (const discount of [0, 7.5]) {
            const settings = { gstEnabled: true, taxMode, taxRounding, taxClasses: [qc], loyaltyEnabled: false, currencyCode, region: "CA", taxName: "GST" };
            const cart = prices.map((sellingPrice, i) => ({ product: { id: i + 1, name: "p", sellingPrice, taxRate: 18, taxClass: i % 2 ? "QC" : null, discountType: null, discountValue: 0 }, quantity: i + 1 }));
            const server = computeSale(cart, { discountType: discount ? "percent" : null, discountValue: discount, settings, exempt });
            const till = quoteSale({ cart: cart as never, discountType: discount ? "percent" : null, discountValue: discount, pointsRedeemed: 0, settings: settings as never, exempt });
            assert.deepEqual(
              [till.subtotal, till.discountAmount, till.taxAmount, till.total],
              [server.subtotal, server.discountAmount, server.taxAmount, server.totalAmount],
              JSON.stringify({ currencyCode, taxMode, taxRounding, exempt, discount })
            );
          }
  }
});
