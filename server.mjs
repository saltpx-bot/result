#!/usr/bin/env node
/**
 * Result Portal — server-side transcript proxy.
 *
 * The roll-number mappings and the upstream transcript URL live only in this
 * process. Browsers talk to this server and receive PDF bytes; they never
 * receive a student ID, an upstream URL, or a link they can edit.
 */

import http from 'node:http';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------------------
// Private configuration — never copied to the browser.
// Program codes: '' = Core, 'B' = BDA, 'H' = HCM, 'F' = BIFS.
// Each base is the student ID for serial 001 of that year + program.
// ---------------------------------------------------------------------------
const BASES = Object.freeze({
  '2018': Object.freeze({ '': 42816 }),
  '2020': Object.freeze({ '': 43696 }),
  '2022': Object.freeze({ '': 44773, 'B': 45099 }),
  '2024': Object.freeze({ '': 47414 }),
  '2025': Object.freeze({ '': 48669, 'B': 51716, 'H': 47875, 'F': 47936 }),
  '2026': Object.freeze({ '': 52419, 'H': 52157 }),
});

const PROGRAM_NAMES = Object.freeze({ '': 'Core', 'B': 'BDA', 'H': 'HCM', 'F': 'BIFS' });
const MAX_SERIAL = Object.freeze({ '': 330, 'B': 200, 'H': 80, 'F': 140 });
const ROLL_PATTERN = /^([A-Za-z]?)(\d{4})(\d+)$/;
const UPSTREAM_TRANSCRIPT_URL =
  'https://erp.gim.ac.in/evarsityportal/students/report/rptTranscriptReport.jsp';

// Public catalogue metadata only. IDs, bases, and the upstream URL stay private.
// These labels are safe to send to the browser via GET /api/availability.
const PROGRAM_CATALOG = Object.freeze({
  '': Object.freeze({ code: 'PGDM', name: 'Core' }),
  'B': Object.freeze({ code: 'BDA', name: 'Big Data Analytics' }),
  'H': Object.freeze({ code: 'HCM', name: 'Healthcare Management' }),
  'F': Object.freeze({ code: 'BIFS', name: 'Banking Insurance and Financial' }),
});
const PROGRAM_ORDER = Object.freeze(['', 'B', 'H', 'F']);

/**
 * Derive the publicly visible list from configured BASES only. This guarantees
 * the page never advertises a batch/program that the server cannot resolve.
 */
function buildAvailability() {
  return Object.freeze(
    Object.keys(BASES)
      .sort((a, b) => Number(b) - Number(a))
      .map((year) => Object.freeze({
        year,
        programs: Object.freeze(
          PROGRAM_ORDER
            .filter((code) => Object.prototype.hasOwnProperty.call(BASES[year], code))
            .map((code) => PROGRAM_CATALOG[code]),
        ),
      })),
  );
}
const AVAILABILITY = buildAvailability();

// ---------------------------------------------------------------------------
// HTTP response helpers
// ---------------------------------------------------------------------------
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
});

const MIME_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.pfb': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
});

class PublicError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'PublicError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { error: { code, message } }, extraHeaders);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function readInteger(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function readBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return value === true || value === '1' || value === 'true' || value === 'TRUE';
}

function resolveConfig(env = process.env, overrides = {}) {
  return {
    port: readInteger(env.PORT, 3000, { min: 0, max: 65535 }),
    host: env.HOST || '0.0.0.0',
    trustProxy: readBoolean(env.TRUST_PROXY, false),
    upstreamTimeoutMs: readInteger(env.UPSTREAM_TIMEOUT_MS, 18000, { min: 1000, max: 60000 }),
    upstreamAttempts: readInteger(env.UPSTREAM_ATTEMPTS, 2, { min: 1, max: 4 }),
    upstreamRetryDelayMs: readInteger(env.UPSTREAM_RETRY_DELAY_MS, 350, { min: 0, max: 5000 }),
    minTranscriptBytes: readInteger(env.MIN_TRANSCRIPT_BYTES, 1024, { min: 5, max: 100000 }),
    maxTranscriptBytes: readInteger(env.MAX_TRANSCRIPT_BYTES, 8 * 1024 * 1024, { min: 1024, max: 50 * 1024 * 1024 }),
    cacheTtlMs: readInteger(env.TRANSCRIPT_CACHE_TTL_MS, 10 * 60 * 1000, { min: 0, max: 60 * 60 * 1000 }),
    maxCacheEntries: readInteger(env.TRANSCRIPT_CACHE_MAX_ENTRIES, 100, { min: 0, max: 5000 }),
    rateLimitWindowMs: readInteger(env.RATE_LIMIT_WINDOW_MS, 10 * 60 * 1000, { min: 1000, max: 24 * 60 * 60 * 1000 }),
    rateLimitMax: readInteger(env.RATE_LIMIT_MAX, 30, { min: 1, max: 10000 }),
    maxBodyBytes: 4096,
    fetchImpl: overrides.fetchImpl || globalThis.fetch,
    logger: overrides.logger || null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Roll-number validation and mapping (server-side only)
// ---------------------------------------------------------------------------
function parseRoll(raw) {
  if (typeof raw !== 'string') {
    throw new PublicError(400, 'invalid_format', 'Invalid format. Use e.g. 2025XXX');
  }

  const compact = raw.replace(/\s+/g, '');
  if (!compact) {
    throw new PublicError(400, 'empty_roll', 'Please enter a roll number.');
  }

  const normalized = compact.replace(/^[a-z]/, (letter) => letter.toUpperCase());
  const match = ROLL_PATTERN.exec(normalized);
  if (!match) {
    throw new PublicError(400, 'invalid_format', 'Invalid format. Use e.g. 2025XXX');
  }

  const letter = match[1];
  const year = match[2];
  const serialText = match[3];
  const serial = Number(serialText);
  const programName = Object.prototype.hasOwnProperty.call(PROGRAM_NAMES, letter)
    ? PROGRAM_NAMES[letter]
    : letter;

  const yearBases = Object.prototype.hasOwnProperty.call(BASES, year) ? BASES[year] : null;
  if (!yearBases || !Object.prototype.hasOwnProperty.call(yearBases, letter)) {
    throw new PublicError(404, 'unknown_mapping', 'No mapping for ' + year + ' + "' + programName + '".');
  }

  if (!Number.isSafeInteger(serial) || serial < 1 || serial > MAX_SERIAL[letter]) {
    throw new PublicError(
      400,
      'invalid_serial',
      'Invalid serial number. Enter a number from 1 to ' + MAX_SERIAL[letter] + ' for ' + programName + '.',
    );
  }

  return {
    letter,
    year,
    serial,
    normalized,
    studentId: yearBases[letter] + (serial - 1),
  };
}

// ---------------------------------------------------------------------------
// Request parsing, client identity, and rate limiting
// ---------------------------------------------------------------------------
async function readJsonBody(req, maxBytes) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new PublicError(415, 'unsupported_media_type', 'Please try again.');
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new PublicError(413, 'payload_too_large', 'Please enter a roll number.');
    }
    chunks.push(chunk);
  }

  if (total === 0) {
    throw new PublicError(400, 'invalid_json', 'Please try again.');
  }

  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new PublicError(400, 'invalid_json', 'Please try again.');
  }
}

function clientAddress(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------
export function createPortalServer(options = {}) {
  const config = resolveConfig(process.env, options);

  /** studentId -> { pdf: Buffer, expiresAt: number } */
  const transcriptCache = new Map();
  /** studentId -> Promise<Buffer> (coalesces concurrent lookups) */
  const inflight = new Map();
  /** client address -> { count, resetAt } */
  const rateBuckets = new Map();

  function hitRateLimit(req) {
    const now = Date.now();

    if (rateBuckets.size > 5000) {
      for (const [key, bucket] of rateBuckets) {
        if (bucket.resetAt <= now) rateBuckets.delete(key);
      }
      while (rateBuckets.size >= 10000) {
        rateBuckets.delete(rateBuckets.keys().next().value);
      }
    }

    const key = clientAddress(req, config.trustProxy);
    let bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + config.rateLimitWindowMs };
      rateBuckets.set(key, bucket);
    }

    if (bucket.count >= config.rateLimitMax) {
      return { limited: true, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
    }

    bucket.count += 1;
    return { limited: false, retryAfter: 0 };
  }

  async function requestUpstreamOnce(studentId) {
    const url = UPSTREAM_TRANSCRIPT_URL + '?studentId=' + encodeURIComponent(String(studentId));
    const response = await config.fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { Accept: 'application/pdf,*/*;q=0.8' },
      signal: AbortSignal.timeout(config.upstreamTimeoutMs),
    });

    if (!response.ok) throw new Error('Upstream returned HTTP ' + response.status);

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/pdf')) throw new Error('Upstream did not return a PDF');

    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > config.maxTranscriptBytes) {
      throw new Error('Upstream PDF exceeds size limit');
    }

    const pdf = Buffer.from(await response.arrayBuffer());
    const hasPdfSignature = pdf.length >= 5 && pdf.subarray(0, 5).toString('latin1') === '%PDF-';
    // The ERP renders an empty one-page Jasper report (~914 bytes) when it has
    // no transcript to return. Treat that as unavailable, not as a document.
    if (!hasPdfSignature || pdf.length < config.minTranscriptBytes || pdf.length > config.maxTranscriptBytes) {
      throw new Error('Upstream returned an empty or invalid PDF');
    }
    return pdf;
  }

  async function fetchTranscript(studentId) {
    const key = String(studentId);
    const now = Date.now();
    const hit = transcriptCache.get(key);
    if (hit && hit.expiresAt > now) return hit.pdf;
    if (hit) transcriptCache.delete(key);
    if (inflight.has(key)) return inflight.get(key);

    const pending = (async () => {
      let lastError = null;
      for (let attempt = 1; attempt <= config.upstreamAttempts; attempt += 1) {
        try {
          const pdf = await requestUpstreamOnce(key);
          if (config.cacheTtlMs > 0 && config.maxCacheEntries > 0) {
            if (transcriptCache.has(key)) transcriptCache.delete(key);
            while (transcriptCache.size >= config.maxCacheEntries) {
              transcriptCache.delete(transcriptCache.keys().next().value);
            }
            transcriptCache.set(key, { pdf, expiresAt: Date.now() + config.cacheTtlMs });
          }
          return pdf;
        } catch (error) {
          lastError = error;
          if (attempt < config.upstreamAttempts && config.upstreamRetryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, config.upstreamRetryDelayMs));
          }
        }
      }
      throw lastError || new Error('Upstream unavailable');
    })();

    inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      inflight.delete(key);
    }
  }

  async function handleTranscript(req, res) {
    const startedAt = Date.now();
    let status = 200;

    try {
      const limit = hitRateLimit(req);
      if (limit.limited) {
        status = 429;
        req.resume();
        sendError(
          res,
          429,
          'rate_limited',
          'Too many attempts. Please wait a few minutes and try again.',
          { 'Retry-After': String(limit.retryAfter) },
        );
        return;
      }

      const payload = await readJsonBody(req, config.maxBodyBytes);
      const roll = parseRoll(payload.roll);
      const pdf = await fetchTranscript(roll.studentId);

      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/pdf',
        'Content-Length': pdf.length,
        'Content-Disposition': 'inline; filename="transcript.pdf"',
        'Cache-Control': 'no-store, max-age=0',
        'Pragma': 'no-cache',
      });
      res.end(pdf);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof PublicError) {
        status = error.status;
        sendError(res, error.status, error.code, error.message, error.headers);
      } else {
        status = 503;
        sendError(
          res,
          503,
          'transcript_unavailable',
          'Your transcript is temporarily unavailable. Please try again in a moment.',
        );
      }
    } finally {
      if (config.logger && typeof config.logger.info === 'function') {
        // Intentionally log no roll number, student ID, PDF bytes, or upstream URL.
        config.logger.info(JSON.stringify({ event: 'transcript_request', status, durationMs: Date.now() - startedAt }));
      }
    }
  }

  async function serveStatic(req, res, pathname) {
    let relative;
    try {
      relative = decodeURIComponent(pathname);
    } catch {
      sendError(res, 400, 'bad_request', 'Bad request.');
      return;
    }

    if (relative === '/') relative = '/index.html';
    if (relative.includes('\0') || relative.includes('\\')) {
      sendError(res, 404, 'not_found', 'Not found.');
      return;
    }

    const filePath = path.resolve(PUBLIC_DIR, '.' + relative);
    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
      sendError(res, 404, 'not_found', 'Not found.');
      return;
    }

    let body;
    try {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) throw new Error('not a file');
      body = await readFile(filePath);
    } catch {
      sendError(res, 404, 'not_found', 'Not found.');
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    const isVendor = relative.startsWith('/vendor/');
    const isAppShell = extension === '.html' || relative === '/app.js' || relative === '/styles.css';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': isVendor ? 'public, max-age=31536000, immutable' : isAppShell ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const server = http.createServer(async (req, res) => {
    try {
      let pathname;
      try {
        pathname = new URL(req.url || '/', 'http://portal.local').pathname;
      } catch {
        sendError(res, 400, 'bad_request', 'Bad request.');
        return;
      }

      if (pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendError(res, 405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET, HEAD' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/availability') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendError(res, 405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET, HEAD' });
          return;
        }
        sendJson(res, 200, { batches: AVAILABILITY }, { 'Cache-Control': 'public, max-age=300' });
        return;
      }

      if (pathname === '/api/transcript') {
        if (req.method !== 'POST') {
          sendError(res, 405, 'method_not_allowed', 'Method not allowed.', { Allow: 'POST' });
          return;
        }
        await handleTranscript(req, res);
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendError(res, 404, 'not_found', 'Not found.');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendError(res, 405, 'method_not_allowed', 'Method not allowed.', { Allow: 'GET, HEAD' });
        return;
      }

      await serveStatic(req, res, pathname);
    } catch {
      if (!res.headersSent) sendError(res, 500, 'server_error', 'Something went wrong. Please try again.');
      else res.destroy();
    }
  });

  // Do not hold sockets open indefinitely for a slow client.
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  return server;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const config = resolveConfig(process.env);
  const server = createPortalServer({ ...config, logger: console });
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const displayHost = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
    console.log(`Result Portal listening on http://${displayHost}:${address.port}`);
  });

  const shutdown = (signal) => {
    console.log(`${signal} received; closing server.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
