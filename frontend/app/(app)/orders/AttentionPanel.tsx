"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Bits";
import { useToast } from "@/components/Toast";
import { useTranslation } from "@/components/I18nProvider";
import { api, describeApiError } from "@/lib/api";
import { orderStatusLabel } from "@/lib/enumLabels";
import { queryKeys } from "@/lib/queryKeys";
import type { Order } from "@/lib/types";

type Resolve = { id: number; action: "rematch" | "dismiss" | "refunded" | "acknowledge"; code?: string; reference?: string };

// Orders that need a person, whatever their status: a cancelled paid order or
// an unknown SKU must not disappear with its column.
export function AttentionPanel() {
  const { t } = useTranslation();
  const { show } = useToast();
  const qc = useQueryClient();
  const { data: orders = [] } = useQuery({
    queryKey: [...queryKeys.orders, "attention"],
    queryFn: () => api.get<Order[]>("/orders?attention=1"),
    refetchInterval: 15_000,
  });
  const resolve = useMutation({
    mutationFn: ({ id, ...body }: Resolve) => api.post(`/orders/${id}/resolve`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.orders }),
    onError: (e) => show(describeApiError(e, t("orders.resolveFailed")), "error"),
  });
  if (!orders.length) return null;
  return (
    <section aria-labelledby="attention-title" className="mb-4 rounded-2xl border border-warning/40 bg-warning-soft p-3">
      <h2 id="attention-title" className="flex items-center gap-2 px-1 text-sm font-semibold text-warning">
        <AlertTriangle className="h-4 w-4" aria-hidden="true" /> {t("orders.attentionTitle", { count: orders.length })}
      </h2>
      <ul className="mt-2 grid max-h-[50vh] gap-2 overflow-y-auto lg:grid-cols-2">
        {orders.map((o) => (
          <li key={o.id} className="card-surface p-3">
            <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {o.customerName}
              <span className="font-mono text-xs tracking-widest text-foreground-muted">{o.pickupCode}</span>
              {o.externalId && <span className="text-xs font-normal text-foreground-muted">#{o.externalId}</span>}
              <Badge>{orderStatusLabel(t, o.status)}</Badge>
            </p>
            {o.attention.map((flag) => (
              <div key={flag.code} className="mt-2 text-sm">
                <p className="break-words">{flag.message}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  {flag.code === "UNMATCHED_SKU" ? (
                    <>
                      <Button variant="secondary" className="text-xs" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: o.id, action: "rematch" })}>{t("orders.rematch")}</Button>
                      <Button variant="ghost" className="text-xs" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: o.id, action: "dismiss" })}>{t("orders.dismissUnmatched")}</Button>
                    </>
                  ) : flag.code === "REFUND_REQUIRED" ? (
                    <RefundForm busy={resolve.isPending} onSave={(reference) => resolve.mutate({ id: o.id, action: "refunded", reference })} />
                  ) : (
                    <Button variant="ghost" className="text-xs" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: o.id, action: "acknowledge", code: flag.code })}>{t("orders.acknowledge")}</Button>
                  )}
                </div>
              </div>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

function RefundForm({ busy, onSave }: { busy: boolean; onSave: (reference: string) => void }) {
  const { t } = useTranslation();
  const [reference, setReference] = useState("");
  return (
    <form className="flex w-full flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (reference.trim()) onSave(reference.trim()); }}>
      <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={120} placeholder={t("orders.refundRef")} aria-label={t("orders.refundRef")} className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
      <Button type="submit" variant="secondary" className="text-xs" disabled={busy || !reference.trim()}>{t("orders.recordRefund")}</Button>
    </form>
  );
}
