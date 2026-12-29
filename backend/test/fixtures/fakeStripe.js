// Preloaded into a test server: a card reader that reports PAID for whatever
// amount is written in the payment id (pi_<cents>_<n>).
const realFetch = global.fetch;
global.fetch = async (url, options) => {
  const m = /api\.stripe\.com\/v1\/payment_intents\/pi_(\d+)_\w+/.exec(String(url));
  if (!m) return realFetch(url, options);
  return new Response(JSON.stringify({ status: 'succeeded', amount: Number(m[1]), amount_received: Number(m[1]), currency: 'inr' }), { headers: { 'content-type': 'application/json' } });
};
