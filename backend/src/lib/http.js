// Origin that links handed to customers and integrations point back to.
// Behind the web app's proxy `Host` is the backend's internal address; the one
// the caller actually used arrives in X-Forwarded-Host.
const publicBaseUrl = (req) =>
  process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('x-forwarded-host')?.split(',')[0].trim() || req.get('host')}`;

// An Error that carries the HTTP status routes answer with.
const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

module.exports = { publicBaseUrl, httpError };
