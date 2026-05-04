'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const projectRoot = __dirname;
const publicDir = path.join(projectRoot, 'public');
const envFile = path.join(projectRoot, '.env');

loadEnvFile(envFile);

const PORT = Number(process.env.PORT || 3000);
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || 'FAKE-GOOGLE-MAPS-KEY-DEMO-2026';
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || `http://localhost:${PORT}`).replace(/\/$/, '');

const rateWindowMs = 60_000;
const maxRequestsPerWindow = 20;
const requestLog = new Map();

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp']
]);

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const equalsIndex = line.indexOf('=');
    if (equalsIndex === -1) {
      continue;
    }

    const key = line.slice(0, equalsIndex).trim();
    let value = line.slice(equalsIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload, null, 2));
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.end(text);
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://unpkg.com; connect-src 'self'; frame-ancestors 'none';"
  );
}

function isAllowedClient(req) {
  if (!ALLOWED_ORIGIN) {
    return true;
  }

  const origin = req.headers.origin || '';
  const referer = req.headers.referer || '';

  if (!origin && !referer) {
    return true;
  }

  if (origin && origin === ALLOWED_ORIGIN) {
    return true;
  }

  if (referer && referer.startsWith(ALLOWED_ORIGIN)) {
    return true;
  }

  return false;
}

function isRateLimited(req) {
  const now = Date.now();
  const clientId = req.socket.remoteAddress || 'unknown';
  const timestamps = requestLog.get(clientId) || [];
  const recent = timestamps.filter((timestamp) => now - timestamp < rateWindowMs);
  recent.push(now);
  requestLog.set(clientId, recent);
  return recent.length > maxRequestsPerWindow;
}

function sanitizeAddress(address) {
  return address.trim().replace(/\s+/g, ' ');
}

function createMockGeocode(address) {
  const normalized = address.toLowerCase();

  if (normalized.includes('uit') || normalized.includes('đại học công nghệ thông tin') || normalized.includes('thu duc')) {
    return {
      formatted_address: 'Khu phố 6, Linh Trung, Thủ Đức, TP. Hồ Chí Minh',
      place_id: 'mock-uit-001',
      location: {
        lat: 10.8700088,
        lng: 106.8004791
      }
    };
  }

  const digest = crypto.createHash('sha1').update(normalized).digest();
  const lat = 10.75 + (digest[0] / 255) * 0.25;
  const lng = 106.6 + (digest[1] / 255) * 0.35;

  return {
    formatted_address: `${sanitizeAddress(address)} (địa điểm mô phỏng)`,
    place_id: `mock-${digest.toString('hex').slice(0, 12)}`,
    location: {
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6))
    }
  };
}

function demoGeocode(req, res, requestUrl) {
  const addressParam = requestUrl.searchParams.get('address');
  if (!addressParam || !addressParam.trim()) {
    sendJson(res, 400, {
      ok: false,
      error: 'Missing address query parameter.'
    });
    return;
  }

  if (!isAllowedClient(req)) {
    sendJson(res, 403, {
      ok: false,
      error: 'Request blocked by origin guard.'
    });
    return;
  }

  if (isRateLimited(req)) {
    sendJson(res, 429, {
      ok: false,
      error: 'Too many requests. Please try again later.'
    });
    return;
  }

  const query = sanitizeAddress(addressParam);
  const result = createMockGeocode(query);

  sendJson(res, 200, {
    ok: true,
    provider: 'OpenStreetMap demo geocoder',
    query,
    status: 'OK',
    result_count: 1,
    result: {
      formatted_address: result.formatted_address,
      place_id: result.place_id,
      location: result.location,
      location_type: 'MOCK_ROOFTOP',
      viewport: null,
      types: ['demo_location']
    }
  });
}

function serveIndex(res) {
  const filePath = path.join(publicDir, 'index.html');
  fs.readFile(filePath, 'utf8', (error, content) => {
    if (error) {
      sendText(res, 500, 'Unable to load index.html');
      return;
    }

    sendText(res, 200, content, 'text/html; charset=utf-8');
  });
}

function serveStatic(res, requestUrl) {
  let pathname;

  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch (error) {
    sendText(res, 400, 'Bad request');
    return;
  }

  const filePath = path.normalize(path.join(publicDir, pathname));
  if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    sendText(res, 404, 'Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = mimeTypes.get(ext) || 'application/octet-stream';

  fs.readFile(filePath, (error, data) => {
    if (error) {
      sendText(res, 500, 'Unable to read file');
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  setSecurityHeaders(res);

  const host = req.headers.host || `localhost:${PORT}`;
  const requestUrl = new URL(req.url, `http://${host}`);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/') {
    serveIndex(res);
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/api/geocode') {
    demoGeocode(req, res, requestUrl);
    return;
  }

  if (req.method === 'GET') {
    serveStatic(res, requestUrl);
    return;
  }

  sendJson(res, 405, {
    ok: false,
    error: 'Method not allowed.'
  });
});

server.listen(PORT, () => {
  console.log(`Task 6 demo running at http://localhost:${PORT}`);
  console.log('Google Maps API key is kept server-side only for the demo.');
});