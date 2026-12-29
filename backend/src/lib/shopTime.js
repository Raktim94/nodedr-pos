// The shop's time zone decides where "today" starts in the dashboard, reports
// and exports. Docker images run in UTC unless TZ is set, so the shop can pick
// its zone in the app; it is saved in the data folder and applied to the whole
// process (Node re-reads process.env.TZ when it changes).
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./dataDir');

const FILE = path.join(DATA_DIR, 'timezone');

function isTimeZone(zone) {
  if (typeof zone !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function saved() {
  try {
    const zone = fs.readFileSync(FILE, 'utf8').trim();
    return isTimeZone(zone) ? zone : null;
  } catch {
    return null;
  }
}

// The picked name is returned as picked: ICU reports some under older aliases.
const current = () => saved() || Intl.DateTimeFormat().resolvedOptions().timeZone;

function apply() {
  const zone = saved();
  if (zone) process.env.TZ = zone;
}

function save(zone) {
  if (!isTimeZone(zone)) throw Object.assign(new Error('Unknown time zone'), { status: 400 });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, `${zone}\n`);
  process.env.TZ = zone;
}

module.exports = { apply, save, saved, current, isTimeZone };
