// Draws a receipt as a picture, using the browser's own fonts, so Hindi,
// Arabic, Chinese and every other script print correctly on thermal printers.
import QRCode from "qrcode";
import { packBitmap } from "./escpos.ts";

export type ReceiptBlock =
  | { t: "text" | "center"; s: string; bold?: boolean; wrap?: boolean }
  | { t: "row"; l: string; r: string; bold?: boolean }
  | { t: "rule" }
  | { t: "qr"; url: string };

const FONT_PX = 22;
const LINE = 30;
const MAX_HEIGHT = 6000;

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (ctx.measureText(next).width <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const ch of word) {
        if (ctx.measureText(line + ch).width > width) {
          lines.push(line);
          line = ch;
        } else line += ch;
      }
    }
    lines.push(line);
  }
  return lines;
}

export async function renderReceipt(blocks: ReceiptBlock[], paperMm: 58 | 80) {
  const width = paperMm === 58 ? 384 : 576;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = MAX_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("This browser cannot draw the receipt");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, MAX_HEIGHT);
  ctx.fillStyle = "#000";
  ctx.textBaseline = "top";
  const font = (bold?: boolean) => (ctx.font = `${bold ? 700 : 400} ${FONT_PX}px system-ui, sans-serif`);
  let y = 4;
  const draw = (s: string, x: number, align: CanvasTextAlign) => {
    ctx.textAlign = align;
    ctx.fillText(s, x, y);
  };

  for (const b of blocks) {
    if (b.t === "rule") {
      ctx.fillRect(0, y + LINE / 2, width, 2);
      y += LINE;
    } else if (b.t === "qr") {
      const size = Math.min(240, width);
      const qr = document.createElement("canvas");
      await QRCode.toCanvas(qr, b.url, { width: size, margin: 2 });
      ctx.drawImage(qr, (width - size) / 2, y, size, size);
      y += size + 8;
    } else if (b.t === "row") {
      font(b.bold);
      const right = ctx.measureText(b.r).width;
      const left = wrap(ctx, b.l, Math.max(width / 3, width - right - 12));
      // Too long to share a line: the amount goes underneath.
      const clash = ctx.measureText(left[left.length - 1]).width + right + 12 > width;
      left.forEach((l, i) => {
        draw(l, 0, "left");
        if (i < left.length - 1 || clash) y += LINE;
      });
      draw(b.r, width, "right");
      y += LINE;
    } else {
      font(b.bold);
      for (const l of wrap(ctx, b.s, width)) {
        if (b.t === "center") draw(l, width / 2, "center");
        else draw(l, 0, "left");
        y += LINE;
      }
    }
  }
  if (y + 4 > MAX_HEIGHT) throw new Error("This receipt is too long to print as a picture. Turn off image printing.");
  const height = y + 4;
  return { width, height, pixels: packBitmap(ctx.getImageData(0, 0, width, height).data, width, height) };
}
