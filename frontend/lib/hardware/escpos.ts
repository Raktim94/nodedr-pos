// Small pure ESC/POS helpers for printers the browser drives itself.
const ESC = 0x1b;
const GS = 0x1d;

export const DRAWER_KICK = new Uint8Array([ESC, 0x70, 0x00, 0x19, 0xfa]);

export function testSlip(): Uint8Array {
  const text = new TextEncoder().encode(`ShopRetto\nPrinter test OK\n${new Date().toISOString().slice(0, 16).replace("T", " ")}\n\n\n\n\n`);
  return concat(new Uint8Array([ESC, 0x40]), text, new Uint8Array([GS, 0x56, 0x00]));
}

export function concat(...parts: Uint8Array<ArrayBufferLike>[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** RGBA pixels → 1 bit per pixel, most significant bit first, 1 = black. */
export function packBitmap(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const rowBytes = width / 8;
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const dark = rgba[i + 3] > 127 && rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114 < 160;
      if (dark) out[y * rowBytes + (x >> 3)] |= 0x80 >> (x % 8);
    }
  }
  return out;
}

/** The same "GS v 0" framing the server applies, for browser-attached printers. */
export function rasterBytes(pixels: Uint8Array<ArrayBufferLike>, width: number, drawer: boolean): Uint8Array<ArrayBuffer> {
  const rowBytes = width / 8;
  const height = pixels.length / rowBytes;
  const parts: Uint8Array<ArrayBufferLike>[] = [new Uint8Array([ESC, 0x40])];
  for (let y = 0; y < height; y += 255) {
    const rows = Math.min(255, height - y);
    parts.push(new Uint8Array([GS, 0x76, 0x30, 0x00, rowBytes & 0xff, rowBytes >> 8, rows & 0xff, rows >> 8]));
    parts.push(pixels.subarray(y * rowBytes, (y + rows) * rowBytes));
  }
  parts.push(new Uint8Array([10, 10, 10, 10, GS, 0x56, 0x00]));
  if (drawer) parts.push(DRAWER_KICK);
  return concat(...parts);
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** RawBT (Android) prints whatever this link carries. */
export const rawbtUrl = (bytes: Uint8Array) => `intent:base64,${toBase64(bytes)}#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;`;
