"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Field } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import { useTranslation } from "@/components/I18nProvider";
import { useCountryPacks } from "@/hooks/useShopSettings";
import type { TaxClass, TaxComponent } from "@/lib/tax";
import type { PaymentMethodOption, ShopSettings } from "@/lib/types";
import { useSaver } from "./useSaver";

const codeFrom = (name: string, taken: string[]) => {
  const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 16) || "TAX";
  let code = base;
  for (let n = 2; taken.includes(code); n++) code = `${base}${n}`;
  return code;
};

const input = "min-w-0 rounded-lg border border-border bg-surface px-2 py-1.5 text-sm";

// Country, how tax is worked out and which payment methods the till offers.
export function RegionCard({ settings }: { settings: ShopSettings }) {
  const save = useSaver();
  const { t } = useTranslation();
  const { data: packs = [] } = useCountryPacks();
  const [region, setRegion] = useState(settings.region);
  const [taxMode, setTaxMode] = useState(settings.taxMode);
  const [taxRounding, setTaxRounding] = useState(settings.taxRounding);
  const [cashRounding, setCashRounding] = useState(String(settings.cashRounding || ""));
  const [classes, setClasses] = useState<TaxClass[]>(settings.taxClasses);
  const [methods, setMethods] = useState<PaymentMethodOption[]>(settings.paymentMethods);
  const [newMethod, setNewMethod] = useState("");

  // Choosing a country fills in its usual rules; nothing is saved until Save.
  const choose = (code: string) => {
    setRegion(code);
    const pack = packs.find((p) => p.code === code);
    if (!pack) return;
    setTaxMode(pack.taxMode);
    setTaxRounding(pack.taxRounding);
    setCashRounding(String(pack.cashRounding || ""));
    setClasses(pack.taxClasses);
    setMethods(pack.paymentMethods);
  };
  const editClass = (i: number, next: Partial<TaxClass>) => setClasses((list) => list.map((c, j) => (j === i ? { ...c, ...next } : c)));
  const editPart = (i: number, k: number, next: Partial<TaxComponent>) => editClass(i, { components: classes[i].components.map((c, j) => (j === k ? { ...c, ...next } : c)) });
  const addMethod = () => {
    const label = newMethod.trim();
    if (!label) return;
    setMethods((list) => [...list, { code: codeFrom(label, list.map((m) => m.code)), label }]);
    setNewMethod("");
  };

  return (
    <Card className="flex flex-col gap-4 p-6">
      <h2 className="text-base font-semibold text-foreground">{t("settings.region.title")}</h2>
      <Select label={t("settings.region.country")} value={region} onChange={(e) => choose(e.target.value)} options={packs.map((p) => ({ value: p.code, label: p.name }))} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t("settings.region.prices")} value={taxMode} onChange={(e) => setTaxMode(e.target.value as ShopSettings["taxMode"])} options={[{ value: "inclusive", label: t("settings.region.inclusive") }, { value: "exclusive", label: t("settings.region.exclusive") }]} />
        <Select label={t("settings.region.rounding")} value={taxRounding} onChange={(e) => setTaxRounding(e.target.value as ShopSettings["taxRounding"])} options={[{ value: "line", label: t("settings.region.perLine") }, { value: "invoice", label: t("settings.region.perBill") }]} />
      </div>
      <Field label={t("settings.region.cashRounding")} type="number" min={0} step="any" inputMode="decimal" placeholder="0" value={cashRounding} onChange={(e) => setCashRounding(e.target.value)} />

      <fieldset className="flex flex-col gap-3 rounded-xl border border-border p-4">
        <legend className="px-1 text-sm font-semibold">{t("settings.region.classes")}</legend>
        <p className="text-xs text-foreground-muted">{t("settings.region.classesHint")}</p>
        {classes.map((c, i) => (
          <div key={c.code} className="flex flex-col gap-2 border-t border-border pt-3">
            <div className="flex gap-2">
              <input className={`${input} flex-1 font-medium`} aria-label={t("settings.region.className")} value={c.name} onChange={(e) => editClass(i, { name: e.target.value })} />
              <button type="button" aria-label={t("settings.region.removeClass", { name: c.name })} onClick={() => setClasses((list) => list.filter((_, j) => j !== i))} className="px-2 text-foreground-muted hover:text-danger">
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            {c.components.map((part, k) => (
              <div key={k} className="flex flex-wrap items-center gap-2 pl-3">
                <input className={`${input} w-28 flex-1`} aria-label={t("settings.region.taxName")} value={part.name} onChange={(e) => editPart(i, k, { name: e.target.value })} />
                <input className={`${input} tabular w-24`} type="number" min={0} max={100} step="any" aria-label={t("settings.region.taxRate")} value={part.rate} onChange={(e) => editPart(i, k, { rate: Number(e.target.value) || 0 })} />
                <span className="text-sm text-foreground-muted">%</span>
                {k > 0 && (
                  <>
                    <label className="flex items-center gap-1.5 text-xs">
                      <input type="checkbox" className="accent-[var(--brand)]" checked={Boolean(part.compound)} onChange={(e) => editPart(i, k, { compound: e.target.checked })} />
                      {t("settings.region.compound")}
                    </label>
                    <button type="button" aria-label={t("settings.region.removeTax", { name: part.name })} onClick={() => editClass(i, { components: c.components.filter((_, j) => j !== k) })} className="px-1 text-foreground-muted hover:text-danger">
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            ))}
            {c.components.length < 4 && (
              <button type="button" onClick={() => editClass(i, { components: [...c.components, { name: settings.taxName, rate: 0 }] })} className="self-start pl-3 text-xs font-medium text-brand">
                {t("settings.region.addTax")}
              </button>
            )}
          </div>
        ))}
        <Button type="button" variant="secondary" className="self-start" onClick={() => setClasses((list) => [...list, { code: codeFrom("CLASS", list.map((c) => c.code)), name: t("settings.region.newClass"), components: [{ name: settings.taxName, rate: 0 }] }])}>
          <Plus className="h-4 w-4" aria-hidden="true" /> {t("settings.region.addClass")}
        </Button>
      </fieldset>

      <fieldset className="flex flex-col gap-2 rounded-xl border border-border p-4">
        <legend className="px-1 text-sm font-semibold">{t("settings.region.methods")}</legend>
        {methods.map((m, i) => (
          <div key={m.code} className="flex gap-2">
            <input className={`${input} flex-1`} aria-label={t("settings.region.methodName", { code: m.code })} value={m.label} onChange={(e) => setMethods((list) => list.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
            <button type="button" disabled={m.code === "CASH"} aria-label={t("settings.region.removeMethod", { name: m.label })} onClick={() => setMethods((list) => list.filter((_, j) => j !== i))} className="px-2 text-foreground-muted hover:text-danger disabled:opacity-30">
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        ))}
        <div className="flex gap-2">
          <input className={`${input} flex-1`} aria-label={t("settings.region.newMethod")} placeholder={t("settings.region.newMethod")} value={newMethod} onChange={(e) => setNewMethod(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addMethod())} />
          <Button type="button" variant="secondary" onClick={addMethod}>{t("settings.region.add")}</Button>
        </div>
      </fieldset>

      <Button className="self-start" onClick={() => save({ region, taxMode, taxRounding, cashRounding: Number(cashRounding) || 0, taxClasses: classes, paymentMethods: methods })}>
        {t("settings.region.save")}
      </Button>
    </Card>
  );
}
