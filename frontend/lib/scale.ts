// Weighing-scale input over the Web Serial API (Chrome / Edge, secure context).
// Covers scales that stream their reading and the common request/response
// protocols. Parsing is unit-tested; see docs/HARDWARE.md for which makes use
// which. USB scales that present as keyboards need none of this — they type
// the weight like a scanner.
import { requestSerial, type SerialPortLike } from "./hardware/serial.ts";

export type ScaleProtocol = "continuous" | "toledo8217" | "mtsics" | "cas";
export type ScaleUnit = "kg" | "g" | "lb" | "oz";

export interface ScaleConfig {
  protocol: ScaleProtocol;
  baudRate: number;
  dataBits: 7 | 8;
  parity: "none" | "even" | "odd";
  /** Used when the scale sends a number without a unit. */
  unit: ScaleUnit;
  portId?: string;
}

export const SCALE_PRESETS: Record<ScaleProtocol, Pick<ScaleConfig, "baudRate" | "dataBits" | "parity">> = {
  continuous: { baudRate: 9600, dataBits: 8, parity: "none" },
  toledo8217: { baudRate: 9600, dataBits: 7, parity: "even" },
  mtsics: { baudRate: 9600, dataBits: 8, parity: "none" },
  cas: { baudRate: 9600, dataBits: 8, parity: "none" },
};

export const DEFAULT_SCALE: ScaleConfig = { protocol: "continuous", unit: "kg", ...SCALE_PRESETS.continuous };

export const scaleSupported = () => typeof navigator !== "undefined" && "serial" in navigator;

export class ScaleError extends Error {
  code: "unstable" | "none";
  constructor(code: "unstable" | "none") {
    super(
      code === "unstable"
        ? "The weight is still moving. Wait for the scale to settle and try again."
        : "No weight received. Check the protocol and baud rate in Settings → Hardware, and that an item is on the scale."
    );
    this.code = code;
  }
}

const TO_KG: Record<ScaleUnit, number> = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125 };
const toKg = (value: number, unit: string) => Math.round(value * TO_KG[unit.toLowerCase() as ScaleUnit] * 1000) / 1000;

// Returns kilograms, or null when the buffer does not yet hold a whole reply.
export function parseWeight(protocol: ScaleProtocol, buffer: string, fallbackUnit: ScaleUnit = "kg"): number | null {
  if (protocol === "cas") {
    // STA (S stable / U unstable), sign, weight, unit — inside SOH/STX framing.
    const m = /([SU])([ -])\s*(\d+(?:\.\d+)?)\s*(kg|lb|oz|g)/i.exec(buffer);
    if (!m) return null;
    if (m[1].toUpperCase() === "U") throw new ScaleError("unstable");
    return m[2] === "-" ? null : toKg(Number(m[3]), m[4]);
  }
  // Only whole lines: a reply cut off mid-number would read as a wrong weight.
  const lines = buffer.split(/[\r\n]+/);
  lines.pop();
  for (let i = lines.length - 1; i >= 0; i--) {
    // eslint-disable-next-line no-control-regex
    const line = lines[i].replace(/[\x00-\x1f]/g, "").trim();
    if (!line) continue;
    if (protocol === "toledo8217") {
      if (line.includes("?")) throw new ScaleError("unstable"); // status reply: in motion, over range…
      const m = /^(\d+(?:\.\d+)?)\s*(kg|lb|oz|g)?$/i.exec(line);
      if (m) return toKg(Number(m[1]), m[2] || fallbackUnit);
      continue;
    }
    if (protocol === "mtsics") {
      if (/^S [DI+-]/.test(line)) throw new ScaleError("unstable");
      const m = /^S S\s+(-?\d+(?:\.\d+)?)\s*(kg|lb|oz|g)\b/i.exec(line);
      if (m && Number(m[1]) >= 0) return toKg(Number(m[1]), m[2]);
      continue;
    }
    if (/^(US|U)\s*,/i.test(line)) throw new ScaleError("unstable");
    const m = /([+-]?)\s*(\d+(?:\.\d+)?)\s*(kg|g|lb|oz)?\b/i.exec(line.replace(/^(ST|S)\s*,\s*((GS|NT|TR)\s*,)?/i, ""));
    if (!m) continue;
    return m[1] === "-" ? null : toKg(Number(m[2]), m[3] || fallbackUnit);
  }
  return null;
}

const REQUEST: Record<ScaleProtocol, string> = { continuous: "", toledo8217: "W\r", mtsics: "S\r\n", cas: "\x05" };

export async function readScaleKg(config: ScaleConfig = DEFAULT_SCALE, listenMs = 1500): Promise<number> {
  const port = await requestSerial("scale", config.portId);
  await port.open({ baudRate: config.baudRate, dataBits: config.dataBits, parity: config.parity });
  if (!port.readable || !port.writable) {
    await port.close();
    throw new ScaleError("none");
  }
  const send = async (text: string) => {
    const writer = port.writable!.getWriter();
    try {
      await writer.write(new TextEncoder().encode(text));
    } finally {
      writer.releaseLock();
    }
  };
  const reader = port.readable.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let asked = false; // CAS: DC1 goes out once, after the scale answers ENQ with ACK
  const stop = setTimeout(() => reader.cancel().catch(() => {}), listenMs);
  try {
    if (REQUEST[config.protocol]) await send(REQUEST[config.protocol]);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (config.protocol === "cas" && !asked && buf.includes("\x06")) {
        asked = true;
        await send("\x11");
      }
      // A requested reply is complete as soon as it parses. A streaming scale
      // is listened to for the whole window so the newest reading wins.
      if (config.protocol !== "continuous") {
        const kg = parseWeight(config.protocol, buf, config.unit);
        if (kg != null) return kg;
      }
    }
  } finally {
    clearTimeout(stop);
    // Cancelling also drops buffered bytes, so the next read is a fresh one.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await port.close().catch(() => {});
  }
  const kg = parseWeight(config.protocol, buf, config.unit);
  if (kg == null) throw new ScaleError("none");
  return kg;
}
