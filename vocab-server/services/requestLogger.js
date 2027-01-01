const crypto = require('crypto');

const MAX_REQUEST_ID_LENGTH = 64;

function sanitizeRequestId(raw) {
  if (raw === undefined || raw === null) return '';
  const value = Array.isArray(raw) ? String(raw[0] ?? '') : String(raw);
  return value.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, MAX_REQUEST_ID_LENGTH);
}

function extractSafePath(req) {
  const rawUrl = String(req.originalUrl || req.url || req.path || '/');
  const queryIndex = rawUrl.indexOf('?');
  const hashIndex = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  return rawUrl.slice(0, end) || '/';
}

function createRequestLoggerMiddleware({ logger = console.info } = {}) {
  return function requestLoggerMiddleware(req, res, next) {
    const inboundId = sanitizeRequestId(req.headers && req.headers['x-request-id']);
    const requestId = inboundId || crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startedNs = process.hrtime.bigint();
    res.on('finish', () => {
      const safePath = extractSafePath(req);
      if (!safePath.startsWith('/api/')) return;
      const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startedNs) / 1e6));
      const method = String(req.method || 'GET').toUpperCase();
      const user = (req.auth && req.auth.userId) ? String(req.auth.userId) : '-';
      logger(`[HTTP] rid=${requestId} method=${method} path=${safePath} status=${res.statusCode} ms=${durationMs} user=${user}`);
    });

    next();
  };
}

module.exports = {
  createRequestLoggerMiddleware,
  sanitizeRequestId,
};
