"use client";

import { useTranslation } from "@/components/I18nProvider";
import { useShopSettings } from "@/hooks/useShopSettings";
import { paymentMethodKey } from "@/lib/enumLabels";

const FALLBACK = [{ code: "CASH", label: "Cash" }, { code: "UPI", label: "UPI" }, { code: "CARD", label: "Card" }];

// The shop's payment methods, with the built-in ones in the UI language.
export function usePaymentMethods() {
  const { t } = useTranslation();
  const { data: shop } = useShopSettings();
  return (shop?.paymentMethods ?? FALLBACK).map((m) => {
    const key = paymentMethodKey(m.code);
    return { code: m.code, label: key ? t(key) : m.label };
  });
}
