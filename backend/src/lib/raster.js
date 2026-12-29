// Wraps a 1-bit bitmap in ESC/POS "GS v 0" raster commands.
const ESC = 0x1b;
const GS = 0x1d;
const { DRAWER_KICK } = require('./escposReceipt');

const MAX_WIDTH = 832; // 104 mm at 203 dpi
const MAX_HEIGHT = 6000; // 75 cm of paper
const BAND = 255; // small bands suit printers with little buffer memory

function buildRaster({ width, height, data, drawer } = {}) {
  if (!Number.isInteger(width) || width < 8 || width > MAX_WIDTH || width % 8 !== 0) throw new Error('Invalid image width');
  if (!Number.isInteger(height) || height < 1 || height > MAX_HEIGHT) throw new Error('Invalid image height');
  const rowBytes = width / 8;
  const pixels = Buffer.from(String(data || ''), 'base64');
  if (pixels.length !== rowBytes * height) throw new Error('Image data does not match its size');
  const parts = [Buffer.from([ESC, 0x40])];
  for (let y = 0; y < height; y += BAND) {
    const rows = Math.min(BAND, height - y);
    parts.push(Buffer.from([GS, 0x76, 0x30, 0x00, rowBytes & 0xff, rowBytes >> 8, rows & 0xff, rows >> 8]));
    parts.push(pixels.subarray(y * rowBytes, (y + rows) * rowBytes));
  }
  parts.push(Buffer.from('\n\n\n\n'), Buffer.from([GS, 0x56, 0x00]));
  if (drawer === true) parts.push(DRAWER_KICK);
  return Buffer.concat(parts);
}

module.exports = { buildRaster };
