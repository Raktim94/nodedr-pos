// Shop-wide hardware settings: network printers and the layout of barcodes
// printed by label scales. Kept as a small JSON file in the data folder (it is
// configuration, not business data, so it needs no database migration).
const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const { DATA_DIR } = require('./dataDir');

const FILE = path.join(DATA_DIR, 'hardware.json');

// The server opens a TCP connection to whatever is saved here, so only
// printer ports on private LAN addresses are accepted: no hostnames (DNS can
// be re-pointed), no loopback, no link-local (cloud metadata lives there).
function isLanAddress(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m || m.slice(1).some((n) => Number(n) > 255 || (n.length > 1 && n[0] === '0'))) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127) return process.env.NODEDR_ALLOW_LOOPBACK_PRINTER === '1'; // tests
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const printer = z
  .object({
    host: z.string().trim().refine(isLanAddress, 'Enter the printer\'s LAN IP address, like 192.168.1.50'),
    port: z.number().int().min(9100).max(9109).default(9100),
  })
  .nullable();

// One letter per digit: digits are a fixed prefix, I = item code, W = weight in
// grams, P = price with two decimals, X = ignored. The 13th EAN digit is C.
const template = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{1,3}[IWPX]{9,11}C$/, 'Use 13 characters, for example 21IIIIIWWWWWC')
  .refine((t) => t.length === 13, 'The template must be 13 characters long')
  .refine((t) => /I/.test(t) && /[WP]/.test(t) && !(/W/.test(t) && /P/.test(t)), 'The template needs item digits (I) and either weight (W) or price (P)');

const schema = z.object({
  networkPrinter: printer.default(null),
  labelPrinter: printer.default(null),
  scaleBarcodes: z.array(template).max(10).default([]),
});

const DEFAULTS = schema.parse({});

function read() {
  try {
    return schema.parse(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('hardware settings are unreadable, using none:', err.message);
    return DEFAULTS;
  }
}

function write(patch) {
  const next = schema.parse({ ...read(), ...patch });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(next, null, 2));
  fs.renameSync(`${FILE}.tmp`, FILE);
  return next;
}

module.exports = { read, write, schema, isLanAddress };
