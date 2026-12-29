"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card } from "@/components/ui/Card";
import { Field } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { Toggle } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/Toast";
import { usePasswordConfirm } from "@/components/PasswordConfirm";
import { useTranslation } from "@/components/I18nProvider";
import { useHardware } from "@/hooks/useHardware";
import { api, describeApiError } from "@/lib/api";
import type { LabelLanguage, LabelVia, ReceiptVia } from "@/lib/hardware/config";
import { printTest } from "@/lib/hardware/printing";
import { connectPrinter, isBrowserVia, transportSupported, type Role } from "@/lib/hardware/transports";
import { pickSerial, portId } from "@/lib/hardware/serial";
import { readScaleKg, SCALE_PRESETS, scaleSupported, type ScaleProtocol, type ScaleUnit } from "@/lib/scale";
import type { TranslationKey } from "@/lib/i18n";
import { queryKeys } from "@/lib/queryKeys";
import type { HardwareSettings, ShopSettings } from "@/lib/types";

const VIA_LABELS: Record<ReceiptVia | LabelVia, TranslationKey> = {
  default: "hardware.via.default",
  download: "hardware.via.download",
  browser: "hardware.via.browser",
  usb: "hardware.via.usb",
  network: "hardware.via.network",
  bluetooth: "hardware.via.bluetooth",
  serial: "hardware.via.serial",
  webusb: "hardware.via.webusb",
  rawbt: "hardware.via.rawbt",
};
const BAUD_RATES = [2400, 4800, 9600, 19200, 38400, 57600, 115200].map((n) => ({ value: String(n), label: String(n) }));

export function HardwareTab({ settings }: { settings: ShopSettings }) {
  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <ReceiptPrinterCard settings={settings} />
      <LabelPrinterCard />
      <ScaleCard />
      <ShopHardware />
    </div>
  );
}

// Pairing and testing, shared by the two printer cards.
function useDevice() {
  const { show } = useToast();
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<string>) {
    setBusy(true);
    try {
      show(await action(), "success");
    } catch (err) {
      // Closing the browser's device picker is not an error worth reporting.
      if ((err as Error).name !== "NotFoundError") show(describeApiError(err, (err as Error).message), "error");
    } finally {
      setBusy(false);
    }
  }
  const connect = (via: string, role: Role, remember: (id?: string) => void) =>
    run(async () => {
      if (!isBrowserVia(via)) return "";
      const { name, portId: id } = await connectPrinter(via, role);
      remember(id);
      return t("hardware.connected", { name });
    });
  return { busy, run, connect };
}

function Unsupported({ via }: { via: string }) {
  const { t } = useTranslation();
  if (!isBrowserVia(via) || transportSupported(via)) return null;
  return <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">{t("hardware.unsupported")}</p>;
}

const pairable = (via: string) => via === "bluetooth" || via === "serial" || via === "webusb";

function ReceiptPrinterCard({ settings }: { settings: ShopSettings }) {
  const { t } = useTranslation();
  const [config, update] = useHardware();
  const { busy, run, connect } = useDevice();
  const { via, width, image, baudRate } = config.receipt;
  const vias: ReceiptVia[] = ["default", "browser", "usb", "network", "bluetooth", "serial", "webusb", "rawbt"];

  return (
    <Card className="flex flex-col gap-4 p-6">
      <div>
        <h2 className="text-base font-semibold">{t("hardware.receipt.title")}</h2>
        <p className="mt-1 text-xs text-foreground-muted">{t("hardware.thisTill")}</p>
      </div>
      <Select label={t("hardware.connection")} value={via} onChange={(e) => update("receipt", { via: e.target.value as ReceiptVia, portId: undefined })} options={vias.map((v) => ({ value: v, label: t(VIA_LABELS[v]) }))} />
      <Unsupported via={via} />
      <Select
        label={t("hardware.paperWidth")}
        value={String(width)}
        onChange={(e) => update("receipt", { width: Number(e.target.value) as 0 | 58 | 80 })}
        options={[
          { value: "0", label: t("hardware.paperShop", { width: settings.usbPrinterWidth }) },
          { value: "80", label: "80 mm" },
          { value: "58", label: "58 mm" },
        ]}
      />
      {via === "serial" && <Select label={t("hardware.baudRate")} value={String(baudRate)} onChange={(e) => update("receipt", { baudRate: Number(e.target.value) })} options={BAUD_RATES} />}
      {via !== "browser" && <Toggle label={t("hardware.image.label")} description={t("hardware.image.desc")} checked={image} onChange={(v) => update("receipt", { image: v })} />}
      <div className="flex flex-wrap gap-2">
        {pairable(via) && (
          <Button type="button" disabled={busy} onClick={() => connect(via, "receipt", (id) => update("receipt", { portId: id }))}>
            {t("hardware.connect")}
          </Button>
        )}
        {via !== "default" && via !== "browser" && (
          <Button type="button" variant="secondary" disabled={busy} onClick={() => run(async () => { await printTest(via, config); return t("hardware.testSent"); })}>
            {t("hardware.test")}
          </Button>
        )}
      </div>
    </Card>
  );
}

function LabelPrinterCard() {
  const { t } = useTranslation();
  const [config, update] = useHardware();
  const { busy, connect } = useDevice();
  const { via, language, baudRate } = config.label;
  const vias: LabelVia[] = ["download", "usb", "network", "bluetooth", "serial", "webusb"];

  return (
    <Card className="flex flex-col gap-4 p-6">
      <div>
        <h2 className="text-base font-semibold">{t("hardware.label.title")}</h2>
        <p className="mt-1 text-xs text-foreground-muted">{t("hardware.thisTill")}</p>
      </div>
      <Select label={t("hardware.connection")} value={via} onChange={(e) => update("label", { via: e.target.value as LabelVia, portId: undefined })} options={vias.map((v) => ({ value: v, label: t(VIA_LABELS[v]) }))} />
      <Unsupported via={via} />
      <Select
        label={t("hardware.label.language")}
        value={language}
        onChange={(e) => update("label", { language: e.target.value as LabelLanguage })}
        options={[
          { value: "zpl", label: "ZPL (Zebra)" },
          { value: "epl", label: "EPL (Zebra / Eltron)" },
          { value: "tspl", label: "TSPL (TSC, Xprinter, TVS…)" },
        ]}
      />
      {via === "serial" && <Select label={t("hardware.baudRate")} value={String(baudRate)} onChange={(e) => update("label", { baudRate: Number(e.target.value) })} options={BAUD_RATES} />}
      {pairable(via) && (
        <div>
          <Button type="button" disabled={busy} onClick={() => connect(via, "label", (id) => update("label", { portId: id }))}>
            {t("hardware.connect")}
          </Button>
        </div>
      )}
    </Card>
  );
}

function ScaleCard() {
  const { t } = useTranslation();
  const [config, update] = useHardware();
  const { busy, run } = useDevice();
  const scale = config.scale;
  const protocols: { value: ScaleProtocol; label: string }[] = [
    { value: "continuous", label: t("hardware.scale.continuous") },
    { value: "toledo8217", label: "Toledo 8217" },
    { value: "mtsics", label: "Mettler Toledo MT-SICS" },
    { value: "cas", label: "CAS PD-II" },
  ];

  return (
    <Card className="flex flex-col gap-4 p-6">
      <div>
        <h2 className="text-base font-semibold">{t("hardware.scale.title")}</h2>
        <p className="mt-1 text-xs text-foreground-muted">{t("hardware.scale.desc")}</p>
      </div>
      {!scaleSupported() && <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">{t("hardware.unsupported")}</p>}
      <Select
        label={t("hardware.scale.protocol")}
        value={scale.protocol}
        onChange={(e) => {
          const protocol = e.target.value as ScaleProtocol;
          update("scale", { protocol, ...SCALE_PRESETS[protocol] });
        }}
        options={protocols}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t("hardware.baudRate")} value={String(scale.baudRate)} onChange={(e) => update("scale", { baudRate: Number(e.target.value) })} options={BAUD_RATES} />
        <Select label={t("hardware.scale.dataBits")} value={String(scale.dataBits)} onChange={(e) => update("scale", { dataBits: Number(e.target.value) as 7 | 8 })} options={[{ value: "8", label: "8" }, { value: "7", label: "7" }]} />
        <Select label={t("hardware.scale.parity")} value={scale.parity} onChange={(e) => update("scale", { parity: e.target.value as "none" | "even" | "odd" })} options={[{ value: "none", label: t("hardware.scale.parityNone") }, { value: "even", label: t("hardware.scale.parityEven") }, { value: "odd", label: t("hardware.scale.parityOdd") }]} />
        <Select label={t("hardware.scale.unit")} value={scale.unit} onChange={(e) => update("scale", { unit: e.target.value as ScaleUnit })} options={["kg", "g", "lb", "oz"].map((u) => ({ value: u, label: u }))} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy || !scaleSupported()} onClick={() => run(async () => { const port = await pickSerial("scale"); update("scale", { portId: portId(port) }); return t("hardware.connected", { name: t("hardware.scale.title") }); })}>
          {t("hardware.connect")}
        </Button>
        <Button type="button" variant="secondary" disabled={busy || !scaleSupported()} onClick={() => run(async () => t("hardware.scale.reading", { kg: await readScaleKg(scale) }))}>
          {t("hardware.scale.test")}
        </Button>
      </div>
    </Card>
  );
}

function ShopHardware() {
  const { data } = useQuery({ queryKey: queryKeys.hardware, queryFn: () => api.get<HardwareSettings>("/hardware") });
  return data ? <ShopHardwareForm saved={data} /> : null;
}

function ShopHardwareForm({ saved }: { saved: HardwareSettings }) {
  const { t } = useTranslation();
  const { show } = useToast();
  const { withPasswordConfirm } = usePasswordConfirm();
  const qc = useQueryClient();
  const [receipt, setReceipt] = useState({ host: saved.networkPrinter?.host ?? "", port: String(saved.networkPrinter?.port ?? 9100) });
  const [label, setLabel] = useState({ host: saved.labelPrinter?.host ?? "", port: String(saved.labelPrinter?.port ?? 9100) });
  const [templates, setTemplates] = useState(saved.scaleBarcodes.join("\n"));

  const save = useMutation({
    mutationFn: () => {
      const printer = (p: { host: string; port: string }) => (p.host.trim() ? { host: p.host.trim(), port: Number(p.port) || 9100 } : null);
      return withPasswordConfirm(t("hardware.shop.confirm"), (confirmPassword) =>
        api.put<HardwareSettings>("/hardware", {
          networkPrinter: printer(receipt),
          labelPrinter: printer(label),
          scaleBarcodes: templates.split(/\s+/).filter(Boolean),
          confirmPassword,
        })
      );
    },
    onSuccess: (r) => {
      if (!r) return;
      qc.setQueryData(queryKeys.hardware, r);
      show(t("settings.saver.saved"), "success");
    },
    onError: (e) => show(describeApiError(e, t("settings.payments.saveFailed")), "error"),
  });

  const address = (title: string, value: typeof receipt, set: (v: typeof receipt) => void) => (
    <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
      <Field label={title} placeholder="192.168.1.50" inputMode="decimal" className="w-full min-w-0" value={value.host} onChange={(e) => set({ ...value, host: e.target.value })} />
      <Field label={t("hardware.shop.port")} type="number" className="w-full min-w-0" min={9100} max={9109} value={value.port} onChange={(e) => set({ ...value, port: e.target.value })} />
    </div>
  );

  return (
    <Card className="flex flex-col gap-4 p-6">
      <div>
        <h2 className="text-base font-semibold">{t("hardware.shop.title")}</h2>
        <p className="mt-1 text-xs text-foreground-muted">{t("hardware.shop.desc")}</p>
      </div>
      {address(t("hardware.shop.receiptIp"), receipt, setReceipt)}
      {address(t("hardware.shop.labelIp"), label, setLabel)}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="scale-barcodes" className="text-sm font-medium">{t("hardware.shop.barcodes")}</label>
        <textarea id="scale-barcodes" rows={3} value={templates} onChange={(e) => setTemplates(e.target.value)} placeholder="21IIIIIWWWWWC" className="rounded-lg border border-border bg-surface px-3 py-2.5 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-brand" />
        <p className="text-xs text-foreground-muted">{t("hardware.shop.barcodesDesc")}</p>
      </div>
      <div><Button type="button" onClick={() => save.mutate()} disabled={save.isPending}>{t("hardware.shop.save")}</Button></div>
    </Card>
  );
}
