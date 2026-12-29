"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/Toast";
import { useTranslation } from "@/components/I18nProvider";
import { api, describeApiError } from "@/lib/api";

// The shop's time zone decides where "today" starts. Docker installs run in
// UTC until one is chosen.
interface ShopTime {
  timeZone: string;
  chosen: boolean;
}

export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const KEY = ["timezone"];

function useShopTimeZone() {
  const qc = useQueryClient();
  const { show } = useToast();
  const { t } = useTranslation();
  const query = useQuery({ queryKey: KEY, queryFn: () => api.get<ShopTime>("/settings/timezone") });
  const save = useMutation({
    mutationFn: (timeZone: string) => api.put<ShopTime>("/settings/timezone", { timeZone }),
    onSuccess: (data) => {
      qc.setQueryData(KEY, data);
      // Every day total depends on it.
      qc.invalidateQueries();
      show(t("settings.saver.saved"), "success");
    },
    onError: (err) => show(describeApiError(err, t("settings.payments.saveFailed")), "error"),
  });
  return { data: query.data, save };
}

export function TimeZoneCard() {
  const { t } = useTranslation();
  const { data, save } = useShopTimeZone();
  if (!data) return null;
  const zones = [...new Set([data.timeZone, browserTimeZone(), "UTC", ...Intl.supportedValuesOf("timeZone")])];
  return (
    <Card className="max-w-2xl p-6">
      <Select label={t("timezone.label")} value={data.timeZone} disabled={save.isPending} onChange={(e) => save.mutate(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />
      <p className="mt-2 text-xs text-foreground-muted">{t("timezone.hint")}</p>
    </Card>
  );
}

/** Shown to an admin while the shop is still on the container's UTC clock. */
export function TimeZoneNotice() {
  const { t } = useTranslation();
  const { data, save } = useShopTimeZone();
  const zone = typeof window === "undefined" ? "UTC" : browserTimeZone();
  if (!data || data.chosen || !/^(Etc\/)?UTC$/.test(data.timeZone) || /^(Etc\/)?UTC$/.test(zone)) return null;
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-warning-soft px-4 py-3 text-sm text-warning">
      <p>{t("timezone.notice", { zone })}</p>
      <Button variant="secondary" disabled={save.isPending} onClick={() => save.mutate(zone)}>
        {t("timezone.use", { zone })}
      </Button>
    </div>
  );
}
