// One door to the printers the server can reach itself: USB on this machine,
// or a LAN/Wi-Fi printer listening on port 9100 ("raw"/JetDirect), which
// Epson, Star, Xprinter, TSC, Zebra and most others support.
const net = require('net');
const { sendRaw, PrinterNotFoundError } = require('./escposUsb');
const settings = require('./hardwareSettings');

function sendTcp({ host, port }, buffer, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = (why) => {
      socket.destroy();
      reject(new PrinterNotFoundError(`Network printer ${host}:${port} ${why}. Check it is on, and on this network.`));
    };
    socket.setTimeout(timeoutMs, () => fail('did not answer'));
    socket.once('error', (err) => fail(`could not be reached (${err.code || err.message})`));
    socket.once('connect', () => socket.end(buffer, () => {
      socket.destroy();
      resolve();
    }));
  });
}

async function send(via, buffer, role = 'receipt') {
  if (via !== 'network') return sendRaw(buffer);
  const { networkPrinter, labelPrinter } = settings.read();
  const target = role === 'label' ? labelPrinter || networkPrinter : networkPrinter;
  if (!target) throw new PrinterNotFoundError('No network printer is set up. Add its IP address in Settings → Hardware.');
  return sendTcp(target, buffer);
}

module.exports = { send, sendTcp };
