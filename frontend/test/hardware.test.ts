import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWeight, ScaleError } from "../lib/scale.ts";
import { itemCandidates, parseScaleBarcode } from "../lib/scaleBarcode.ts";
import { packBitmap, rasterBytes, rawbtUrl } from "../lib/hardware/escpos.ts";

test("streaming scales: newest whole line wins, a cut-off line is ignored", () => {
  assert.equal(parseWeight("continuous", "ST,GS,   0.250kg\r\n"), 0.25);
  assert.equal(parseWeight("continuous", "  1.500 kg\r\nST,GS,  1.750kg\r\n  1.7"), 1.75);
  assert.equal(parseWeight("continuous", "ST,NT,+000.250 g\r\n"), 0);
  assert.equal(parseWeight("continuous", "W: 500 g\r"), 0.5);
  assert.equal(parseWeight("continuous", "2.000\r", "lb"), 0.907);
  assert.equal(parseWeight("continuous", "1.250"), null);
  assert.equal(parseWeight("continuous", "-0.020 kg\r"), null);
});

test("unstable readings are refused", () => {
  assert.throws(() => parseWeight("continuous", "ST,GS,1.0kg\r\nUS,GS,1.4kg\r\n"), ScaleError);
  assert.throws(() => parseWeight("toledo8217", "\x02?D\r"), ScaleError);
  assert.throws(() => parseWeight("mtsics", "S D      1.2 kg\r\n"), ScaleError);
  assert.throws(() => parseWeight("cas", "\x01\x02U  1.250kg"), ScaleError);
});

test("request/response protocols", () => {
  assert.equal(parseWeight("toledo8217", "\x0201.250\r"), 1.25);
  assert.equal(parseWeight("toledo8217", "\x0201.25"), null);
  assert.equal(parseWeight("mtsics", "S S     14.256 g\r\n"), 0.014);
  assert.equal(parseWeight("cas", "\x06\x01\x02S  1.250kgX\x03\x04"), 1.25);
});

test("scale label barcodes", () => {
  const templates = ["21IIIIIWWWWWC", "28IIIIXPPPPPC"];
  assert.deepEqual(parseScaleBarcode("2100042012509", templates), { item: "00042", weightKg: 1.25 });
  assert.deepEqual(parseScaleBarcode("2800425012996", templates), { item: "0042", price: 12.99 });
  assert.equal(parseScaleBarcode("2100042012503", templates), null); // bad check digit
  assert.equal(parseScaleBarcode("8901234567894", templates), null);
  assert.deepEqual(itemCandidates("00042"), ["00042", "42"]);
});

test("raster bitmap and RawBT link", () => {
  const rgba = new Uint8ClampedArray(8 * 4).fill(255);
  rgba.set([0, 0, 0, 255], 0);
  rgba.set([0, 0, 0, 255], 7 * 4);
  assert.deepEqual([...packBitmap(rgba, 8, 1)], [0x81]);
  const out = rasterBytes(new Uint8Array(300).fill(1), 8, false);
  assert.deepEqual([...out.slice(2, 10)], [0x1d, 0x76, 0x30, 0, 1, 0, 255, 0]);
  assert.equal(rawbtUrl(new Uint8Array([65])), "intent:base64,QQ==#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;");
});
