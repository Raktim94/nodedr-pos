// What is plugged into THIS till. Kept in the browser, not the database: two
// tills of one shop often have different printers and scales.
import { DEFAULT_SCALE, type ScaleConfig } from "../scale.ts";
import { isNativeApp } from "../native.ts";

export type DirectVia = "usb" | "network" | "bluetooth" | "serial" | "webusb" | "rawbt";
export type ReceiptVia = "default" | "browser" | DirectVia;
export type LabelVia = "download" | Exclude<DirectVia, "rawbt">;
export type LabelLanguage = "zpl" | "epl" | "tspl";

export interface HardwareConfig {
  receipt: { via: ReceiptVia; width: 0 | 58 | 80; image: boolean; baudRate: number; portId?: string };
  label: { via: LabelVia; language: LabelLanguage; baudRate: number; portId?: string };
  scale: ScaleConfig;
}

export const DEFAULT_HARDWARE: HardwareConfig = {
  receipt: { via: "default", width: 0, image: false, baudRate: 9600 },
  label: { via: "download", language: "zpl", baudRate: 9600 },
  scale: DEFAULT_SCALE,
};

const KEY = "shopretto-hardware";

export function loadHardware(): HardwareConfig {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
    return {
      receipt: { ...DEFAULT_HARDWARE.receipt, ...saved.receipt },
      label: { ...DEFAULT_HARDWARE.label, ...saved.label },
      scale: { ...DEFAULT_HARDWARE.scale, ...saved.scale },
    };
  } catch {
    return DEFAULT_HARDWARE;
  }
}

export function saveHardware(config: HardwareConfig) {
  localStorage.setItem(KEY, JSON.stringify(config));
}

/** How this till prints receipts when the app prints by itself. */
export const receiptVia = (config: HardwareConfig, shopDefault: "browser" | "usb" | undefined): Exclude<ReceiptVia, "default"> => {
  const via = config.receipt.via === "default" ? (shopDefault ?? "browser") : config.receipt.via;
  // The Android app has no browser print dialog: use the Bluetooth printer.
  return via === "browser" && isNativeApp() ? "bluetooth" : via;
};
