// Printers attached to the device running the browser. All of these need a
// secure context (HTTPS or localhost) and Chrome or Edge, except RawBT, which
// needs the RawBT app on Android.
import { rawbtUrl, toBase64 } from "./escpos.ts";
import { callNative, isNativeApp } from "../native.ts";
import { portId, pickSerial, requestSerial } from "./serial.ts";

export type BrowserVia = "bluetooth" | "serial" | "webusb" | "rawbt";
export type Role = "receipt" | "label";

export const isBrowserVia = (via: string): via is BrowserVia => ["bluetooth", "serial", "webusb", "rawbt"].includes(via);

export function transportSupported(via: BrowserVia): boolean {
  if (typeof navigator === "undefined") return false;
  // The Android app prints to paired Bluetooth printers itself.
  if (via === "bluetooth" && isNativeApp()) return true;
  if (via === "rawbt") return /android/i.test(navigator.userAgent);
  return { bluetooth: "bluetooth", serial: "serial", webusb: "usb" }[via] in navigator;
}

// Services used by common BLE receipt and label printers. A page may only use
// services it names when pairing.
const BLE_SERVICES = [
  "000018f0-0000-1000-8000-00805f9b34fb",
  "0000ff00-0000-1000-8000-00805f9b34fb",
  "0000ffe0-0000-1000-8000-00805f9b34fb",
  "49535343-fe7d-4ae5-8fa9-9fafd205e455",
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
];

/* eslint-disable @typescript-eslint/no-explicit-any -- Web Bluetooth and WebUSB have no DOM types */
const nav = () => navigator as any;
// Paired devices stay usable while the app is open (moving between pages too).
const ble: Partial<Record<Role, any>> = {};
const usbDevices: Partial<Record<Role, any>> = {};

/** Opens the browser's device picker (must follow a click). Returns a name to show. */
export async function connectPrinter(via: BrowserVia, role: Role): Promise<{ name: string; portId?: string }> {
  if (via === "bluetooth" && isNativeApp()) return { name: await callNative("pickPrinter") };
  if (via === "bluetooth") {
    ble[role] = await nav().bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
    return { name: ble[role].name || "Bluetooth" };
  }
  if (via === "webusb") {
    usbDevices[role] = await nav().usb.requestDevice({ filters: [] });
    return { name: usbDevices[role].productName || "USB" };
  }
  if (via === "serial") {
    const port = await pickSerial(role);
    return { name: "Serial", portId: portId(port) };
  }
  return { name: "RawBT" };
}

async function writeBluetooth(role: Role, data: Uint8Array) {
  if (!ble[role]) await connectPrinter("bluetooth", role);
  const server = await ble[role].gatt.connect();
  const services = await server.getPrimaryServices();
  for (const service of services) {
    for (const c of await service.getCharacteristics()) {
      const { write, writeWithoutResponse } = c.properties;
      if (!write && !writeWithoutResponse) continue;
      // Small chunks: cheap printers drop bytes from long writes.
      for (let i = 0; i < data.length; i += 100) {
        const chunk = data.slice(i, i + 100);
        if (write) await c.writeValueWithResponse(chunk);
        else {
          await c.writeValueWithoutResponse(chunk);
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      return;
    }
  }
  throw new Error("This Bluetooth device has no printing service the app knows. Try serial (classic Bluetooth) or RawBT.");
}

async function writeUsb(role: Role, data: Uint8Array) {
  if (!usbDevices[role]) {
    const granted = await nav().usb.getDevices();
    if (granted.length === 1) usbDevices[role] = granted[0];
    else await connectPrinter("webusb", role);
  }
  const device = usbDevices[role];
  await device.open();
  try {
    if (!device.configuration) await device.selectConfiguration(1);
    const faces = device.configuration.interfaces
      .map((i: any) => ({ number: i.interfaceNumber, alt: i.alternate }))
      .filter((i: any) => i.alt.endpoints.some((e: any) => e.direction === "out" && e.type === "bulk"))
      .sort((a: any, b: any) => Number(b.alt.interfaceClass === 7) - Number(a.alt.interfaceClass === 7));
    if (!faces.length) throw new Error("This USB device is not a printer");
    const face = faces[0];
    await device.claimInterface(face.number);
    const out = face.alt.endpoints.find((e: any) => e.direction === "out" && e.type === "bulk");
    const result = await device.transferOut(out.endpointNumber, data);
    if (result.status !== "ok") throw new Error(`The USB printer refused the data (${result.status})`);
  } finally {
    await device.close();
  }
}

async function writeSerial(role: Role, data: Uint8Array, baudRate: number, id?: string) {
  const port = await requestSerial(role, id);
  await port.open({ baudRate });
  try {
    const writer = port.writable!.getWriter();
    try {
      await writer.write(data);
    } finally {
      writer.releaseLock();
    }
  } finally {
    await port.close();
  }
}

export async function writeDevice(via: BrowserVia, role: Role, data: Uint8Array, serialOptions: { baudRate: number; portId?: string }) {
  if (!transportSupported(via)) {
    throw new Error("This browser cannot reach that printer. Use Chrome or Edge over HTTPS (or RawBT on Android).");
  }
  if (via === "bluetooth" && isNativeApp()) await callNative("print", toBase64(data));
  else if (via === "bluetooth") await writeBluetooth(role, data);
  else if (via === "webusb") await writeUsb(role, data);
  else if (via === "serial") await writeSerial(role, data, serialOptions.baudRate, serialOptions.portId);
  else window.location.href = rawbtUrl(data);
}
