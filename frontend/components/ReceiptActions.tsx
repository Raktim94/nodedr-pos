"use client";

import { useState } from "react";
import { Download, Printer, Usb } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/Toast";
import { useTranslation } from "@/components/I18nProvider";
import { openReceiptPrint } from "@/lib/print";
import { useShopSettings } from "@/hooks/useShopSettings";
import { loadHardware, receiptVia } from "@/lib/hardware/config";
import { printReceiptDirect } from "@/lib/hardware/printing";
import { useHardware } from "@/hooks/useHardware";
import { isNativeApp } from "@/lib/native";

// Two printing paths, deliberately kept side by side rather than one
// replacing the other:
//   - Print / Download PDF go through the browser's own print dialog or a
//     generated PDF file — works with whatever printer the OS has configured.
//   - The direct button sends raw ESC/POS to this till's receipt printer (USB,
//     network, Bluetooth, serial, WebUSB or RawBT; see Settings → Hardware).
export function ReceiptActions({ invoiceId, className }: { invoiceId: number; className?: string }) {
  const { show } = useToast();
  const { t } = useTranslation();
  const { data: shop } = useShopSettings();
  const [config] = useHardware();
  const [printing, setPrinting] = useState(false);
  // The Android app has no browser print dialog, and prints over Bluetooth.
  const native = isNativeApp();
  const usb = !native && !["network", "bluetooth", "serial", "webusb", "rawbt"].includes(config.receipt.via);

  async function printDirect() {
    setPrinting(true);
    try {
      const till = loadHardware();
      const via = receiptVia(till, shop?.autoPrintMethod);
      await printReceiptDirect(invoiceId, via === "browser" ? "usb" : via, shop?.usbPrinterWidth ?? 80, till);
      show(t(usb ? "receipt.sentUsb" : "receipt.sent"), "success");
    } catch (err) {
      show(err instanceof Error ? err.message : t("receipt.usbFailed"), "error");
    } finally {
      setPrinting(false);
    }
  }

  return (
    <div className={`flex flex-wrap gap-2 ${className || ""}`}>
      {!native && (
        <Button type="button" variant="secondary" onClick={() => openReceiptPrint(invoiceId)}>
          <Printer className="h-4 w-4" aria-hidden="true" />
          {t("receipt.print")}
        </Button>
      )}
      <a href={`/api/print/${invoiceId}/pdf`} download className="contents">
        <Button type="button" variant="secondary">
          <Download className="h-4 w-4" aria-hidden="true" />
          {t("receipt.downloadPdf")}
        </Button>
      </a>
      <Button type="button" variant="secondary" onClick={printDirect} disabled={printing}>
        <Usb className="h-4 w-4" aria-hidden="true" />
        {printing ? t("receipt.printing") : t(usb ? "receipt.printUsb" : "receipt.printDirect")}
      </Button>
    </div>
  );
}
