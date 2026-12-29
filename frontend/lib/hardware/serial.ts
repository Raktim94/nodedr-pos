// Web Serial port access shared by the scale and serial / Bluetooth-serial
// printers. A granted port is remembered by its USB or Bluetooth identity so
// a till with both a scale and a printer opens the right one after a reload.
export interface SerialPortLike {
  open(o: { baudRate: number; dataBits?: number; parity?: string }): Promise<void>;
  close(): Promise<void>;
  getInfo(): object;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}
interface SerialLike {
  requestPort(): Promise<SerialPortLike>;
  getPorts(): Promise<SerialPortLike[]>;
}

const serial = () => {
  const s = (navigator as unknown as { serial?: SerialLike }).serial;
  if (!s) throw new Error("This browser has no serial port support. Use Chrome or Edge over HTTPS or localhost.");
  return s;
};

export const portId = (port: SerialPortLike) => JSON.stringify(port.getInfo());

// The port each device is on, for as long as the app is open. Scale and
// printers are kept apart so one is never written to in place of another.
export type SerialRole = "scale" | "receipt" | "label";
const chosen: Partial<Record<SerialRole, SerialPortLike>> = {};

/** The port picked for this device earlier, or the browser's picker (needs a click). */
export async function requestSerial(role: SerialRole, id?: string): Promise<SerialPortLike> {
  const current = chosen[role];
  if (current && (!id || portId(current) === id)) return current;
  const known = id ? (await serial().getPorts()).find((p) => portId(p) === id) : undefined;
  return (chosen[role] = known ?? (await serial().requestPort()));
}

/** Always shows the picker — used by the "Connect" buttons in Settings. */
export async function pickSerial(role: SerialRole): Promise<SerialPortLike> {
  return (chosen[role] = await serial().requestPort());
}
