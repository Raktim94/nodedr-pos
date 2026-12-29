import { roundCash, roundMoney } from "./format.ts";

export interface SettleInput {
  /** Sale total after discounts and tax (from quoteSale). */
  saleTotal: number;
  /** Refund value of the returns queued on this bill. */
  returnTotal: number;
  /** Store credit the customer has, and whether the cashier is spending it. */
  creditAvail: number;
  useCredit: boolean;
  /** Old due being folded into this bill (already capped at what is owed). */
  dueToClear: number;
  paymentMethod: string;
  /** Cash handed over, as typed (CASH only). */
  amountPaid: string | number;
  /** Split tender: what each method is paying. Replaces paymentMethod/amountPaid. */
  split?: { method: string; amount: number }[];
  /** Nearest coin for cash totals; 0 for none. */
  cashRounding?: number;
}

// Mirrors backend/src/routes/invoices.js: every source of money on the bill
// (tendered cash, and any gross refund from returns/credit) goes into one
// pool, allocated goods first, then the old due, then whatever is left is
// change or refund. Positive net bill → the customer pays; negative → the shop
// owes them.
export function settleBill(i: SettleInput) {
  const creditUse = i.useCredit ? roundMoney(Math.min(i.creditAvail, Math.max(0, i.saleTotal - i.returnTotal))) : 0;
  const netBill = roundMoney(i.saleTotal - i.returnTotal - creditUse);
  let payable = Math.max(0, netBill);
  const splitSum = (cash: boolean) => roundMoney((i.split ?? []).filter((p) => (p.method === "CASH") === cash).reduce((s, p) => s + p.amount, 0));
  const nonCash = i.split ? splitSum(false) : 0;
  const paysCash = i.split ? i.split.some((p) => p.method === "CASH" && p.amount > 0) : i.paymentMethod === "CASH";
  let rounding = 0;
  if (paysCash && (i.cashRounding ?? 0) > 0 && roundMoney(payable - nonCash) > 0) {
    const cashDue = roundMoney(payable - nonCash);
    rounding = roundMoney(roundCash(cashDue, i.cashRounding!) - cashDue);
    payable = roundMoney(payable + rounding);
  }
  const grossRefund = Math.max(0, roundMoney(-netBill));

  const received = i.split ? roundMoney(splitSum(true) + nonCash) : Number(i.amountPaid) || 0;
  const tenderedCash = i.split || i.paymentMethod === "CASH" ? received : payable + i.dueToClear;
  const pool = roundMoney(tenderedCash + grossRefund);
  const amountAppliedToGoods = roundMoney(Math.min(pool, payable));
  const afterGoods = roundMoney(Math.max(0, pool - amountAppliedToGoods));
  const duePaidFinal = roundMoney(Math.min(i.dueToClear, afterGoods));
  const leftover = roundMoney(Math.max(0, afterGoods - duePaidFinal));
  const changeDue = grossRefund > 0 ? 0 : leftover;
  const refundValue = grossRefund > 0 ? leftover : 0;

  // "Paid in full" convenience total: goods + due, assuming fresh cash rather
  // than drawing the due-clear out of a refund.
  const collectTotal = roundMoney(payable + i.dueToClear);
  const shortNow =
    (i.split || i.paymentMethod === "CASH") && received > 0 && grossRefund === 0
      ? Math.max(0, roundMoney(collectTotal - received))
      : 0;

  return { creditUse, netBill, payable, grossRefund, tenderedCash, amountAppliedToGoods, duePaidFinal, changeDue, refundValue, collectTotal, shortNow, rounding, nonCash };
}

/** Part of the queued returns that cancels unpaid bills instead of being paid out. Mirrors backend collectReturns. */
export function dueSetoff(lines: { invoiceId: number; refundAmount: number; billUnpaid: number }[], customerDue: number): number {
  const bills = new Map<number, { refund: number; unpaid: number }>();
  for (const l of lines) bills.set(l.invoiceId, { refund: (bills.get(l.invoiceId)?.refund ?? 0) + l.refundAmount, unpaid: l.billUnpaid });
  let left = customerDue;
  for (const b of bills.values()) left = roundMoney(left - Math.max(0, Math.min(b.refund, b.unpaid, left)));
  return roundMoney(customerDue - left);
}
