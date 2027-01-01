"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Field } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Bits";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/Toast";
import { usePasswordConfirm } from "@/components/PasswordConfirm";
import { useTranslation } from "@/components/I18nProvider";
import { api, describeApiError } from "@/lib/api";
import { queryKeys } from "@/lib/queryKeys";
import { useShopSettings, useUpdateSettings } from "@/hooks/useShopSettings";
import type { ShopSettings } from "@/lib/types";

export function OnlineTab() {
  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <DeliveryCard />
      <StoresCard />
      <CustomWebsiteCard />
      <AnnouncementsCard />
    </div>
  );
}

interface Store { id: number; platform: "woocommerce" | "shopify" | "generic"; name: string; active: boolean; lastEventAt: string | null; webhookUrl: string; outboundConfigured: boolean; baseUrl: string; shopDomain: string; locationId: string }

function DeliveryCard() {
  const { data: shop } = useShopSettings();
  // Remount when the saved values arrive so the fields start from them.
  return shop ? <DeliveryForm key={shop.id} shop={shop} /> : null;
}

function DeliveryForm({ shop }: { shop: ShopSettings }) {
  const { t } = useTranslation();
  const { show } = useToast();
  const { withPasswordConfirm } = usePasswordConfirm();
  const update = useUpdateSettings();
  const [f, setF] = useState({ deliveryFee: String(shop.deliveryFee), freeDeliveryAbove: String(shop.freeDeliveryAbove), minOrderValue: String(shop.minOrderValue) });
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      const body = { deliveryFee: Number(f.deliveryFee) || 0, freeDeliveryAbove: Number(f.freeDeliveryAbove) || 0, minOrderValue: Number(f.minOrderValue) || 0 };
      const saved = await withPasswordConfirm(t("settings.online.confirmDelivery"), (confirmPassword) => update.mutateAsync({ ...body, confirmPassword }));
      if (saved) show(t("settings.online.deliverySaved"), "success");
    } catch (err) {
      show(describeApiError(err, t("settings.online.saveFailed")), "error");
    }
  }
  const field = (key: keyof typeof f, label: string) => <Field label={label} type="number" min={0} step="any" value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} />;
  return (
    <Card className="flex flex-col gap-3 p-6">
      <h2 className="text-base font-semibold">{t("settings.online.deliveryTitle")}</h2>
      <form className="flex flex-col gap-3" onSubmit={save}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {field("deliveryFee", t("settings.online.deliveryFee"))}
          {field("freeDeliveryAbove", t("settings.online.freeAbove"))}
          {field("minOrderValue", t("settings.online.minOrder"))}
        </div>
        <div><Button type="submit" disabled={update.isPending}>{t("settings.online.save")}</Button></div>
      </form>
    </Card>
  );
}

function CustomWebsiteCard() {
  const { t } = useTranslation();
  const base = typeof window === "undefined" ? "" : `${window.location.origin}/api/external`;
  const example = `curl -X POST ${base}/orders \\
  -H "Authorization: Bearer nk_live_…" -H "Content-Type: application/json" \\
  -d '{"externalId":"web-1001","customer":{"name":"Meena","phone":"98765…"},"items":[{"sku":"COLA-1","quantity":2}],"paid":false,"holdMinutes":30}'`;
  return (
    <Card className="flex flex-col gap-3 p-6">
      <div>
        <h2 className="text-base font-semibold">{t("settings.online.apiTitle")}</h2>
        <p className="mt-1 text-sm text-foreground-muted">
          {t("settings.online.apiDesc")}
        </p>
      </div>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-foreground-muted">
        <li>{t("settings.online.step1a")}<b>SKU</b>{t("settings.online.step1b")}</li>
        <li>{t("settings.online.step2a")}<b>products:read</b>{t("settings.online.step2b")}<b>orders:write</b>{t("settings.online.step2c")}<b>{t("settings.online.step2d")}</b>{t("settings.online.step2e")}</li>
        <li>{t("settings.online.step3a")}<code className="rounded bg-surface-muted px-1 font-mono text-xs">{base || "/api/external"}</code>/orders</li>
      </ol>
      <pre className="overflow-x-auto rounded-lg bg-surface-muted p-3 font-mono text-xs leading-relaxed">{example}</pre>
      <p className="text-sm">
        <a className="font-medium text-brand hover:underline" href="https://github.com/Raktim94/shopretto/blob/master/docs/CUSTOM_STORE.md" target="_blank" rel="noreferrer">{t("settings.online.devGuide")}</a>
      </p>
    </Card>
  );
}

interface Activity {
  pending: number;
  failures: { id: number; what: string; error: string; gaveUp: boolean }[];
  events: { id: number; topic: string; externalId: string | null; outcome: "APPLIED" | "REVIEW" | "IGNORED" | "FAILED"; detail: string | null; createdAt: string; canRetry: boolean }[];
}

const OUTCOME = { APPLIED: ["good", "settings.online.outcomeApplied"], REVIEW: ["warn", "settings.online.outcomeReview"], IGNORED: ["neutral", "settings.online.outcomeIgnored"], FAILED: ["bad", "settings.online.outcomeFailed"] } as const;

// What did not reach the store, and what its webhooks did here.
function StoreActivity({ store, onClose }: { store: Store; onClose: () => void }) {
  const { t } = useTranslation();
  const { show } = useToast();
  const qc = useQueryClient();
  const key = [...queryKeys.stores, store.id, "activity"];
  const { data } = useQuery({ queryKey: key, queryFn: () => api.get<Activity>(`/integrations/${store.id}/activity`), refetchInterval: 5_000 });
  const act = useMutation({
    mutationFn: (path: string) => api.post<{ queued?: number }>(`/integrations/${store.id}/${path}`),
    onSuccess: (r) => { if (r.queued !== undefined) show(t("settings.online.queued", { count: r.queued }), "success"); },
    onError: (e) => show(describeApiError(e, t("settings.online.saveFailed")), "error"),
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  return (
    <Modal title={t("settings.online.activityTitle", { name: store.name })} onClose={onClose}>
      <div className="flex flex-col gap-4 text-sm">
        {store.platform !== "generic" && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-foreground-muted">{t("settings.online.pending", { count: data?.pending ?? 0 })}</p>
            <div className="flex gap-2">
              <Button variant="secondary" disabled={act.isPending || !data?.failures.length} onClick={() => act.mutate("retry")}>{t("settings.online.retryFailed")}</Button>
              <Button variant="secondary" disabled={act.isPending || !store.outboundConfigured} onClick={() => act.mutate("resync")}>{t("settings.online.resync")}</Button>
            </div>
          </div>
        )}
        <section>
          <h3 className="font-semibold">{t("settings.online.failures")}</h3>
          {!data?.failures.length && <p className="mt-1 text-foreground-muted">{t("settings.online.noFailures")}</p>}
          <ul className="divide-y divide-border">
            {data?.failures.map((f) => (
              <li key={f.id} className="py-2">
                <p className="font-medium">{f.what} <Badge tone={f.gaveUp ? "bad" : "warn"}>{t(f.gaveUp ? "settings.online.gaveUp" : "settings.online.retrying")}</Badge></p>
                <p className="break-words text-xs text-foreground-muted">{f.error}</p>
              </li>
            ))}
          </ul>
        </section>
        <section>
          <h3 className="font-semibold">{t("settings.online.events")}</h3>
          {!data?.events.length && <p className="mt-1 text-foreground-muted">{t("settings.online.noEvents")}</p>}
          <ul className="divide-y divide-border">
            {data?.events.map((ev) => (
              <li key={ev.id} className="py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p><Badge tone={OUTCOME[ev.outcome][0]}>{t(OUTCOME[ev.outcome][1])}</Badge> <span className="font-mono text-xs">{ev.topic}{ev.externalId ? ` #${ev.externalId}` : ""}</span></p>
                  <time className="text-xs text-foreground-muted" dateTime={ev.createdAt}>{new Date(ev.createdAt).toLocaleString()}</time>
                </div>
                {ev.detail && <p className="break-words text-xs text-foreground-muted">{ev.detail}</p>}
                {ev.canRetry && <Button variant="ghost" className="text-xs" disabled={act.isPending} onClick={() => act.mutate(`events/${ev.id}/retry`)}>{t("settings.online.runAgain")}</Button>}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}

function StoresCard() {
  const { show } = useToast();
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { withPasswordConfirm } = usePasswordConfirm();
  const { data: stores = [] } = useQuery({ queryKey: queryKeys.stores, queryFn: () => api.get<Store[]>("/integrations") });
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ url: string; secret: string } | null>(null);
  const [cfg, setCfg] = useState<Store | null>(null);
  const [activity, setActivity] = useState<Store | null>(null);
  const [platform, setPlatform] = useState("woocommerce");
  const [name, setName] = useState("");

  const create = useMutation({
    mutationFn: () => withPasswordConfirm(t("settings.online.confirmConnect"), (confirmPassword) => api.post<Store & { webhookSecret: string }>("/integrations", { platform, name, confirmPassword })),
    onSuccess: (r) => { if (r) { setAdding(false); setName(""); setSecret({ url: r.webhookUrl, secret: r.webhookSecret }); qc.invalidateQueries({ queryKey: queryKeys.stores }); } },
    onError: (e) => show(describeApiError(e, t("settings.online.connectFailed")), "error"),
  });
  const remove = useMutation({
    mutationFn: (id: number) => withPasswordConfirm(t("settings.online.confirmDisconnect"), (confirmPassword) => api.delete(`/integrations/${id}`, { confirmPassword })),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.stores }),
  });

  return (
    <Card className="flex flex-col gap-4 p-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">{t("settings.online.storesTitle")}</h2>
          <p className="mt-1 text-sm text-foreground-muted">{t("settings.online.storesDesc1")}<b>SKU</b>.</p>
        </div>
        <Button onClick={() => setAdding(true)}>{t("settings.online.connect")}</Button>
      </div>
      <ul className="divide-y divide-border">
        {stores.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium">{s.name} <Badge tone="brand">{s.platform}</Badge> {!s.active && <Badge tone="bad">{t("settings.online.paused")}</Badge>}</p>
              <p className="truncate text-xs text-foreground-muted">{s.outboundConfigured ? t("settings.online.stockSyncOn") : t("settings.online.stockSyncOff")} · {s.lastEventAt ? t("settings.online.lastOrder", { time: new Date(s.lastEventAt).toLocaleString() }) : t("settings.online.noOrders")}</p>
              <code className="block truncate text-[11px] text-foreground-muted">{s.webhookUrl}</code>
            </div>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setActivity(s)}>{t("settings.online.activity")}</Button>
              {s.platform !== "generic" && <Button variant="secondary" onClick={() => setCfg(s)}>{t("settings.online.stockSync")}</Button>}
              <Button variant="ghost" aria-label={t("settings.online.disconnectAria", { name: s.name })} onClick={() => remove.mutate(s.id)}><Trash2 className="h-4 w-4 text-danger" aria-hidden="true" /></Button>
            </div>
          </li>
        ))}
        {stores.length === 0 && <li className="py-3 text-sm text-foreground-muted">{t("settings.online.noStores")}</li>}
      </ul>
      {adding && (
        <Modal title={t("settings.online.connectTitle")} onClose={() => setAdding(false)} size="sm">
          <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
            <Select label={t("settings.online.platform")} value={platform} onChange={(e) => setPlatform(e.target.value)} options={[{ value: "woocommerce", label: "WooCommerce" }, { value: "shopify", label: "Shopify" }, { value: "generic", label: t("settings.online.platformGeneric") }]} />
            <Field label={t("settings.online.name")} required value={name} onChange={(e) => setName(e.target.value)} placeholder={t("settings.online.namePlaceholder")} />
            <Button type="submit" disabled={!name.trim() || create.isPending}>{t("settings.online.connect")}</Button>
          </form>
        </Modal>
      )}
      {secret && (
        <Modal title={t("settings.online.webhookTitle")} onClose={() => setSecret(null)} closeOnBackdrop={false}>
          <p className="mb-2 text-sm text-warning">{t("settings.online.secretOnce")}</p>
          <p className="text-xs font-medium">{t("settings.online.deliveryUrl")}</p><code className="mb-2 block break-all rounded-lg bg-surface-muted p-2 text-xs">{secret.url}</code>
          <p className="text-xs font-medium">{t("settings.online.secret")}</p><code className="block break-all rounded-lg bg-surface-muted p-2 text-xs">{secret.secret}</code>
          <p className="mt-3 text-xs text-foreground-muted">{t("settings.online.webhookHelp")}</p>
          <Button className="mt-3 w-full" onClick={() => setSecret(null)}>{t("settings.online.copied")}</Button>
        </Modal>
      )}
      {activity && <StoreActivity store={activity} onClose={() => setActivity(null)} />}
      {cfg && <OutboundDialog store={cfg} onClose={() => setCfg(null)} />}
    </Card>
  );
}

function OutboundDialog({ store, onClose }: { store: Store; onClose: () => void }) {
  const { show } = useToast();
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { withPasswordConfirm } = usePasswordConfirm();
  const [f, setF] = useState({ baseUrl: store.baseUrl, consumerKey: "", consumerSecret: "", shopDomain: store.shopDomain, accessToken: "", locationId: store.locationId });
  const save = useMutation({
    mutationFn: () => {
      const body = store.platform === "woocommerce" ? { baseUrl: f.baseUrl, ...(f.consumerKey ? { consumerKey: f.consumerKey } : {}), ...(f.consumerSecret ? { consumerSecret: f.consumerSecret } : {}) } : { shopDomain: f.shopDomain, locationId: f.locationId, ...(f.accessToken ? { accessToken: f.accessToken } : {}) };
      return withPasswordConfirm(t("settings.online.confirmSaveStock"), (confirmPassword) => api.put(`/integrations/${store.id}`, { ...body, confirmPassword }));
    },
    onSuccess: (r) => { if (r) { show(t("settings.online.stockSaved"), "success"); qc.invalidateQueries({ queryKey: queryKeys.stores }); onClose(); } },
    onError: (e) => show(describeApiError(e, t("settings.online.saveFailed")), "error"),
  });
  return (
    <Modal title={t("settings.online.stockSyncTitle", { name: store.name })} onClose={onClose} size="sm">
      <p className="mb-3 rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">{t("settings.online.stockExperimental")}</p>
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        {store.platform === "woocommerce" ? (
          <>
            <Field label={t("settings.online.storeUrl")} type="url" value={f.baseUrl} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} />
            <Field label={t("settings.online.consumerKey")} type="password" autoComplete="off" value={f.consumerKey} onChange={(e) => setF({ ...f, consumerKey: e.target.value })} />
            <Field label={t("settings.online.consumerSecret")} type="password" autoComplete="off" value={f.consumerSecret} onChange={(e) => setF({ ...f, consumerSecret: e.target.value })} />
          </>
        ) : (
          <>
            <Field label={t("settings.online.shopDomain")} value={f.shopDomain} onChange={(e) => setF({ ...f, shopDomain: e.target.value })} />
            <Field label={t("settings.online.accessToken")} type="password" autoComplete="off" value={f.accessToken} onChange={(e) => setF({ ...f, accessToken: e.target.value })} />
            <Field label={t("settings.online.locationId")} value={f.locationId} onChange={(e) => setF({ ...f, locationId: e.target.value })} />
          </>
        )}
        <Button type="submit" disabled={save.isPending}>{t("settings.online.save")}</Button>
      </form>
    </Modal>
  );
}

interface Ann { id: number; title: string; body: string; active: boolean }
function AnnouncementsCard() {
  const qc = useQueryClient();
  const { show } = useToast();
  const { t } = useTranslation();
  const { data = [] } = useQuery({ queryKey: queryKeys.announcements, queryFn: () => api.get<Ann[]>("/announcements") });
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const add = useMutation({
    mutationFn: () => api.post("/announcements", { title, body }),
    onSuccess: () => { setTitle(""); setBody(""); qc.invalidateQueries({ queryKey: queryKeys.announcements }); },
    onError: (e) => show(describeApiError(e, t("settings.online.postFailed")), "error"),
  });
  const toggle = useMutation({ mutationFn: (a: Ann) => api.put(`/announcements/${a.id}`, { active: !a.active }), onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.announcements }) });
  const del = useMutation({ mutationFn: (id: number) => api.delete(`/announcements/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.announcements }) });
  return (
    <Card className="flex flex-col gap-4 p-6">
      <h2 className="text-base font-semibold">{t("settings.online.announcementsTitle")}</h2>
      <p className="text-sm text-foreground-muted">{t("settings.online.annDesc1")}<b>{t("settings.online.annDesc2")}</b>.</p>
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
        <Field label={t("settings.online.annTitle")} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
        <label className="flex flex-col gap-1.5 text-sm font-medium">{t("settings.online.annMessage")}<textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={600} rows={2} className="rounded-lg border border-border bg-surface px-3 py-2.5 text-sm" /></label>
        <div><Button type="submit" disabled={!title.trim() || !body.trim() || add.isPending}>{t("settings.online.annPost")}</Button></div>
      </form>
      <ul className="divide-y divide-border">
        {data.map((a) => (
          <li key={a.id} className="flex items-center justify-between gap-2 py-2.5 text-sm">
            <span className={a.active ? "" : "text-foreground-muted line-through"}><b>{a.title}</b> — {a.body}</span>
            <span className="flex shrink-0 gap-1"><Button variant="ghost" onClick={() => toggle.mutate(a)}>{a.active ? t("settings.online.hide") : t("settings.online.show")}</Button><Button variant="ghost" aria-label={t("settings.online.deleteAnnouncement")} onClick={() => del.mutate(a.id)}><Trash2 className="h-4 w-4 text-danger" aria-hidden="true" /></Button></span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
