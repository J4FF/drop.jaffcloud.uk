import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DROP_DATA_DIR || path.join(APP_DIR, 'data');
const FILE_DIR = process.env.DROP_FILE_DIR || path.join(APP_DIR, 'storage', 'files');
const UPLOAD_DIR = process.env.DROP_UPLOAD_DIR || path.join(APP_DIR, 'storage', 'uploads');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PASSWORD_FILE = path.join(DATA_DIR, 'admin-password.txt');
const HOST = process.env.DROP_HOST || '0.0.0.0';
const PORT = Number.parseInt(process.env.DROP_PORT || process.env.PORT || '8787', 10);
const JSON_LIMIT = 1024 * 1024;
const STREAM_HIGH_WATER_MARK = 1024 * 1024;
const MAX_CHUNK_BYTES = 96 * 1024 * 1024;
const MAX_TOTAL_CHUNKS = 20000;
const MAX_OPEN_UPLOADS_PER_CLIENT = 100;
const FINALIZE_WAIT_MS = 1000 * 20;
const COMPLETED_UPLOAD_TTL_MS = 1000 * 60 * 60;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24;
const SESSION_RENEW_MS = 1000 * 60 * 10;
const UPLOAD_SESSION_TTL_MS = 1000 * 60 * 60 * 48;
const PUBLIC_FILE_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const DIRECT_ACCESS_TTL_MS = 1000 * 60 * 15;
const DOWNLOAD_GRANT_TTL_MS = 1000 * 60 * 60 * 6;
const MAX_EXPIRY_SECONDS = 60 * 60 * 24 * 365 * 100;
const PBKDF2_ITERATIONS = 210000;
const MAX_PASSWORD_LENGTH = 1024;
const MIN_ADMIN_PASSWORD_LENGTH = 10;
const LOGIN_ATTEMPTS = 10;
const SHARE_PASSWORD_ATTEMPTS = 20;
const ATTEMPT_WINDOW_MS = 1000 * 60 * 15;
const SHARE_MISS_LIMIT = 60;
const SHARE_MISS_WINDOW_MS = 1000 * 60 * 10;
const PUBLIC_MAX_FILE_BYTES = parseBytes(process.env.DROP_PUBLIC_MAX_FILE);
const PUBLIC_QUOTA_BYTES = parseBytes(process.env.DROP_PUBLIC_QUOTA);
const MIN_FREE_BYTES = parseBytes(process.env.DROP_MIN_FREE, 1024 ** 3);
const UPLOAD_PARALLEL = Math.min(Math.max(Number.parseInt(process.env.DROP_UPLOAD_PARALLEL || '6', 10) || 6, 1), 16);
const TRUSTED_PROXIES = new Set(csvValues(process.env.DROP_TRUSTED_PROXIES || ''));
const UPLOAD_BASE_URL = normalizeBaseUrl(process.env.DROP_UPLOAD_BASE_URL || '');
const PUBLIC_ORIGIN = normalizeOrigin(process.env.DROP_PUBLIC_ORIGIN || '');
const UPLOAD_ORIGINS = uploadOrigins(process.env.DROP_UPLOAD_PORTS || '');
const COOKIE_DOMAIN = cleanCookieDomain(process.env.DROP_COOKIE_DOMAIN || '');
const CORS_ORIGINS = new Set([
  PUBLIC_ORIGIN,
  ...csvValues(process.env.DROP_CORS_ORIGINS || '')
    .map((origin) => normalizeOrigin(origin))
].filter(Boolean));
const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self'",
  "frame-src 'self'",
  ['connect-src', "'self'", UPLOAD_BASE_URL, ...UPLOAD_ORIGINS].filter(Boolean).join(' '),
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join('; ');
const RAW_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox";
const TOKEN_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const pbkdf2 = promisify(crypto.pbkdf2);
const fileExpiryTimers = new Map();
const uploadSessions = new Map();
const completedUploads = new Map();
const downloadGrants = new Map();
const rateBuckets = new Map();

const GERMAN_WORDS = [
  'ab', 'als', 'am', 'an', 'auf', 'aus', 'bei', 'bis', 'da', 'das', 'dem', 'den', 'der', 'des', 'die', 'du', 'ein', 'er', 'es', 'im', 'in', 'ist', 'ja', 'man', 'mit', 'nach', 'ob', 'oder', 'so', 'um', 'und', 'uns', 'von', 'vor', 'was', 'wie', 'wir', 'zu', 'arm', 'bad', 'bau', 'box', 'bus', 'ei', 'eis', 'elf', 'fee', 'gas', 'gut', 'hai', 'hof', 'hut', 'ich', 'ihm', 'ihn', 'ihr', 'job', 'kuh', 'kur', 'lob', 'los', 'mai', 'mal', 'mut', 'nah', 'neu', 'nie', 'not', 'nun', 'nur', 'oft', 'ohr', 'ost', 'rad', 'rat', 'roh', 'rot', 'ruf', 'sau', 'see', 'sie', 'tag', 'tal', 'tee', 'tod', 'ton', 'tot', 'tun', 'uhr', 'viel', 'vom', 'war', 'weg', 'wem', 'wen', 'wer', 'wo', 'wut', 'zug'
];

// Three words keep the link readable, the suffix makes it impractical to guess.
function generateShareToken() {
  for (;;) {
    const words = Array.from({ length: 3 }, () => GERMAN_WORDS[crypto.randomInt(GERMAN_WORDS.length)]);
    const suffix = Array.from({ length: 5 }, () => TOKEN_ALPHABET[crypto.randomInt(TOKEN_ALPHABET.length)]).join('');
    const token = `${words.join('-')}-${suffix}`;
    if (!Object.hasOwn(db.shares, token)) {
      return token;
    }
  }
}

const MIME_TYPES = {
  '.aac': 'audio/aac',
  '.avi': 'video/x-msvideo',
  '.avif': 'image/avif',
  '.bin': 'application/octet-stream',
  '.bmp': 'image/bmp',
  '.bash': 'text/x-shellscript; charset=utf-8',
  '.c': 'text/x-c; charset=utf-8',
  '.cpp': 'text/x-c++; charset=utf-8',
  '.cs': 'text/x-csharp; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
  '.flac': 'audio/flac',
  '.gif': 'image/gif',
  '.go': 'text/x-go; charset=utf-8',
  '.h': 'text/x-c; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.java': 'text/x-java-source; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/jsx; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.kt': 'text/x-kotlin; charset=utf-8',
  '.kts': 'text/x-kotlin; charset=utf-8',
  '.m4a': 'audio/mp4',
  '.md': 'text/markdown; charset=utf-8',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.ogv': 'video/ogg',
  '.pdf': 'application/pdf',
  '.php': 'text/x-php; charset=utf-8',
  '.png': 'image/png',
  '.py': 'text/x-python; charset=utf-8',
  '.rb': 'text/x-ruby; charset=utf-8',
  '.rs': 'text/x-rust; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.sql': 'application/sql; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.swift': 'text/x-swift; charset=utf-8',
  '.toml': 'application/toml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/tsx; charset=utf-8',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml': 'application/yaml; charset=utf-8',
  '.zip': 'application/zip'
};

let db;
let activeSave = null;
let queuedSave = null;
let lazySaveTimer = null;
let passwordQueue = Promise.resolve();
let singleUploadBytes = 0;

await boot();

async function boot() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(FILE_DIR, { recursive: true });
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  db = await loadDb();
  if (process.argv.includes('--reset-password')) {
    await resetAdminPassword();
    return;
  }
  await restoreUploadSessions();
  await purgeExpiredFiles();
  await purgeExpiredUploads();
  scheduleFileExpiryTimers();
  setInterval(() => purgeExpiredFiles().catch(console.error), 1000 * 60 * 30).unref();
  setInterval(() => purgeExpiredUploads().catch(console.error), 1000 * 60 * 30).unref();
  setInterval(pruneMemory, 1000 * 60).unref();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (isConnectionAbort(error)) {
        res.destroy();
        return;
      }
      if (error.statusCode && !res.headersSent) {
        sendJson(res, error.statusCode, { error: error.message }, { Connection: 'close' });
        return;
      }
      console.error(error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' });
      } else {
        res.destroy(error);
      }
    });
  });

  // Longer than the idle time of cloudflared (90s) and Caddy (120s). With Node's
  // 5s default the proxy can reuse a connection that is just being closed, which
  // shows up as sporadic 502s in the middle of an upload.
  server.keepAliveTimeout = 1000 * 125;
  server.headersTimeout = 1000 * 130;
  server.requestTimeout = 0;
  server.timeout = 1000 * 60 * 10;
  server.listen(PORT, HOST, () => {
    console.log(`JaffDrop listening on http://${HOST}:${PORT}`);
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => shutdown(server));
  }
}

async function shutdown(server) {
  server.close();
  await saveDb().catch(console.error);
  process.exit(0);
}

async function resetAdminPassword() {
  const password = crypto.randomBytes(18).toString('base64url');
  db.config.adminPassword = await hashPassword(password);
  db.sessions = {};
  await saveDb();
  await fsp.writeFile(PASSWORD_FILE, `${password}\n`, { mode: 0o600 });
  console.log(`New admin password written to ${PASSWORD_FILE}`);
}

function pruneMemory() {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt <= now) rateBuckets.delete(key);
  }
  for (const [key, expiresAt] of downloadGrants) {
    if (expiresAt <= now) downloadGrants.delete(key);
  }
  for (const [key, entry] of completedUploads) {
    if (entry.expiresAt <= now) completedUploads.delete(key);
  }
  for (const [key, expiresAt] of Object.entries(db.sessions)) {
    if (expiresAt <= now) delete db.sessions[key];
  }
}

async function loadDb() {
  try {
    const parsed = JSON.parse(await fsp.readFile(DB_FILE, 'utf8'));
    parsed.files ||= {};
    parsed.shares ||= {};
    parsed.config ||= {};
    parsed.stats ||= {};
    parsed.sessions ||= {};
    parsed.config.sessionSecret ||= crypto.randomBytes(32).toString('base64url');
    parsed.config.directDownloadOrigin = normalizeDirectDownloadAddress(parsed.config.directDownloadOrigin);
    parsed.config.directDownloadsEnabled = parsed.config.directDownloadsEnabled === true
      && Boolean(parsed.config.directDownloadOrigin);
    return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  const generatedPassword = process.env.DROP_ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');
  const nextDb = {
    version: 1,
    createdAt: new Date().toISOString(),
    config: {
      adminPassword: await hashPassword(generatedPassword),
      sessionSecret: crypto.randomBytes(32).toString('base64url'),
      directDownloadsEnabled: false,
      directDownloadOrigin: ''
    },
    files: {},
    shares: {},
    sessions: {},
    stats: {
      totalUploads: 0,
      totalBytesUploaded: 0
    }
  };

  if (!process.env.DROP_ADMIN_PASSWORD) {
    await fsp.writeFile(
      PASSWORD_FILE,
      `${generatedPassword}\n`,
      { mode: 0o600 }
    );
  }

  await atomicWriteJson(DB_FILE, nextDb);
  return nextDb;
}

// Saves are coalesced: everyone who asks while a write is running shares the next
// one. A failed write only fails its own callers and never blocks later saves.
function saveDb() {
  clearTimeout(lazySaveTimer);
  lazySaveTimer = null;
  if (!queuedSave) {
    const previous = activeSave || Promise.resolve();
    queuedSave = previous.catch(() => {}).then(() => {
      activeSave = queuedSave;
      queuedSave = null;
      return atomicWriteJson(DB_FILE, db);
    });
  }
  return queuedSave;
}

// For counters and session renewals that must not delay the response.
function saveDbSoon() {
  lazySaveTimer ||= setTimeout(() => saveDb().catch(console.error), 1500);
}

async function atomicWriteJson(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
  try {
    const handle = await fsp.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, file);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function handle(req, res) {
  const requestUrl = safeUrl(req);
  if (!requestUrl) {
    return sendJson(res, 400, { error: 'bad_url' });
  }

  const pathname = requestUrl.pathname;
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  const corsApplied = applyCors(req, res);

  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    if (!corsApplied) {
      return sendJson(res, 403, { error: 'cors_origin_denied' });
    }
    return sendNoContent(res, 204);
  }

  if (!isRead && !corsApplied && isForeignRequest(req)) {
    return sendJson(res, 403, { error: 'cross_site_request' });
  }

  if (isRead && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'jaffdrop' });
  }

  if (isRead && pathname === '/api/config') {
    return sendJson(res, 200, {
      uploadBaseUrl: UPLOAD_BASE_URL,
      uploadOrigins: UPLOAD_ORIGINS,
      directDownloadOrigin: activeDirectDownloadOrigin(),
      uploadParallel: UPLOAD_PARALLEL,
      publicMaxFileBytes: PUBLIC_MAX_FILE_BYTES,
      publicTtlSeconds: PUBLIC_FILE_TTL_MS / 1000
    });
  }

  if (isRead && pathname === '/') {
    return redirect(res, '/upload');
  }

  if (isRead && pathname === '/upload') {
    return servePublicFile(req, res, 'public-upload.html');
  }

  if (isRead && pathname === '/login') {
    return servePublicFile(req, res, 'login.html');
  }

  if (isRead && pathname === '/admin') {
    return servePublicFile(req, res, isAdmin(req) ? 'admin.html' : 'login.html');
  }

  const asset = isRead && /^\/assets\/(?:([0-9a-f]{12})\/)?(.+)$/.exec(pathname);
  if (asset) {
    return servePublicFile(req, res, asset[2], asset[1]);
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    return login(req, res);
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    return logout(req, res);
  }

  if (pathname === '/api/session' && isRead) {
    const admin = isAdmin(req);
    return sendJson(res, admin ? 200 : 401, admin ? { ok: true, stats: await statsView() } : { error: 'unauthorized' });
  }

  if (pathname.startsWith('/api/public/')) {
    return handlePublicApi(req, res, requestUrl);
  }

  if (pathname.startsWith('/api/')) {
    if (!isAdmin(req)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    return handleAdminApi(req, res, requestUrl);
  }

  if (pathname.startsWith('/s/')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return handleShareRoute(req, res, requestUrl);
  }

  if (pathname.startsWith('/d/')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return handleDirectDownload(req, res, requestUrl);
  }

  return sendJson(res, 404, { error: 'not_found' });
}

// Browsers label every request with its origin relation. Requests triggered by
// other sites or sibling subdomains must not act with the visitor's cookies.
function isForeignRequest(req) {
  const site = req.headers['sec-fetch-site'];
  return site === 'cross-site' || site === 'same-site';
}

async function handlePublicApi(req, res, requestUrl) {
  const parts = splitPath(requestUrl.pathname);
  if (parts[2] === 'uploads') {
    return handleUploadsApi(req, res, requestUrl, ['api', ...parts.slice(2)], { publicUpload: true });
  }
  if (parts[2] === 'files' && parts.length === 3 && req.method === 'POST') {
    return uploadFile(req, res, requestUrl, { publicUpload: true });
  }
  if (parts[2] === 'files' && parts.length === 4 && req.method === 'DELETE') {
    const file = lookup(db.files, parts[3]);
    const token = String(req.headers['x-delete-token'] || '');
    if (!file || file.source !== 'public' || !safeEqual(token, publicDeleteToken(file))) {
      return sendJson(res, 404, { error: 'file_not_found' });
    }
    await deleteFile(file);
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { error: 'not_found' });
}

// Lets the uploader remove their own file without an account.
function publicDeleteToken(file) {
  return crypto.createHmac('sha256', db.config.sessionSecret).update(`delete:${file.id}`).digest('base64url');
}

async function login(req, res) {
  const body = await readJson(req);
  if (!isUsablePassword(body?.password)) {
    return sendJson(res, 400, { error: 'password_required' });
  }

  const bucket = `login|${clientKey(req)}`;
  const retryAfter = takeAttempt(bucket, LOGIN_ATTEMPTS, ATTEMPT_WINDOW_MS);
  if (retryAfter) {
    return sendRateLimited(res, retryAfter);
  }
  if (!await verifyPassword(body.password, db.config.adminPassword)) {
    return sendJson(res, 401, { error: 'invalid_login' });
  }

  rateBuckets.delete(bucket);
  await startSession(req, res);
  return sendJson(res, 200, { ok: true, stats: await statsView() });
}

async function startSession(req, res) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.sessions[sessionKey(token)] = Date.now() + SESSION_TTL_MS;
  await saveDb();
  setCookie(res, 'drop_session', token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_MS / 1000,
    secure: isSecureRequest(req)
  });
}

// Only the hash is stored, so a leaked db.json does not contain usable sessions.
function sessionKey(token) {
  return crypto.createHash('sha256').update(token).digest('base64url');
}

async function changeAdminPassword(req, res) {
  const body = await readJson(req);
  if (!isUsablePassword(body?.currentPassword) || !isUsablePassword(body?.newPassword)) {
    return sendJson(res, 400, { error: 'password_required' });
  }
  if (body.newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return sendJson(res, 400, { error: 'password_too_short', minLength: MIN_ADMIN_PASSWORD_LENGTH });
  }
  const bucket = `login|${clientKey(req)}`;
  const retryAfter = takeAttempt(bucket, LOGIN_ATTEMPTS, ATTEMPT_WINDOW_MS);
  if (retryAfter) {
    return sendRateLimited(res, retryAfter);
  }
  if (!await verifyPassword(body.currentPassword, db.config.adminPassword)) {
    return sendJson(res, 403, { error: 'invalid_password' });
  }
  rateBuckets.delete(bucket);
  db.config.adminPassword = await hashPassword(body.newPassword);
  db.sessions = {};
  await startSession(req, res);
  // The generated first-run password no longer applies.
  await fsp.rm(PASSWORD_FILE, { force: true }).catch(() => {});
  return sendJson(res, 200, { ok: true });
}

async function logout(req, res) {
  const cookie = parseCookies(req).drop_session;
  if (cookie) {
    delete db.sessions[sessionKey(cookie)];
    await saveDb();
  }
  clearCookie(res, 'drop_session', '/');
  return sendJson(res, 200, { ok: true });
}

async function handleAdminApi(req, res, requestUrl) {
  const parts = splitPath(requestUrl.pathname);

  if (parts.length === 1 && parts[0] === 'api') {
    return sendJson(res, 404, { error: 'not_found' });
  }

  if (parts[1] === 'stats' && req.method === 'GET') {
    return sendJson(res, 200, await statsView());
  }

  if (parts[1] === 'settings' && req.method === 'GET') {
    return sendJson(res, 200, downloadSettingsView());
  }

  if (parts[1] === 'settings' && req.method === 'PATCH') {
    const body = await readJson(req);
    if (!body || typeof body.directDownloadsEnabled !== 'boolean') {
      return sendJson(res, 400, { error: 'direct_download_setting_required' });
    }
    const origin = normalizeDirectDownloadAddress(body.directDownloadAddress);
    if (body.directDownloadsEnabled && !origin) {
      return sendJson(res, 400, { error: 'direct_download_address_required' });
    }
    db.config.directDownloadsEnabled = body.directDownloadsEnabled;
    db.config.directDownloadOrigin = origin;
    await saveDb();
    return sendJson(res, 200, downloadSettingsView());
  }

  if (parts[1] === 'password' && req.method === 'POST') {
    return changeAdminPassword(req, res);
  }

  if (parts[1] === 'files') {
    return handleFilesApi(req, res, requestUrl, parts);
  }

  if (parts[1] === 'uploads') {
    return handleUploadsApi(req, res, requestUrl, parts, { publicUpload: false });
  }

  if (parts[1] === 'shares' && parts[2] && req.method === 'DELETE') {
    const token = parts[2];
    if (!lookup(db.shares, token)) {
      return sendJson(res, 404, { error: 'share_not_found' });
    }
    delete db.shares[token];
    await saveDb();
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'not_found' });
}

async function handleUploadsApi(req, res, requestUrl, parts, options = {}) {
  if (parts.length === 2 && req.method === 'POST') {
    return initChunkedUpload(req, res, options);
  }

  const uploadId = parts[2];
  if (!isSafeUploadId(uploadId)) {
    return sendJson(res, 404, { error: 'upload_not_found' });
  }

  if (parts[3] === 'complete' && req.method === 'POST') {
    return completeChunkedUpload(req, res, uploadId, options);
  }

  const session = uploadSessions.get(uploadId);
  if (!session || !canAccessUpload(session.manifest, options)) {
    return sendJson(res, 404, { error: 'upload_not_found' });
  }

  if (parts.length === 3 && req.method === 'GET') {
    return sendJson(res, 200, uploadView(session));
  }

  if (parts.length === 3 && req.method === 'DELETE') {
    if (session.finalizing) {
      return sendJson(res, 409, { error: 'upload_finalizing' });
    }
    await deleteUploadSession(uploadId, session.manifest);
    return sendJson(res, 200, { ok: true });
  }

  if (parts[3] === 'chunks' && /^\d{1,8}$/.test(parts[4] || '') && req.method === 'POST') {
    return uploadChunk(req, res, session, Number(parts[4]));
  }

  return sendJson(res, 404, { error: 'not_found' });
}

async function initChunkedUpload(req, res, options = {}) {
  const body = await readJson(req);
  const name = cleanDisplayName(body?.name);
  const size = Number(body?.size);
  const chunkSize = Number(body?.chunkSize);
  const mime = typeof body?.mime === 'string' ? body.mime.slice(0, 200) : '';

  if (!name) {
    return sendJson(res, 400, { error: 'name_required' });
  }
  if (!Number.isSafeInteger(size) || size < 0) {
    return sendJson(res, 400, { error: 'bad_size' });
  }
  const totalChunks = size === 0 ? 1 : Math.ceil(size / chunkSize);
  if (
    !Number.isSafeInteger(chunkSize)
    || chunkSize < 1
    || chunkSize > MAX_CHUNK_BYTES
    || totalChunks > MAX_TOTAL_CHUNKS
  ) {
    return sendJson(res, 400, { error: 'bad_chunk_size', maxChunkBytes: MAX_CHUNK_BYTES, maxChunks: MAX_TOTAL_CHUNKS });
  }

  const client = clientKey(req);
  if (options.publicUpload) {
    const open = Array.from(uploadSessions.values()).filter((session) => session.client === client).length;
    if (open >= MAX_OPEN_UPLOADS_PER_CLIENT) {
      return sendJson(res, 429, { error: 'too_many_open_uploads' });
    }
  }
  const shareOptions = options.publicUpload ? await parsePublicShareOptions(body?.share) : null;
  const denied = await checkCapacity(size, options);
  if (denied) {
    return sendJson(res, denied.status, denied.body);
  }

  const uploadId = crypto.randomUUID();
  const storageId = crypto.randomUUID();
  const now = new Date().toISOString();
  const manifest = {
    uploadId,
    storageId,
    storedRel: `${storageId.slice(0, 2)}/${storageId}`,
    name,
    size,
    mime: inferMime(name, mime),
    chunkSize,
    totalChunks,
    publicUpload: Boolean(options.publicUpload),
    share: shareOptions,
    expiresAt: shareOptions?.expiresAt || null,
    createdAt: now,
    updatedAt: now
  };
  const session = createUploadSession(manifest, [], client);
  uploadSessions.set(uploadId, session);
  try {
    await fsp.mkdir(chunksPath(uploadId), { recursive: true });
    await fsp.mkdir(path.dirname(uploadAssemblyPath(manifest)), { recursive: true });
    await fsp.writeFile(uploadAssemblyPath(manifest), '');
    await atomicWriteJson(manifestPath(uploadId), manifest);
  } catch (error) {
    await deleteUploadSession(uploadId, manifest).catch(() => {});
    throw error;
  }
  return sendJson(res, 201, uploadView(session));
}

// What the uploader may choose on the public page. The file never outlives the public TTL.
async function parsePublicShareOptions(value) {
  const input = value && typeof value === 'object' ? value : {};
  const ttl = Number(input.expiresInSeconds) * 1000;
  const lifetime = Number.isFinite(ttl) && ttl >= 1000 * 60 ? Math.min(ttl, PUBLIC_FILE_TTL_MS) : PUBLIC_FILE_TTL_MS;
  return {
    expiresAt: new Date(Date.now() + lifetime).toISOString(),
    maxDownloads: parseMaxDownloads(input.maxDownloads),
    password: isUsablePassword(input.password) ? await hashPassword(input.password) : null
  };
}

async function checkCapacity(size, options = {}) {
  const free = await freeStorageBytes();
  if (options.publicUpload && PUBLIC_MAX_FILE_BYTES && size > PUBLIC_MAX_FILE_BYTES) {
    return { status: 413, body: { error: 'file_too_large', maxBytes: PUBLIC_MAX_FILE_BYTES } };
  }
  let pending = singleUploadBytes;
  let pendingPublic = singleUploadBytes;
  for (const { manifest, received } of uploadSessions.values()) {
    pending += Math.max(0, manifest.size - received.size * manifest.chunkSize);
    if (manifest.publicUpload) pendingPublic += manifest.size;
  }
  if (options.publicUpload && PUBLIC_QUOTA_BYTES) {
    const stored = Object.values(db.files)
      .reduce((sum, file) => sum + (file.source === 'public' ? file.size : 0), 0);
    if (stored + pendingPublic + size > PUBLIC_QUOTA_BYTES) {
      return { status: 507, body: { error: 'public_quota_reached' } };
    }
  }
  if (free !== null && size + pending > free - MIN_FREE_BYTES) {
    return { status: 507, body: { error: 'insufficient_storage' } };
  }
  return null;
}

function createUploadSession(manifest, received, client = '') {
  return {
    manifest,
    client,
    received: new Set(received),
    writing: new Map(),
    hash: crypto.createHash('sha256'),
    hashedChunks: 0,
    hashing: null,
    finalizing: null,
    file: null
  };
}

// Open uploads survive a restart: the manifest and one marker per finished chunk are on disk.
async function restoreUploadSessions() {
  for (const entry of await fsp.readdir(UPLOAD_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeUploadId(entry.name)) {
      continue;
    }
    const manifest = await readUploadManifest(entry.name);
    if (!manifest?.storedRel || !Number.isSafeInteger(manifest.totalChunks)) {
      continue;
    }
    const markers = await fsp.readdir(chunksPath(entry.name)).catch(() => []);
    const received = markers
      .filter((name) => /^\d{8}\.part$/.test(name))
      .map((name) => Number.parseInt(name, 10))
      .filter((index) => index < manifest.totalChunks);
    uploadSessions.set(entry.name, createUploadSession(manifest, received));
  }
}

async function uploadChunk(req, res, session, index) {
  const { manifest } = session;
  if (index >= manifest.totalChunks) {
    return sendJson(res, 400, { error: 'bad_chunk_index' });
  }
  const expected = expectedChunkSize(manifest, index);
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength !== expected) {
    return sendJson(res, 400, { error: 'bad_chunk_size', expected });
  }

  // A retry replaces an earlier attempt whose connection may still be hanging.
  for (let previous = session.writing.get(index); previous; previous = session.writing.get(index)) {
    previous.controller.abort();
    await previous.done;
  }
  const view = { ok: true, uploadId: manifest.uploadId, index, bytes: expected };
  if (session.received.has(index)) {
    // The chunk is stored already and only the response got lost.
    await drainBody(req);
    return sendJson(res, 200, view);
  }
  if (uploadSessions.get(manifest.uploadId) !== session) {
    return sendJson(res, 404, { error: 'upload_not_found' });
  }

  const controller = new AbortController();
  let settle;
  const done = new Promise((resolve) => {
    settle = resolve;
  });
  session.writing.set(index, { controller, done });
  try {
    const bytes = await receiveBody(req, uploadAssemblyPath(manifest), {
      flags: 'r+',
      start: index * manifest.chunkSize,
      // Never write past this chunk, its neighbour may be finished already.
      limit: expected,
      signal: controller.signal
    });
    if (bytes !== expected) {
      return sendJson(res, 400, { error: 'bad_chunk_size', expected, received: bytes });
    }
    await fsp.writeFile(chunkPath(manifest.uploadId, index), '');
    session.received.add(index);
  } finally {
    session.writing.delete(index);
    settle();
  }

  advanceHash(session).catch(console.error);
  return sendJson(res, 200, view);
}

function drainBody(req) {
  return new Promise((resolve, reject) => {
    req.on('end', resolve);
    req.on('close', resolve);
    req.on('error', reject);
    req.resume();
  });
}

async function receiveBody(req, target, { flags, start = 0, limit = Infinity, hash = null, signal }) {
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) {
        callback(httpError(413, 'chunk_too_large'));
        return;
      }
      hash?.update(chunk);
      callback(null, chunk);
    }
  });
  await pipeline(
    req,
    meter,
    fs.createWriteStream(target, { flags, start, highWaterMark: STREAM_HIGH_WATER_MARK }),
    { signal }
  );
  return bytes;
}

// SHA-256 needs the bytes in order, chunks arrive in any order. Hashing follows
// the finished front of the file while the upload runs, so that completing even
// a huge file does not have to read it all again.
function advanceHash(session) {
  session.hashing ||= hashReadyChunks(session).finally(() => {
    session.hashing = null;
  });
  return session.hashing;
}

async function hashReadyChunks(session) {
  const { manifest } = session;
  if (!session.received.has(session.hashedChunks)) {
    return;
  }
  const handle = await fsp.open(uploadAssemblyPath(manifest), 'r');
  try {
    const buffer = Buffer.allocUnsafe(STREAM_HIGH_WATER_MARK);
    while (session.received.has(session.hashedChunks)) {
      let position = session.hashedChunks * manifest.chunkSize;
      const end = position + expectedChunkSize(manifest, session.hashedChunks);
      while (position < end) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
        if (bytesRead === 0) {
          throw new Error('assembly_truncated');
        }
        session.hash.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
      session.hashedChunks += 1;
    }
  } catch (error) {
    session.hash = crypto.createHash('sha256');
    session.hashedChunks = 0;
    throw error;
  } finally {
    await handle.close();
  }
}

async function completeChunkedUpload(req, res, uploadId, options = {}) {
  // Asking again after a lost response returns the same result.
  const completed = completedUploads.get(uploadId);
  if (completed && canAccessUpload(completed, options)) {
    return sendJson(res, 201, completed.result);
  }
  const session = uploadSessions.get(uploadId);
  if (!session || !canAccessUpload(session.manifest, options)) {
    return sendJson(res, 404, { error: 'upload_not_found' });
  }
  const { manifest } = session;
  if (session.received.size !== manifest.totalChunks) {
    return sendJson(res, 409, {
      error: 'chunks_missing',
      received: Array.from(session.received),
      totalChunks: manifest.totalChunks
    });
  }

  if (!session.finalizing) {
    session.finalizing = finalizeUpload(session);
    session.finalizing.catch(() => {
      session.finalizing = null;
    });
  }
  // Cloudflare drops requests after 100 seconds, so hand slow cases back to the client.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, FINALIZE_WAIT_MS, null);
  });
  const result = await Promise.race([session.finalizing, timeout]);
  clearTimeout(timer);
  if (!result) {
    return sendJson(res, 202, { finalizing: true });
  }
  return sendJson(res, 201, result);
}

async function finalizeUpload(session) {
  const { manifest } = session;
  if (!session.file) {
    while (session.hashedChunks < manifest.totalChunks) {
      await advanceHash(session);
    }
    const sourcePath = uploadAssemblyPath(manifest);
    const stat = await fsp.stat(sourcePath);
    if (stat.size !== manifest.size) {
      throw httpError(400, 'bad_upload_size');
    }
    await fsp.rename(sourcePath, path.join(FILE_DIR, manifest.storedRel));
    session.file = createFileRecord({
      id: manifest.storageId,
      name: manifest.name,
      storedRel: manifest.storedRel,
      size: manifest.size,
      mime: manifest.mime,
      sha256: session.hash.digest('hex'),
      publicUpload: manifest.publicUpload,
      expiresAt: manifest.expiresAt
    });
  }
  const result = await registerFile(session.file, manifest.share);
  rememberCompleted(manifest.uploadId, manifest.publicUpload, result);
  await deleteUploadSession(manifest.uploadId, manifest);
  return result;
}

function createFileRecord({ id, name, storedRel, size, mime, sha256, publicUpload, expiresAt }) {
  const now = new Date().toISOString();
  return {
    id,
    name,
    storedRel,
    size,
    mime,
    sha256,
    source: publicUpload ? 'public' : 'admin',
    expiresAt: expiresAt || null,
    createdAt: now,
    updatedAt: now,
    downloads: 0
  };
}

async function registerFile(file, shareOptions = null) {
  db.files[file.id] = file;
  db.stats.totalUploads = (db.stats.totalUploads || 0) + 1;
  db.stats.totalBytesUploaded = (db.stats.totalBytesUploaded || 0) + file.size;
  const share = file.source === 'public'
    ? addShare(file, shareOptions || { expiresAt: file.expiresAt })
    : null;
  try {
    await saveDb();
  } catch (error) {
    delete db.files[file.id];
    if (share) delete db.shares[share.token];
    db.stats.totalUploads -= 1;
    db.stats.totalBytesUploaded -= file.size;
    throw error;
  }
  scheduleFileExpiry(file);
  if (!share) {
    return fileView(file);
  }
  return {
    file: fileView(file),
    share: shareView(share),
    shareUrl: `/s/${encodeURIComponent(share.token)}`,
    directUrl: directDownloadUrl(share),
    expiresAt: file.expiresAt,
    deleteToken: publicDeleteToken(file)
  };
}

function rememberCompleted(uploadId, publicUpload, result) {
  completedUploads.set(uploadId, {
    publicUpload,
    result,
    expiresAt: Date.now() + COMPLETED_UPLOAD_TTL_MS
  });
}

function uploadPath(uploadId) {
  return path.join(UPLOAD_DIR, uploadId);
}

function chunksPath(uploadId) {
  return path.join(uploadPath(uploadId), 'chunks');
}

function manifestPath(uploadId) {
  return path.join(uploadPath(uploadId), 'manifest.json');
}

function chunkPath(uploadId, index) {
  return path.join(chunksPath(uploadId), `${String(index).padStart(8, '0')}.part`);
}

async function readUploadManifest(uploadId) {
  try {
    return JSON.parse(await fsp.readFile(manifestPath(uploadId), 'utf8'));
  } catch {
    return null;
  }
}

function expectedChunkSize(manifest, index) {
  if (manifest.size === 0) {
    return 0;
  }
  if (index === manifest.totalChunks - 1) {
    return manifest.size - (manifest.chunkSize * index);
  }
  return manifest.chunkSize;
}

function uploadView({ manifest, received }) {
  return {
    uploadId: manifest.uploadId,
    name: manifest.name,
    size: manifest.size,
    mime: manifest.mime,
    chunkSize: manifest.chunkSize,
    totalChunks: manifest.totalChunks,
    received: Array.from(received),
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt
  };
}

function isConnectionAbort(error) {
  return error?.code === 'ECONNRESET'
    || error?.code === 'EPIPE'
    || error?.code === 'ABORT_ERR'
    || error?.code === 'ERR_STREAM_PREMATURE_CLOSE'
    || error?.name === 'AbortError'
    || error?.message === 'aborted';
}

function isSafeUploadId(uploadId) {
  return typeof uploadId === 'string' && /^[0-9a-f-]{36}$/i.test(uploadId);
}

function canAccessUpload(manifest, options = {}) {
  return Boolean(manifest.publicUpload) === Boolean(options.publicUpload);
}

async function handleFilesApi(req, res, requestUrl, parts) {
  if (parts.length === 2 && req.method === 'GET') {
    const sharesByFile = new Map();
    for (const share of Object.values(db.shares)) {
      sharesByFile.set(share.fileId, [...(sharesByFile.get(share.fileId) || []), share]);
    }
    return sendJson(res, 200, {
      stats: await statsView(),
      files: Object.values(db.files)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((file) => fileView(file, sharesByFile.get(file.id) || []))
    });
  }

  if (parts.length === 2 && (req.method === 'PUT' || req.method === 'POST')) {
    return uploadFile(req, res, requestUrl);
  }

  const file = lookup(db.files, parts[2]);
  if (!file) {
    return sendJson(res, 404, { error: 'file_not_found' });
  }

  if (parts.length === 3 && req.method === 'PATCH') {
    const body = await readJson(req);
    const nextName = cleanDisplayName(body?.name);
    if (!nextName) {
      return sendJson(res, 400, { error: 'name_required' });
    }
    file.name = nextName;
    file.mime = inferMime(nextName, file.mime);
    file.updatedAt = new Date().toISOString();
    await saveDb();
    return sendJson(res, 200, fileView(file));
  }

  if (parts.length === 3 && req.method === 'DELETE') {
    await deleteFile(file);
    return sendJson(res, 200, { ok: true });
  }

  if (parts[3] === 'download' && (req.method === 'GET' || req.method === 'HEAD')) {
    return streamStoredFile(req, res, file, { download: true, cache: 'private, max-age=0' });
  }

  if (parts[3] === 'raw' && (req.method === 'GET' || req.method === 'HEAD')) {
    return streamStoredFile(req, res, file, { download: false, cache: 'private, max-age=0' });
  }

  if (parts[3] === 'shares' && req.method === 'GET') {
    return sendJson(res, 200, sharesForFile(file.id));
  }

  if (parts[3] === 'shares' && req.method === 'POST') {
    const body = await readJson(req) || {};
    if (body.password && !isUsablePassword(body.password)) {
      return sendJson(res, 400, { error: 'bad_password' });
    }
    const password = body.password ? await hashPassword(body.password) : null;
    const share = addShare(file, {
      expiresAt: parseExpiry(body),
      maxDownloads: parseMaxDownloads(body.maxDownloads),
      password,
      note: body.note
    });
    await saveDb();
    return sendJson(res, 201, shareView(share));
  }

  return sendJson(res, 404, { error: 'not_found' });
}

// Whole file in one request: saves the init and complete round trips for small files.
async function uploadFile(req, res, requestUrl, options = {}) {
  const publicUpload = Boolean(options.publicUpload);
  const name = cleanDisplayName(requestUrl.searchParams.get('name') || decodeHeader(req.headers['x-file-name']));
  if (!name) {
    return sendJson(res, 400, { error: 'name_required' });
  }
  const uploadId = isSafeUploadId(req.headers['x-upload-id']) ? req.headers['x-upload-id'] : null;
  const completed = uploadId && completedUploads.get(uploadId);
  if (completed && canAccessUpload(completed, options)) {
    await drainBody(req);
    return sendJson(res, 201, completed.result);
  }

  const limit = publicUpload ? MAX_CHUNK_BYTES : Infinity;
  const declared = Number(req.headers['content-length']);
  const expectedSize = Number.isFinite(declared) ? declared : (publicUpload ? limit : 0);
  if (expectedSize > limit) {
    return sendJson(res, 413, { error: 'chunk_too_large', maxChunkBytes: MAX_CHUNK_BYTES });
  }
  const shareOptions = publicUpload
    ? await parsePublicShareOptions(parseJson(decodeHeader(req.headers['x-share-options'])))
    : null;
  const denied = await checkCapacity(expectedSize, options);
  if (denied) {
    return sendJson(res, denied.status, denied.body);
  }

  const id = crypto.randomUUID();
  const storedRel = `${id.slice(0, 2)}/${id}`;
  const finalPath = path.join(FILE_DIR, storedRel);
  const tmpPath = `${finalPath}.uploading`;
  const hash = crypto.createHash('sha256');
  singleUploadBytes += expectedSize;
  try {
    await fsp.mkdir(path.dirname(finalPath), { recursive: true });
    const size = await receiveBody(req, tmpPath, { flags: 'wx', limit, hash });
    await fsp.rename(tmpPath, finalPath);
    const file = createFileRecord({
      id,
      name,
      storedRel,
      size,
      mime: inferMime(name, req.headers['content-type']),
      sha256: hash.digest('hex'),
      publicUpload,
      expiresAt: shareOptions?.expiresAt
    });
    const result = await registerFile(file, shareOptions);
    if (uploadId) {
      rememberCompleted(uploadId, publicUpload, result);
    }
    return sendJson(res, 201, result);
  } catch (error) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    if (!Object.hasOwn(db.files, id)) {
      await fsp.rm(finalPath, { force: true }).catch(() => {});
    }
    throw error;
  } finally {
    singleUploadBytes -= expectedSize;
  }
}

function decodeHeader(value) {
  if (typeof value !== 'string') {
    return '';
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function deleteFile(file) {
  const timer = fileExpiryTimers.get(file.id);
  if (timer) {
    clearTimeout(timer);
    fileExpiryTimers.delete(file.id);
  }
  delete db.files[file.id];
  for (const [token, share] of Object.entries(db.shares)) {
    if (share.fileId === file.id) {
      delete db.shares[token];
    }
  }
  await saveDb();
  await fsp.rm(storedPath(file), { force: true }).catch(() => {});
}

async function purgeExpiredFiles() {
  const expired = Object.values(db.files).filter((file) => isExpiredFile(file));
  for (const file of expired) {
    await deleteFile(file);
  }
}

function uploadAssemblyPath(manifest) {
  return manifest?.storedRel ? path.join(FILE_DIR, `${manifest.storedRel}.uploading`) : null;
}

async function deleteUploadSession(uploadId, manifest = null) {
  const session = uploadSessions.get(uploadId);
  uploadSessions.delete(uploadId);
  if (session) {
    for (const { controller, done } of session.writing.values()) {
      controller.abort();
      await done;
    }
    await session.hashing?.catch(() => {});
  }
  if (manifest?.storedRel) {
    await fsp.rm(uploadAssemblyPath(manifest), { force: true }).catch(() => {});
  }
  await fsp.rm(uploadPath(uploadId), { recursive: true, force: true });
}

async function purgeExpiredUploads() {
  const now = Date.now();
  for (const entry of await fsp.readdir(UPLOAD_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeUploadId(entry.name) || uploadSessions.get(entry.name)?.finalizing) {
      continue;
    }
    const manifest = await readUploadManifest(entry.name);
    const lastActivity = await uploadSessionLastActivity(entry.name, manifest);
    if (now - lastActivity > UPLOAD_SESSION_TTL_MS) {
      await deleteUploadSession(entry.name, manifest);
    }
  }

  // Leftovers of uploads that were cut off by a crash.
  const open = new Set(Array.from(uploadSessions.values(), ({ manifest }) => uploadAssemblyPath(manifest)));
  for (const folder of await fsp.readdir(FILE_DIR, { withFileTypes: true })) {
    if (!folder.isDirectory()) {
      continue;
    }
    for (const name of await fsp.readdir(path.join(FILE_DIR, folder.name))) {
      const candidate = path.join(FILE_DIR, folder.name, name);
      if (name.endsWith('.uploading') && !open.has(candidate) && now - await latestMtime(candidate) > UPLOAD_SESSION_TTL_MS) {
        await fsp.rm(candidate, { force: true }).catch(() => {});
      }
    }
  }
}

async function uploadSessionLastActivity(uploadId, manifest) {
  let lastActivity = Date.parse(manifest?.updatedAt || manifest?.createdAt || '') || 0;
  const uploadDir = uploadPath(uploadId);
  const assemblyPath = uploadAssemblyPath(manifest);
  const pending = [latestMtime(uploadDir)];
  if (assemblyPath) {
    pending.push(latestMtime(assemblyPath));
  }
  for (const value of await Promise.all(pending)) {
    lastActivity = Math.max(lastActivity, value);
  }
  return lastActivity || Date.now();
}

async function latestMtime(targetPath) {
  try {
    const stat = await fsp.stat(targetPath);
    let latest = stat.mtimeMs;
    if (!stat.isDirectory()) {
      return latest;
    }
    const entries = await fsp.readdir(targetPath, { withFileTypes: true });
    for (const entry of entries) {
      latest = Math.max(latest, await latestMtime(path.join(targetPath, entry.name)));
    }
    return latest;
  } catch {
    return 0;
  }
}

function isExpiredFile(file) {
  return Boolean(file?.expiresAt) && new Date(file.expiresAt).getTime() <= Date.now();
}

function scheduleFileExpiryTimers() {
  for (const file of Object.values(db.files)) {
    scheduleFileExpiry(file);
  }
}

function scheduleFileExpiry(file) {
  if (!file?.id || !file.expiresAt) {
    return;
  }
  clearTimeout(fileExpiryTimers.get(file.id));
  const delay = new Date(file.expiresAt).getTime() - Date.now();
  if (delay <= 0) {
    deleteFile(file).catch(console.error);
    return;
  }
  // setTimeout overflows after 24.8 days; the periodic purge covers anything later.
  const timer = setTimeout(() => {
    const current = db.files[file.id];
    if (current && isExpiredFile(current)) {
      deleteFile(current).catch(console.error);
    }
  }, Math.min(delay, 2 ** 31 - 1));
  timer.unref();
  fileExpiryTimers.set(file.id, timer);
}

function addShare(file, { expiresAt = null, maxDownloads = null, password = null, note = '' }) {
  const share = {
    token: generateShareToken(),
    fileId: file.id,
    createdAt: new Date().toISOString(),
    expiresAt,
    maxDownloads,
    downloadCount: 0,
    password,
    note: typeof note === 'string' ? note.slice(0, 200) : ''
  };
  db.shares[share.token] = share;
  return share;
}

async function handleShareRoute(req, res, requestUrl) {
  const parts = splitPath(requestUrl.pathname);
  const token = parts[1];
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  if (!token) {
    return sendJson(res, 404, { error: 'not_found' });
  }

  if (parts.length === 2 && isRead) {
    return servePublicFile(req, res, 'share.html');
  }

  if (parts[2] === 'info' && isRead) {
    const validation = validateShare(req, token);
    if (!validation.ok) {
      return sendShareError(res, validation);
    }
    const { share, file } = validation;
    return sendJson(res, 200, publicShareView(req, share, file));
  }

  if (parts[2] === 'auth' && req.method === 'POST') {
    const validation = validateShare(req, token);
    if (!validation.ok) {
      return sendShareError(res, validation);
    }
    const { share } = validation;
    if (!share.password) {
      return sendJson(res, 200, { ok: true });
    }
    const body = await readJson(req);
    const bucket = `share|${token}|${clientKey(req)}`;
    const retryAfter = takeAttempt(bucket, SHARE_PASSWORD_ATTEMPTS, ATTEMPT_WINDOW_MS);
    if (retryAfter) {
      return sendRateLimited(res, retryAfter);
    }
    if (!await verifyPassword(body?.password, share.password)) {
      return sendJson(res, 401, { error: 'invalid_password' });
    }
    rateBuckets.delete(bucket);
    setShareCookie(req, res, share);
    return sendJson(res, 200, { ok: true });
  }

  if (parts[2] === 'raw' && isRead) {
    const validation = validateShare(req, token, { requirePassword: true });
    if (!validation.ok) {
      return sendShareError(res, validation);
    }
    if (validation.share.maxDownloads) {
      // The preview delivers the whole file, which would bypass the download limit.
      return sendJson(res, 403, { error: 'preview_disabled' });
    }
    return streamStoredFile(req, res, validation.file, { download: false, cache: 'private, max-age=300' });
  }

  if (parts[2] === 'download' && isRead) {
    return streamShareDownload(req, res, token);
  }

  return sendJson(res, 404, { error: 'not_found' });
}

function sendShareError(res, validation) {
  if (validation.retryAfter) {
    return sendRateLimited(res, validation.retryAfter);
  }
  return sendJson(res, validation.status, { error: validation.error });
}

async function handleDirectDownload(req, res, requestUrl) {
  const token = splitPath(requestUrl.pathname)[1];
  if (!token || (req.method !== 'GET' && req.method !== 'HEAD')) {
    return sendJson(res, 404, { error: 'not_found' });
  }
  return streamShareDownload(req, res, token, requestUrl.searchParams.get('access') || '');
}

async function streamShareDownload(req, res, token, directAccess = '') {
  // Browsers and download managers fetch one file in several range requests.
  // Only the first one counts, the rest of the same visitor continues it.
  const grantKey = `${token}|${clientKey(req)}`;
  const continuing = isPartialContinuation(req) && (downloadGrants.get(grantKey) || 0) > Date.now();
  const validation = validateShare(req, token, { requirePassword: true, directAccess, continuing });
  if (!validation.ok) {
    if (req.method === 'GET' && !req.headers.range && String(req.headers.accept || '').includes('text/html')) {
      // People get the share page with the password form or a readable message.
      return redirect(res, `${PUBLIC_ORIGIN}/s/${encodeURIComponent(token)}`);
    }
    return sendShareError(res, validation);
  }
  return streamStoredFile(req, res, validation.file, {
    download: true,
    cache: 'private, max-age=300',
    onStart: async () => {
      if (req.method !== 'GET') {
        return;
      }
      downloadGrants.set(grantKey, Date.now() + DOWNLOAD_GRANT_TTL_MS);
      if (continuing) {
        return;
      }
      validation.share.downloadCount += 1;
      validation.file.downloads += 1;
      if (validation.share.maxDownloads) {
        await saveDb();
      } else {
        saveDbSoon();
      }
    }
  });
}

function isPartialContinuation(req) {
  const match = /^bytes=(\d*)-/.exec(req.headers.range || '');
  return Boolean(match) && Number(match[1] || 1) > 0;
}

function validateShare(req, token, { requirePassword = false, directAccess = '', continuing = false } = {}) {
  const missBucket = `share-miss|${clientKey(req)}`;
  const misses = rateBuckets.get(missBucket);
  if (misses && misses.count >= SHARE_MISS_LIMIT && misses.resetAt > Date.now()) {
    return { ok: false, retryAfter: Math.ceil((misses.resetAt - Date.now()) / 1000) };
  }
  const share = lookup(db.shares, token);
  if (!share) {
    takeAttempt(missBucket, SHARE_MISS_LIMIT, SHARE_MISS_WINDOW_MS);
    return { ok: false, status: 404, error: 'share_not_found' };
  }
  const file = lookup(db.files, share.fileId);
  if (!file) {
    return { ok: false, status: 404, error: 'file_not_found' };
  }
  if (isExpiredFile(file)) {
    return { ok: false, status: 410, error: 'share_expired' };
  }
  if (share.expiresAt && new Date(share.expiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 410, error: 'share_expired' };
  }
  if (!continuing && share.maxDownloads && share.downloadCount >= share.maxDownloads) {
    return { ok: false, status: 410, error: 'download_limit_reached' };
  }
  if (
    requirePassword
    && share.password
    && !hasShareCookie(req, share)
    && !hasDirectAccess(share, directAccess, continuing)
  ) {
    return { ok: false, status: 401, error: 'password_required' };
  }
  return { ok: true, share, file };
}

async function streamStoredFile(req, res, file, options) {
  const absolutePath = storedPath(file);
  let stat;
  try {
    stat = await fsp.stat(absolutePath);
  } catch {
    return sendJson(res, 404, { error: 'file_missing' });
  }

  const total = stat.size;
  const { type, csp, attachment } = options.download
    ? { type: inferMime(file.name, file.mime), attachment: true }
    : inlinePresentation(file);
  const etag = `"${file.sha256 || file.id}-${total}"`;
  const lastModified = new Date(file.updatedAt || file.createdAt).toUTCString();
  const headers = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': options.cache,
    'Content-Disposition': contentDisposition(file.name, attachment),
    'Content-Type': type,
    'ETag': etag,
    'Last-Modified': lastModified
  };
  if (csp) {
    headers['Content-Security-Policy'] = csp;
  }

  if (!options.download && matchesEtag(req, etag)) {
    res.writeHead(304, headers);
    return res.end();
  }

  // Resume only when the client still holds the same version of the file.
  const ifRange = req.headers['if-range'];
  const range = !ifRange || ifRange === etag || ifRange === lastModified
    ? parseRange(req.headers.range, total)
    : null;
  if (range?.invalid) {
    res.writeHead(416, {
      'Content-Range': `bytes */${total}`,
      'Accept-Ranges': 'bytes'
    });
    return res.end();
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : Math.max(total - 1, 0);
  headers['Content-Length'] = String(total === 0 ? 0 : end - start + 1);
  if (range) {
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  }

  await options.onStart?.();
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD' || total === 0) {
    return res.end();
  }

  // pipeline() also closes the file when the visitor cancels the download.
  await pipeline(
    fs.createReadStream(absolutePath, { start, end, highWaterMark: STREAM_HIGH_WATER_MARK }),
    res
  );
}

// Uploaded content must never run as a page on this origin, otherwise a stranger's
// HTML or SVG file could act with the admin's session.
function inlinePresentation(file) {
  const mime = inferMime(file.name, file.mime);
  if (mime === 'application/pdf') {
    // Chrome refuses to show PDFs inside a sandbox, and its viewer is isolated anyway.
    return { type: mime, csp: "frame-ancestors 'self'" };
  }
  if (/^(image|video|audio)\//.test(mime) && previewType(file) !== 'code') {
    return { type: mime, csp: RAW_CSP };
  }
  if (previewType(file)) {
    return { type: 'text/plain; charset=utf-8', csp: RAW_CSP };
  }
  return { type: 'application/octet-stream', csp: RAW_CSP, attachment: true };
}

function parseRange(header, total) {
  // Unknown units and multipart ranges may be ignored, the client then gets the whole file.
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match || total === 0 || (match[1] === '' && match[2] === '')) {
    return null;
  }

  let start;
  let end;
  if (match[1] === '') {
    const suffixLength = Number.parseInt(match[2], 10);
    if (suffixLength <= 0) {
      return { invalid: true };
    }
    start = Math.max(total - suffixLength, 0);
    end = total - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] === '' ? total - 1 : Number.parseInt(match[2], 10);
  }

  if (start > end || start >= total) {
    return { invalid: true };
  }
  return {
    start,
    end: Math.min(end, total - 1)
  };
}

async function servePublicFile(req, res, relativePath, version = '') {
  const safeRelative = relativePath.replace(/^\/+/, '');
  const absolutePath = path.resolve(PUBLIC_DIR, safeRelative);
  if (!absolutePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }

  let stat;
  try {
    stat = await fsp.stat(absolutePath);
  } catch {
    return sendJson(res, 404, { error: 'not_found' });
  }

  if (!stat.isFile()) {
    return sendJson(res, 404, { error: 'not_found' });
  }

  const extension = path.extname(absolutePath).toLowerCase();
  if (extension === '.html') {
    const page = (await fsp.readFile(absolutePath, 'utf8')).replaceAll('"/assets/', `"/assets/${await assetVersion()}/`);
    res.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(page),
      'Content-Security-Policy': PAGE_CSP,
      'Content-Type': MIME_TYPES[extension]
    });
    return res.end(page);
  }

  const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  const headers = {
    // An outdated version gets the current file, which must not be kept under the old address.
    'Cache-Control': version && version === await assetVersion() ? 'public, max-age=31536000, immutable' : 'no-store',
    'ETag': etag
  };
  if (matchesEtag(req, etag)) {
    res.writeHead(304, headers);
    return res.end();
  }

  res.writeHead(200, {
    ...headers,
    'Content-Length': stat.size,
    'Content-Type': MIME_TYPES[extension] || 'application/octet-stream'
  });
  if (req.method === 'HEAD') {
    return res.end();
  }
  await pipeline(fs.createReadStream(absolutePath), res);
}

// Part of every asset address, including the relative imports between scripts.
// Any changed file gives all of them a new address, so browsers and Cloudflare
// can keep files for good and still never mix old and new scripts.
async function assetVersion() {
  const names = (await fsp.readdir(PUBLIC_DIR)).sort();
  const stats = await Promise.all(names.map((name) => fsp.stat(path.join(PUBLIC_DIR, name))));
  return crypto.createHash('sha256')
    .update(names.map((name, index) => `${name}:${stats[index].size}:${stats[index].mtimeMs}`).join('|'))
    .digest('hex')
    .slice(0, 12);
}

function matchesEtag(req, etag) {
  return String(req.headers['if-none-match'] || '')
    .split(',')
    .some((value) => value.trim().replace(/^W\//, '') === etag);
}

function applyCors(req, res) {
  const origin = normalizeOrigin(req.headers.origin || '');
  if (!origin || !CORS_ORIGINS.has(origin)) {
    return false;
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] || 'Content-Type, X-File-Name, Range'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
  appendVary(res, 'Origin');
  return true;
}

function appendVary(res, value) {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', value);
    return;
  }
  const values = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (!values.split(',').map((item) => item.trim().toLowerCase()).includes(value.toLowerCase())) {
    res.setHeader('Vary', `${values}, ${value}`);
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > JSON_LIMIT) {
        req.pause();
        reject(httpError(413, 'json_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
  });
}

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    ...headers
  });
  res.end(body);
}

function sendNoContent(res, status) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': 0
  });
  res.end();
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function isAdmin(req) {
  const token = parseCookies(req).drop_session;
  if (!token) {
    return false;
  }
  const key = sessionKey(token);
  const expiresAt = lookup(db.sessions, key);
  if (!expiresAt || expiresAt <= Date.now()) {
    return false;
  }
  const renewed = Date.now() + SESSION_TTL_MS;
  if (renewed - expiresAt > SESSION_RENEW_MS) {
    db.sessions[key] = renewed;
    saveDbSoon();
  }
  return true;
}

function lookup(record, key) {
  return typeof key === 'string' && Object.hasOwn(record, key) ? record[key] : null;
}

function takeAttempt(key, limit, windowMs) {
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count > limit ? Math.ceil((bucket.resetAt - now) / 1000) : 0;
}

function sendRateLimited(res, retryAfter) {
  return sendJson(res, 429, { error: 'too_many_attempts', retryAfter }, { 'Retry-After': String(retryAfter) });
}

function isTrustedProxy(address) {
  return address === '127.0.0.1' || address === '::1' || TRUSTED_PROXIES.has(address);
}

function remoteAddress(req) {
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
}

// Identifies a visitor for rate limits. Forwarded headers only count when the
// connection comes from the local proxy. The last entry is the one that proxy
// (Cloudflare, Caddy) added itself; everything before it can be made up.
function clientKey(req) {
  let address = remoteAddress(req);
  if (isTrustedProxy(address)) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (isIP(forwarded)) {
      address = forwarded.replace(/^::ffff:/i, '');
    }
  }
  if (isIP(address) !== 6) {
    return address;
  }
  // One IPv6 customer owns a whole /64.
  const [head, tail = ''] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = address.includes('::') ? 8 - left.length - right.length : 0;
  return [...left, ...Array(Math.max(missing, 0)).fill('0'), ...right]
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':');
}

function isSecureRequest(req) {
  if (process.env.DROP_COOKIE_SECURE === '1') return true;
  if (process.env.DROP_COOKIE_SECURE === '0') return false;
  return isTrustedProxy(remoteAddress(req))
    && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = Object.create(null);
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) {
      continue;
    }
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      // Ignore malformed cookies, for example from another app on the same domain.
    }
  }
  return cookies;
}

function setCookie(res, name, value, options = {}) {
  const pieces = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) pieces.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.path) pieces.push(`Path=${options.path}`);
  if (options.domain || COOKIE_DOMAIN) pieces.push(`Domain=${options.domain || COOKIE_DOMAIN}`);
  if (options.httpOnly) pieces.push('HttpOnly');
  if (options.sameSite) pieces.push(`SameSite=${options.sameSite}`);
  if (options.secure) pieces.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const next = Array.isArray(existing) ? existing.concat(pieces.join('; ')) : [pieces.join('; ')];
  res.setHeader('Set-Cookie', next);
}

function clearCookie(res, name, pathValue) {
  setCookie(res, name, '', {
    path: pathValue,
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: 0
  });
}

function setShareCookie(req, res, share) {
  setCookie(res, shareCookieName(share), shareCookieValue(share), {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    secure: isSecureRequest(req),
    maxAge: share.expiresAt
      ? Math.max(1, Math.floor((new Date(share.expiresAt).getTime() - Date.now()) / 1000))
      : 60 * 60 * 24 * 30
  });
}

function hasShareCookie(req, share) {
  const actual = parseCookies(req)[shareCookieName(share)];
  const expected = shareCookieValue(share);
  return safeEqual(actual || '', expected);
}

function shareCookieName(share) {
  return `drop_share_${crypto.createHash('sha256').update(share.token).digest('hex').slice(0, 16)}`;
}

function shareCookieValue(share) {
  return crypto
    .createHmac('sha256', db.config.sessionSecret)
    .update(`${share.token}:${share.password?.hash || ''}:${share.expiresAt || ''}`)
    .digest('base64url');
}

function directAccessToken(share) {
  if (!share.password) {
    return '';
  }
  const shareExpiry = share.expiresAt ? new Date(share.expiresAt).getTime() : Number.POSITIVE_INFINITY;
  const expiresAt = Math.floor(Math.min(Date.now() + DIRECT_ACCESS_TTL_MS, shareExpiry) / 1000);
  const signature = crypto
    .createHmac('sha256', db.config.sessionSecret)
    .update(`direct:${share.token}:${expiresAt}:${share.password.hash}`)
    .digest('base64url');
  return `${expiresAt}.${signature}`;
}

function hasDirectAccess(share, value, allowExpired = false) {
  if (!share.password || typeof value !== 'string') {
    return false;
  }
  const match = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(value);
  if (!match) {
    return false;
  }
  const expiresAt = Number(match[1]);
  if (!Number.isSafeInteger(expiresAt) || (!allowExpired && expiresAt * 1000 <= Date.now())) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', db.config.sessionSecret)
    .update(`direct:${share.token}:${expiresAt}:${share.password.hash}`)
    .digest('base64url');
  return safeEqual(match[2], expected);
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = await derivePassword(password, salt, PBKDF2_ITERATIONS);
  return {
    algorithm: 'pbkdf2-sha256',
    iterations: PBKDF2_ITERATIONS,
    salt,
    hash
  };
}

// Runs off the main thread and one at a time, so password checks can neither
// freeze the server nor take the thread pool away from running uploads.
function derivePassword(password, salt, iterations) {
  const next = passwordQueue.then(async () => {
    const key = await pbkdf2(password, salt, iterations, 32, 'sha256');
    return key.toString('base64url');
  });
  passwordQueue = next.catch(() => {});
  return next;
}

function isUsablePassword(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PASSWORD_LENGTH;
}

async function verifyPassword(password, record) {
  if (!record?.hash || !record?.salt || !isUsablePassword(password)) {
    return false;
  }
  return safeEqual(await derivePassword(password, record.salt, record.iterations || PBKDF2_ITERATIONS), record.hash);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function cleanDisplayName(value) {
  if (typeof value !== 'string') {
    return '';
  }
  const cleaned = value
    // Control characters, plus direction overrides that can disguise "exe" as "txt".
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
  return cleaned.slice(0, 512).toWellFormed();
}

function inferMime(name, provided) {
  if (typeof provided === 'string') {
    const mime = provided.split(';')[0].trim().toLowerCase();
    if (mime !== 'application/octet-stream' && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)) {
      return mime;
    }
  }
  return MIME_TYPES[path.extname(name || '').toLowerCase()] || 'application/octet-stream';
}

function storedPath(file) {
  return path.join(FILE_DIR, file.storedRel);
}

function fileView(file, fileShares = null) {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    sha256: file.sha256,
    source: file.source || 'admin',
    expiresAt: file.expiresAt || null,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
    downloads: file.downloads || 0,
    preview: previewType(file),
    shares: fileShares ? sortedShareViews(fileShares) : sharesForFile(file.id)
  };
}

function shareView(share) {
  return {
    token: share.token,
    fileId: share.fileId,
    createdAt: share.createdAt,
    expiresAt: share.expiresAt,
    maxDownloads: share.maxDownloads,
    downloadCount: share.downloadCount || 0,
    active: isActiveShare(share),
    passwordProtected: Boolean(share.password),
    note: share.note || '',
    directUrl: directDownloadUrl(share)
  };
}

function publicShareView(req, share, file) {
  const authorized = !share.password || hasShareCookie(req, share);
  const expiries = [share.expiresAt, file.expiresAt].filter(Boolean).sort();
  return {
    token: share.token,
    name: file.name,
    size: file.size,
    mime: file.mime,
    createdAt: share.createdAt,
    expiresAt: expiries[0] || null,
    maxDownloads: share.maxDownloads,
    downloadCount: share.downloadCount || 0,
    passwordRequired: Boolean(share.password),
    authorized,
    preview: authorized && !share.maxDownloads ? previewType(file) : null,
    sha256: authorized ? file.sha256 : null,
    directUrl: authorized ? directDownloadUrl(share, { authorize: true }) : null
  };
}

function sharesForFile(fileId) {
  return sortedShareViews(Object.values(db.shares).filter((share) => share.fileId === fileId));
}

function sortedShareViews(shares) {
  return shares
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(shareView);
}

function previewType(file) {
  const mime = (file.mime || '').split(';')[0].toLowerCase();
  if (mime === 'image/svg+xml') return 'image';
  if (isCodeFile(file.name, mime)) return 'code';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/')) return 'text';
  return null;
}

function isCodeFile(name, mime) {
  // Anchored on purpose: "openxmlformats" (docx, xlsx) and "x-cpio" are not source code.
  if (/^(?:text|application)\/(?:x-)?(?:javascript|ecmascript|typescript|jsx|tsx|json|xml|yaml|toml|sql|sh|shellscript|python|ruby|go|rust|java|java-source|kotlin|swift|php|csharp|c|c\+\+|css|html)$/.test(mime)
    || /^application\/[^/]+\+(?:json|xml)$/.test(mime)) {
    return true;
  }
  const basename = path.posix.basename(String(name || '')).toLowerCase();
  if (['dockerfile', 'makefile', 'justfile', 'rakefile', 'gemfile'].includes(basename)) {
    return true;
  }
  const codeExtensions = new Set([
    '.bash', '.c', '.conf', '.cpp', '.cs', '.css', '.dockerignore', '.env',
    '.go', '.h', '.hpp', '.html', '.ini', '.java', '.js', '.json', '.jsx',
    '.kt', '.kts', '.lua', '.md', '.mjs', '.php', '.properties', '.py',
    '.rb', '.rs', '.scss', '.sh', '.sql', '.svelte', '.swift', '.toml',
    '.ts', '.tsx', '.vue', '.xml', '.yaml', '.yml', '.zsh'
  ]);
  return codeExtensions.has(path.extname(basename));
}

async function statsView() {
  const files = Object.values(db.files);
  const shares = Object.values(db.shares);
  return {
    fileCount: files.length,
    shareCount: shares.length,
    activeShareCount: shares.filter(isActiveShare).length,
    storedBytes: files.reduce((sum, file) => sum + (file.size || 0), 0),
    freeBytes: await freeStorageBytes(),
    downloads: files.reduce((sum, file) => sum + (file.downloads || 0), 0),
    totalUploads: db.stats.totalUploads || files.length,
    totalBytesUploaded: db.stats.totalBytesUploaded || 0
  };
}

function isActiveShare(share) {
  return (!share.expiresAt || new Date(share.expiresAt).getTime() > Date.now())
    && (!share.maxDownloads || share.downloadCount < share.maxDownloads);
}

async function freeStorageBytes() {
  try {
    const stat = await fsp.statfs(FILE_DIR);
    return stat.bavail * stat.bsize;
  } catch {
    return null;
  }
}

function parseExpiry(options) {
  if (typeof options.expiresAt === 'string' && options.expiresAt) {
    const timestamp = new Date(options.expiresAt).getTime();
    if (Number.isFinite(timestamp) && timestamp > Date.now()) {
      return new Date(timestamp).toISOString();
    }
  }
  const seconds = Number(options.expiresInSeconds);
  if (Number.isFinite(seconds) && seconds > 0) {
    return new Date(Date.now() + Math.min(seconds, MAX_EXPIRY_SECONDS) * 1000).toISOString();
  }
  return null;
}

function parseMaxDownloads(value) {
  const limit = Math.floor(Number(value));
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

function contentDisposition(name, download) {
  const basename = path.posix.basename(name || 'download.bin').toWellFormed();
  const fallback = basename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  const encoded = encodeURIComponent(basename).replace(/['()]/g, escape).replace(/\*/g, '%2A');
  return `${download ? 'attachment' : 'inline'}; filename="${fallback || 'download.bin'}"; filename*=UTF-8''${encoded}`;
}

function safeUrl(req) {
  try {
    return new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    return null;
  }
}

function normalizeBaseUrl(value) {
  const origin = normalizeOrigin(value);
  return origin || '';
}

function normalizeDirectDownloadAddress(value) {
  const input = String(value || '').trim();
  if (!input) {
    return '';
  }
  const hasProtocol = /^https?:\/\//i.test(input);
  let candidate = input;
  if (!hasProtocol) {
    if (isIP(input) === 6) {
      candidate = `http://[${input}]:${PORT}`;
    } else {
      candidate = `http://${input}`;
    }
  }
  try {
    const url = new URL(candidate);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:')
      || url.username
      || url.password
      || (url.pathname !== '/' && url.pathname !== '')
      || url.search
      || url.hash) {
      return '';
    }
    if (!hasProtocol && !url.port) {
      url.port = String(PORT);
    }
    return url.origin;
  } catch {
    return '';
  }
}

function activeDirectDownloadOrigin() {
  if (db.config.directDownloadsEnabled !== true) {
    return '';
  }
  return normalizeDirectDownloadAddress(db.config.directDownloadOrigin);
}

function downloadSettingsView() {
  return {
    directDownloadsEnabled: db.config.directDownloadsEnabled === true,
    directDownloadAddress: db.config.directDownloadOrigin || '',
    activeDirectDownloadOrigin: activeDirectDownloadOrigin()
  };
}

function directDownloadUrl(share, options = {}) {
  const pathname = `/d/${encodeURIComponent(share.token)}`;
  if (share.password && !options.authorize) {
    // Leads to the password page, which belongs on the primary (HTTPS) origin.
    return pathname;
  }
  const access = options.authorize ? directAccessToken(share) : '';
  const suffix = access ? `?access=${encodeURIComponent(access)}` : '';
  return `${activeDirectDownloadOrigin()}${pathname}${suffix}`;
}

function normalizeOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return '';
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return '';
    }
    return url.origin;
  } catch {
    return '';
  }
}

// The same service on further ports. Browsers send everything for one origin
// through a single HTTP/2 or HTTP/3 connection, another port gets its own.
function uploadOrigins(ports) {
  if (!PUBLIC_ORIGIN) return [];
  const origins = csvValues(ports)
    .filter((port) => /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65536)
    .map((port) => {
      const url = new URL(PUBLIC_ORIGIN);
      url.port = port;
      return url.origin;
    });
  return Array.from(new Set(origins)).filter((origin) => origin !== PUBLIC_ORIGIN);
}

function cleanCookieDomain(value) {
  const domain = String(value || '').trim().toLowerCase();
  if (!domain || !/^\.?[a-z0-9.-]+$/.test(domain)) {
    return '';
  }
  return domain;
}

function csvValues(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

// Accepts plain bytes or sizes such as "500M", "20G" and "1.5T".
function parseBytes(value, fallback = 0) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?\s*$/i.exec(value ?? '');
  if (!match) {
    return fallback;
  }
  const power = ['', 'k', 'm', 'g', 't'].indexOf(match[2].toLowerCase());
  return Math.floor(Number(match[1]) * 1024 ** power);
}

function splitPath(pathname) {
  return pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return '';
      }
    });
}
