// Yoyo Collection — Express app + REST API.
//
// Single-file server: auth/access control, the yoyo/photo/field-def CRUD API,
// CSV import/export, and full zip backup/restore. Talks to SQLite through
// db.js and to carrier tracking APIs through carriers.js. No build step — this
// runs directly with `node server.js` (see app.cjs for the CommonJS startup
// shim some hosts require).
import './load-env.js'; // must stay first — see the note in that file
import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { stringify } from 'csv-stringify/sync';
import { parse } from 'csv-parse/sync';
import { ZipArchive } from 'archiver';
import { mountCases, readCases, replaceCases } from './cases.js';
import { track as trackPackage, configuredCarriers } from './carriers.js';
import { DAY_FIELDS, normalizeDay, localDayStamp, isDay } from './dates.js';
import { EVENT_TYPE_RE, THROW_IMPLYING, NOTE_MAX, throwUuid, eventDayError, sanitizeEventData, precisionError } from './events.js';
import { canonicalCondition, canonicalComposition } from './vocab.js';
import { listEntries, extractEntry } from './unzip.js';
import db, { DB_PATH, openDatabase, backfillUuids, backfillPhotoUuids, nextRev } from './db.js';

// sharp (image thumbnails) is native; on some shared hosts it may not install.
// Load it optionally so the app still boots and just serves full images.
let sharp = null;
try { ({ default: sharp } = await import('sharp')); }
catch (e) { console.warn('sharp unavailable — thumbnails disabled, serving full images:', e.message); }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

// App version (from package.json) + how this instance is running — surfaced in
// Settings → Version & updates so the owner can see they're current and get the
// right update command for their setup.
let APP_VERSION = '0.0.0';
try { APP_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || APP_VERSION; }
catch { /* keep default */ }
// Inside a container the app can't restart itself; we just show the command.
const IN_DOCKER = fs.existsSync('/.dockerenv');
// Which GitHub repo to check for releases (overridable so forks work).
const UPDATE_REPO = process.env.UPDATE_REPO || 'stammig/yoyo-collection';
// The copy-paste command shown when an update is available. Overridable for
// non-standard setups; otherwise inferred from whether we're in Docker.
function updateCommand() {
  if (process.env.UPDATE_HINT) return process.env.UPDATE_HINT;
  if (IN_DOCKER) return 'docker compose pull && docker compose up -d';
  return 'git pull && npm install && npm start';
}
// Compare dotted versions (ignoring any leading "v"): -1 / 0 / 1.
function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1; }
  return 0;
}

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Scratch space for restore: the uploaded zip, and the database extracted from
// it. Deliberately NOT os.tmpdir() — /tmp is tmpfs (i.e. RAM) on Armbian,
// Fedora, recent Ubuntu, and most SBC images tuned to spare an SD card, so
// writing a 200MB upload there would put it straight back into memory and undo
// the point of streaming it to disk at all. The database's own directory is
// real disk by definition and already holds the collection, so it has room.
// Not included in backups: those archive DB_PATH and UPLOAD_DIR only.
//
// RESTORE_TMP_DIR overrides where that scratch folder is placed, for the case
// where the database lives on a disk too small to absorb a transient copy of
// the backup — Render's blueprint provisions 1GB, for instance, and there the
// upload is better off on ephemeral container storage. It names the PARENT: a
// `restore-tmp` subdirectory is always created inside it, and the sweep below
// only ever touches that subdirectory. Pointing this straight at /tmp must not
// mean "delete everything in /tmp" on boot.
const SCRATCH_DIR = path.join(process.env.RESTORE_TMP_DIR || path.dirname(DB_PATH), 'restore-tmp');
fs.mkdirSync(SCRATCH_DIR, { recursive: true });
// Clear anything left behind by a previous run that died mid-restore.
for (const stale of fs.readdirSync(SCRATCH_DIR)) {
  fs.rmSync(path.join(SCRATCH_DIR, stale), { force: true, recursive: true });
}
// ...and restore's photo staging folders (uploads/.restore-*), which only a
// run that died mid-restore leaves behind.
if (fs.existsSync(UPLOAD_DIR)) {
  for (const stale of fs.readdirSync(UPLOAD_DIR)) {
    if (stale.startsWith('.restore-')) fs.rmSync(path.join(UPLOAD_DIR, stale), { force: true, recursive: true });
  }
}

const app = express();

// Health check for Docker, NAS dashboards and uptime monitors. Registered
// before the rate limiter and every access gate, so a private or busy site
// still answers; it reveals nothing beyond "the process is serving".
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// Optional in-memory rate limiter (per client IP). Off unless RATE_LIMIT_MAX is
// set — handy for a public demo so a bot can't hammer it. Behind a proxy
// (cPanel/Passenger, Cloudflare) the real client IP is the first
// X-Forwarded-For entry; we read it directly so we don't have to trust-proxy
// globally.
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 0;
// X-Forwarded-For is written by whoever sends the request, so it only names the
// real client when a proxy you run sets it. Set TRUST_PROXY=1 behind one
// (Passenger, nginx, Caddy, Cloudflare); otherwise the socket address is used.
const TRUST_PROXY = ['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY || '').toLowerCase());
function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
if (RATE_LIMIT_MAX > 0) {
  const hits = new Map(); // ip -> { count, resetAt }
  setInterval(() => { // drop expired buckets so the map can't grow unbounded
    const now = Date.now();
    for (const [ip, b] of hits) if (b.resetAt <= now) hits.delete(ip);
  }, RATE_LIMIT_WINDOW_MS).unref();

  app.use((req, res, next) => {
    // Static photos are cheap, immutable, long-cached files — and a native-app
    // import legitimately fetches hundreds in a burst. The limiter exists to
    // protect the API, so photo GETs pass through uncounted — and so do HEADs,
    // which the native apps' "Publish to website" sends for every photo to ask
    // "is this one already there?" (a 700-photo publish otherwise trips the limit
    // and the real uploads that follow fail with 429).
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path.startsWith('/uploads/')) return next();
    const ip = clientIp(req);
    const now = Date.now();
    let b = hits.get(ip);
    if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS }; hits.set(ip, b); }
    b.count++;
    res.setHeader('X-RateLimit-Limit', RATE_LIMIT_MAX);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, RATE_LIMIT_MAX - b.count));
    if (b.count > RATE_LIMIT_MAX) {
      res.setHeader('Retry-After', Math.ceil((b.resetAt - now) / 1000));
      return res.status(429).json({ error: 'Too many requests — slow down a moment.' });
    }
    next();
  });
}

app.use(express.json({ limit: '2mb' }));

// Serve SSL/ACME domain-validation files. When the app runs the whole domain
// (e.g. Passenger), requests to /.well-known reach the app, and the main static
// handler ignores dot-folders — so this serves them explicitly. Public, before
// any auth gate, so cert validation/renewal always works.
app.use('/.well-known', express.static(path.join(__dirname, 'public', '.well-known'), { dotfiles: 'allow' }));

// ---- Access control (all opt-in via env vars; default = wide open, as before) ----
const AUTH_USER = process.env.AUTH_USER;            // set both AUTH_USER + AUTH_PASS to
const AUTH_PASS = process.env.AUTH_PASS || '';      //   password-protect the WHOLE app
const READ_ONLY = ['1', 'true', 'yes'].includes(String(process.env.READ_ONLY || '').toLowerCase());
// Public demo: login still works (so visitors can see the owner view) but every
// data-changing request is refused — no edits, deletes, uploads, or restores.
const DEMO_MODE = ['1', 'true', 'yes'].includes(String(process.env.DEMO_MODE || '').toLowerCase());
const FRAME_ANCESTORS = process.env.FRAME_ANCESTORS; // e.g. "https://yoursite.com" to allow embedding

// Owner login: set ADMIN_PASSWORD to let the public view read-only while you
// log in (on the app's own URL) to edit. No env-flipping needed.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const LOGIN_ENABLED = !!ADMIN_PASSWORD;

// Derive the token-signing key from the admin password with scrypt (a slow KDF)
// rather than a fast hash: it's computed once at startup, but it means a captured
// session token can't be used for a cheap offline dictionary attack on the
// password. Deterministic (fixed salt) so tokens survive restarts. Set
// SESSION_SECRET explicitly to bypass this entirely.
const SESSION_SECRET = process.env.SESSION_SECRET
  || crypto.scryptSync(ADMIN_PASSWORD, 'yoyo-session', 32).toString('hex');
const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

// Signed, stateless session token: base64url(JSON payload) + "." + HMAC signature.
// No server-side session store needed — validity is just "signature checks out
// and exp hasn't passed".
// Every token carries the session epoch it was issued under. "Sign out
// everywhere" bumps the epoch, so every earlier token stops working at once
// (the web, the Apple apps and Android all sign in again). Changing
// ADMIN_PASSWORD already does the same, because the signing key derives from it.
// Read once and kept in memory: every request checks it, often several times.
// Only /api/logout-all changes it, and that updates this copy too.
let cachedEpoch = null;
function sessionEpoch() {
  if (cachedEpoch === null) {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'session_epoch'").get();
    cachedEpoch = row ? Number(row.value) || 0 : 0;
  }
  return cachedEpoch;
}
function makeToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_MAX_AGE * 1000, ep: sessionEpoch() })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
// Verifies a token from makeToken(): signature must match (constant-time
// compare, to avoid a timing side-channel) and it must not be expired.
// Anything malformed is simply "not logged in" — never an exception, which
// would turn one bad cookie into a 400 on every request.
function validToken(token) {
  try {
    if (typeof token !== 'string' || !token.includes('.')) return false;
    const [payload, sig] = token.split('.');
    const expected = Buffer.from(crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url'));
    const given = Buffer.from(sig || '');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return claims.exp > Date.now() && (claims.ep || 0) === sessionEpoch();
  } catch { return false; }
}
// Minimal cookie parser — avoids pulling in a whole cookie-parsing dependency
// for the one cookie this app sets.
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const raw = part.slice(i + 1).trim();
    try { out[part.slice(0, i).trim()] = decodeURIComponent(raw); } catch { out[part.slice(0, i).trim()] = raw; }
  }
  return out;
}
function bearerToken(req) {
  const a = req.headers.authorization || '';
  return a.startsWith('Bearer ') ? a.slice(7) : '';
}
// Is this request from a logged-in owner? Checks both the session cookie and
// a bearer token (see comment above on why both exist).
function isLoggedIn(req) {
  if (!LOGIN_ENABLED) return false;
  // Cookie (works on the direct URL) OR bearer token (works inside an iframe,
  // including mobile Safari which blocks third-party cookies).
  const cookie = parseCookies(req).yoyo_session;
  if (cookie && validToken(cookie)) return true;
  const bt = bearerToken(req);
  return bt ? validToken(bt) : false;
}
// Can the requester change data? Logged-in owner, or fully-open mode.
// Two different questions, kept apart because conflating them costs the owner
// things they should keep:
//
//   isOwner  — may this requester SEE owner-only data (what you paid, Arrivals,
//              Sold history, CSV export)?
//   canEdit  — may this requester CHANGE the collection?
//
// They diverge when read-only mode is on. That is a switch in Settings, not an
// env var, so it can be flipped from the site itself: it turns off editing for
// EVERYONE, the signed-in owner included, while leaving the owner's own view
// completely intact. The point is the deployment where another device holds the
// master copy and this site mirrors it — there, editing here only creates work
// that the next publish quietly destroys.
//
// The env READ_ONLY keeps its original meaning (a permanently public,
// non-editable instance) and still feeds isOwner exactly as before.
function siteReadOnly() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'read_only'").get();
  return !!row && ['1', 'true', 'yes'].includes(String(row.value).toLowerCase());
}
function isOwner(req) {
  return isLoggedIn(req) || (!READ_ONLY && !LOGIN_ENABLED);
}
function canEdit(req) {
  return isOwner(req) && !siteReadOnly();
}
// Two writes survive read-only mode, and both have to.
//   · the switch itself, or it could never be turned back off
//   · publishing, since receiving the collection is what a mirror is FOR
// Neither survives demo mode.
function isReadOnlyToggle(req) {
  return req.method === 'PUT' && req.path === '/api/settings/read_only';
}
function isPublish(req) {
  return req.path === '/api/restore' || req.path.startsWith('/api/sync/');
}
function allowedDespiteReadOnly(req) {
  if (DEMO_MODE || !siteReadOnly()) return false;
  if (isReadOnlyToggle(req)) return isOwner(req);
  // A carrier ETA query changes nothing in the collection, but it arrives as a
  // POST so the method-based write gate catches it. Arrivals is owner-only, so
  // the only read-only requester who needs it is the owner.
  if (req.path === '/api/track') return isOwner(req);
  // Signing out everywhere is a security action, not an edit.
  if (req.path === '/api/logout-all') return isLoggedIn(req);
  return isPublish(req) && isLoggedIn(req);
}

// The page runs only its own scripts: no inline <script>, no on*="" handlers
// (app.js uses data-* attributes and delegated listeners instead), nothing
// from other sites. Inline styles stay allowed (the UI sets them). Video
// embeds may load from YouTube's no-cookie domain and Instagram.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:", // looped videos, and the local preview a poster frame is grabbed from
  "font-src 'self' data:",
  "connect-src 'self'",
  'frame-src https://www.youtube-nocookie.com https://www.instagram.com',
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  `frame-ancestors ${FRAME_ANCESTORS || "'self'"}`,
].join('; ');

function isCrossSite(req) {
  // Every current browser sends Sec-Fetch-Site, and the browser itself sets it,
  // so it decides when present. Origin vs Host is only the fallback for older
  // browsers: a proxy that rewrites Host would make it misfire on same-origin
  // requests.
  const site = req.headers['sec-fetch-site'];
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return origin === 'null';
  let host;
  try { host = new URL(origin).host; } catch { return true; }
  if (host === req.headers.host) return false;
  // Behind a proxy that rewrites Host, it reports the original in X-Forwarded-Host.
  const fwdHost = TRUST_PROXY && String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  return !(fwdHost && host === fwdHost);
}

// ---- Login / logout (registered BEFORE the write gate so they aren't blocked) ----
// Wrong-password limiter, on by default. Only failures count, so signing in
// correctly (the web, or an app's "Publish to website" / connection check)
// never uses up the allowance. Per client IP, plus a site-wide ceiling so a
// spread-out guesser is slowed down too.
const LOGIN_FAIL_MAX = Number(process.env.LOGIN_FAIL_MAX) || 10;
const LOGIN_FAIL_GLOBAL_MAX = Number(process.env.LOGIN_FAIL_GLOBAL_MAX) || 100;
const LOGIN_FAIL_WINDOW_MS = 15 * 60_000;
const loginFails = new Map(); // key -> { count, resetAt }
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of loginFails) if (b.resetAt <= now) loginFails.delete(k);
}, LOGIN_FAIL_WINDOW_MS).unref();
function failBucket(key) {
  const now = Date.now();
  let b = loginFails.get(key);
  if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + LOGIN_FAIL_WINDOW_MS }; loginFails.set(key, b); }
  return b;
}
// Hashes both sides to a fixed length so the comparison is constant-time
// whatever the input length.
function secretsMatch(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}
const passwordMatches = (given) => secretsMatch(given, ADMIN_PASSWORD);
// No embedding (decided for 1.2.1), so the cookie is always SameSite=Lax: a
// browser never sends it on another site's form post or fetch.
function sessionCookieAttrs(req, maxAge) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = ['Path=/', 'HttpOnly', `Max-Age=${maxAge}`, 'SameSite=Lax'];
  if (secure) attrs.push('Secure');
  return attrs;
}

app.post('/api/login', (req, res) => {
  if (!LOGIN_ENABLED) return res.status(400).json({ error: 'Login is not enabled on this server.' });
  const ipBucket = failBucket('ip:' + clientIp(req));
  const allBucket = failBucket('all');
  // The site-wide ceiling only pauses addresses that have themselves guessed
  // wrong recently. Otherwise someone spreading guesses over many addresses
  // could lock out the owner (and the apps' Publish), who hasn't failed at all.
  const ipBlocked = ipBucket.count >= LOGIN_FAIL_MAX;
  const siteBlocked = allBucket.count >= LOGIN_FAIL_GLOBAL_MAX && ipBucket.count > 0;
  if (ipBlocked || siteBlocked) {
    const until = Math.max(ipBlocked ? ipBucket.resetAt : 0, siteBlocked ? allBucket.resetAt : 0);
    res.setHeader('Retry-After', Math.ceil((until - Date.now()) / 1000));
    return res.status(429).json({ error: 'Too many wrong passwords. Try again in a few minutes.' });
  }
  if (!passwordMatches(req.body?.password || '')) {
    ipBucket.count++; allBucket.count++;
    return res.status(401).json({ error: 'Incorrect password.' });
  }
  const attrs = sessionCookieAttrs(req, SESSION_MAX_AGE);
  const token = makeToken();
  res.setHeader('Set-Cookie', `yoyo_session=${token}; ${attrs.join('; ')}`);
  res.json({ ok: true, token });
});
app.post('/api/logout', (req, res) => {
  // Mirrors the login cookie's attributes so the browser clears the same cookie.
  res.setHeader('Set-Cookie', ['yoyo_session=', ...sessionCookieAttrs(req, 0)].join('; '));
  res.json({ ok: true });
});

app.use((req, res, next) => {
  // Safe defaults on every response. Framing is same-origin only unless
  // FRAME_ANCESTORS names who may embed the app.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
  if (!FRAME_ANCESTORS) res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);

  // Cross-site request forgery: a write that comes from another site's page is
  // refused unless it carries a bearer token. Browsers always label such a
  // request (Sec-Fetch-Site, and Origin on a POST); the native apps and other
  // API clients send a bearer token and no Origin, so they are unaffected.
  if (isWrite && !bearerToken(req) && isCrossSite(req)) {
    return res.status(403).json({ error: 'That request came from another website, so it was refused.' });
  }

  // Public demo: keep it out of search, and refuse every write even from a
  // logged-in visitor (login/logout are registered before this gate, so they
  // still work — visitors can sign in to see the owner view, just not change it).
  if (DEMO_MODE) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (isWrite) {
      return res.status(403).json({ error: 'This is a read-only demo — sign in to explore the owner view, but changes are disabled.' });
    }
  }

  // Block data-changing requests unless the requester is allowed to edit.
  if (isWrite && !canEdit(req) && !allowedDespiteReadOnly(req)) {
    // Sync clients distinguish "token expired — re-login silently" (401) from
    // "writes are off here" (403, e.g. demo mode above). Only sync routes get
    // the 401; the web client's own error handling expects 403 elsewhere.
    if (req.path.startsWith('/api/sync/')) {
      return res.status(401).json({ error: 'Please sign in to sync.' });
    }
    // Say which of the three reasons it is. "Please log in" to someone who is
    // already logged in reads as a bug and sends them looking in the wrong place.
    return res.status(403).json({
      error: siteReadOnly()
        ? 'This site is in read-only mode. Turn it off in Settings to make changes.'
        : (LOGIN_ENABLED ? 'Please log in to make changes.' : 'This collection is read-only.'),
    });
  }

  // Optional HTTP Basic Auth over the entire app (fully-private instance).
  if (AUTH_USER) {
    const [scheme, encoded] = (req.headers.authorization || '').split(' ');
    let ok = false;
    if (scheme === 'Basic' && encoded) {
      // Only the first colon separates the two: a password may contain more.
      const creds = Buffer.from(encoded, 'base64').toString();
      const i = creds.indexOf(':');
      if (i >= 0) {
        const userOk = secretsMatch(creds.slice(0, i), AUTH_USER);
        const passOk = secretsMatch(creds.slice(i + 1), AUTH_PASS);
        ok = userOk && passOk;
      }
    }
    if (!ok) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Yoyo Collection"');
      return res.status(401).send('Authentication required.');
    }
  }

  next();
});

// ---- File uploads (photos) ----
// Every image extension a stored photo may have. New uploads are always
// jpg/png/webp/gif, but earlier versions kept the uploaded file's own extension
// (.jpe, .jfif, .heic…), and those photos must stay visible, served and backed
// up. SVG is deliberately absent: it can carry script.
const IMAGE_EXTS = 'jpe?g|jpe|jfif|pjpeg|png|webp|gif|heic|heif|avif|bmp|tiff?';
// Looped videos live in uploads/ beside the photos (see ALLOWED_VIDEO_TYPES),
// so they are stored, served, backed up and restored under the same rules.
const MEDIA_EXTS = `${IMAGE_EXTS}|mp4|webm`;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
// Looped videos are stored and served verbatim — the server never decodes them,
// so no ffmpeg. The browser supplies the poster frame (see POST .../video).
const ALLOWED_VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);
// A full turntable rotation is typically 24-72 frames; the cap is generous
// enough for a 1-degree-per-frame sequence without letting one upload fill a disk.
const MAX_SPIN_FRAMES = 180;
const MAX_SPIN_FRAME_BYTES = 5 * 1024 * 1024;
// Ceiling on the archive itself and on what it may expand to (checked against
// the zip's declared sizes before anything is written, and enforced while each
// frame inflates). Frames are already-compressed images, so compressed ~
// expanded.
const MAX_SPIN_ARCHIVE_BYTES = 100 * 1024 * 1024;
// Browsers disagree on the mimetype for .zip (Windows reports x-zip-compressed,
// and some report nothing useful at all), so accept the spellings and let the
// zip parser be the real arbiter of whether it's an archive.
const ALLOWED_ARCHIVE_TYPES = new Set([
  'application/zip', 'application/x-zip-compressed', 'application/x-zip', 'multipart/x-zip',
  'application/octet-stream',
]);
// Stored filenames get their extension from this fixed table, keyed by the
// already-validated mimetype — NOT from the client-supplied original filename.
// The original filename is attacker-controlled and can contain arbitrary
// characters (quotes, angle brackets, etc.); deriving the extension from it
// would let a crafted upload name inject those characters into a filename
// that later gets embedded in HTML (photo URLs are rendered client-side).
const EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/webm': '.webm',
};

// Every stored upload gets a generated name; nothing client-supplied reaches
// the filesystem. Shared with the spin-archive path so extracted frames are
// named exactly like directly-uploaded ones.
function tempName(ext) {
  return `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => cb(null, tempName(EXT_BY_MIME[file.mimetype] || '.jpg')),
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024, files: 12 }, // 10MB each, up to 12 at once
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES.has(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files are allowed (jpg, png, webp, gif).'));
  },
});

// A 360 spin arrives as an already-extracted frame sequence, so the server
// never has to decode anything. Loose frames and a zipped sequence are separate
// endpoints with separate uploaders because multer's fileSize limit is per file
// across ALL of an instance's fields: one shared uploader sized for the archive
// silently gave loose frames the archive's allowance — 180 x 100MB instead of
// 5MB each — and a request carrying both fields orphaned whichever set lost.
const uploadSpinFrames = multer({
  storage,
  limits: { fileSize: MAX_SPIN_FRAME_BYTES, files: MAX_SPIN_FRAMES },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES.has(file.mimetype)) cb(null, true);
    else cb(new Error('Spin frames must be images (jpg, png, webp, gif).'));
  },
});
const uploadSpinArchive = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, _file, cb) => cb(null, tempName('.zip')),
  }),
  limits: { fileSize: MAX_SPIN_ARCHIVE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_ARCHIVE_TYPES.has(file.mimetype)) cb(null, true);
    else cb(new Error('A spin archive must be one .zip of image frames.'));
  },
});

// A looped video plus the poster frame the browser extracted from it. The
// poster is what every existing <img> surface (grid, table, For Sale) renders,
// so a video is never fetched just to draw a thumbnail.
const uploadVideo = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, cb) => {
    const ok = file.fieldname === 'poster'
      ? ALLOWED_IMAGE_TYPES.has(file.mimetype)
      : ALLOWED_VIDEO_TYPES.has(file.mimetype);
    if (ok) cb(null, true);
    else cb(new Error('Video must be .mp4 or .webm, and the poster an image.'));
  },
});

// CSV imports are parsed in memory rather than written to disk.
const uploadCsv = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Backup zips can be large (they include photos), so the upload streams to a
// temp file instead of being accumulated in memory. memoryStorage() held the
// whole thing as a Buffer for the entire request — a sustained 200MB
// allocation across what can be a multi-minute upload on a home connection,
// held even when the file turned out not to be a valid zip, and multiplied by
// any concurrent request. That's a lot to ask of a 2–4GB NAS or SBC.
// (multer removes its temp file itself if the upload errors or exceeds the
// limit; the handler below deletes it on every other path.)
const uploadZip = multer({
  dest: SCRATCH_DIR,
  limits: { fileSize: 200 * 1024 * 1024 },
});

// ---- Static files ----
// Uploads use unique filenames, so cache hard (cuts repeat egress dramatically).
// Only image and video files are served from here, with a policy that lets nothing in
// them run — so even a file that got into the folder some other way can never
// act as a page on this site. HEAD /uploads/<name> answering 200/404 is part of
// the Apple apps' publish (it asks "is this photo already there?"), so this
// stays public and keeps that behaviour.
const SERVABLE_UPLOAD = new RegExp(`\\.(?:${MEDIA_EXTS})$`, 'i');
app.use('/uploads', (req, res, next) => {
  if (!SERVABLE_UPLOAD.test(req.path)) return res.status(404).end();
  // A deleted yoyo keeps its photos until the trash is emptied, but only the
  // owner can still see them, and nothing in between may cache them.
  if (isTrashedPhoto(path.basename(req.path))) {
    if (!isOwner(req)) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, no-store');
  }
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  next();
}, express.static(UPLOAD_DIR, { maxAge: '365d', immutable: true, dotfiles: 'ignore' }));

// The page, read once: it only changes when the app is updated, which restarts
// it. Its scripts and styles are linked with their content hash, because some
// hosts (LiteSpeed on cPanel) serve public/ themselves with a long cache. An
// old script running in the new page would break it until that cache expired.
const PUBLIC_DIR = path.join(__dirname, 'public');
const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  .replace(/((?:src|href)="(\/[^"?]+\.(?:js|css)))"/g, (_, attr, file) => {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, file))).digest('hex');
    return `${attr}?v=${hash.slice(0, 12)}"`;
  });
app.get(['/', '/index.html'], (_req, res) => res.set('Cache-Control', 'no-cache').type('html').send(indexHtml));
app.use(express.static(PUBLIC_DIR));

// ---- Shareable per-yoyo page (/y/:id) ----
// Serves the SPA but with per-yoyo Open Graph / Twitter tags injected into the
// <head>, so a pasted link unfurls (photo + name + a few non-sensitive specs) in
// chat apps and link previews. The client then opens that yoyo's read-only detail
// view with its zoomable photo gallery (see the /y/ routing in public/app.js).
const escHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// The address this site was reached at, for links that leave it (CSV export,
// link previews). Behind an https proxy the request arrives as plain http, and
// X-Forwarded-Proto carries the original protocol.
function requestBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim().toLowerCase();
  return `${proto === 'https' ? 'https' : 'http'}://${req.get('host')}`;
}

app.get('/y/:id', (req, res) => {
  res.set('Cache-Control', 'no-cache').type('html');
  const row = db.prepare('SELECT * FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  // Unknown, deleted, Sold or a private wishlist — just load the app. A link preview is fetched by
  // a chat app's bot, never the owner, so it only ever shows the public view.
  if (!row || !isPublicRow(row)) return res.send(indexHtml);

  const y = publicSafe(decorate(row), false);
  const base = requestBaseUrl(req);
  const name = `${y.brand || ''} ${y.model || ''}`.trim() || 'Yoyo';

  // Description: a few NON-sensitive specs (never paid/retail), plus sale info.
  const bits = [];
  if (y.wishlist) bits.push('Looking for this one');
  if (y.weight_g) bits.push(`${y.weight_g} g`);
  if (y.diameter_mm) bits.push(`${y.diameter_mm} mm`);
  if (y.body_material) bits.push(y.body_material);
  if (y.sale_status) bits.push(y.sale_price != null ? `${y.sale_status} · $${y.sale_price}` : y.sale_status);
  const desc = bits.join(' · ') || (y.description || '').slice(0, 160) || 'From my yoyo collection';

  const image = y.photos[0] ? base + y.photos[0].url : '';
  const url = `${base}/y/${y.id}`;
  const tags = [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Yoyo Collection" />`,
    `<meta property="og:title" content="${escHtml(name)}" />`,
    `<meta property="og:description" content="${escHtml(desc)}" />`,
    `<meta property="og:url" content="${escHtml(url)}" />`,
    image ? `<meta property="og:image" content="${escHtml(image)}" />` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${escHtml(name)}" />`,
    `<meta name="twitter:description" content="${escHtml(desc)}" />`,
    image ? `<meta name="twitter:image" content="${escHtml(image)}" />` : '',
  ].filter(Boolean).join('\n  ');

  // A function, not a string: in a replacement string `$&`, `$'` and `$``
  // are patterns, so a model name containing them would mangle the page.
  res.send(indexHtml.replace('</head>', () => `  ${tags}\n</head>`));
});

// ---- Helpers ----

// Columns the client is allowed to write, with how to coerce each value.
const TEXT_FIELDS = [
  'brand', 'model', 'color', 'body_material', 'composition', 'condition',
  'bearing_size', 'response_type', 'description', 'release_date', 'tracking', 'eta',
  'sale_status', 'purchase_date', 'sold_date', 'seller', 'buyer',
  'finish', 'shape', 'edition', 'serial_number', 'signature',
];
const NUMBER_FIELDS = [
  'retail', 'paid', 'weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'sale_price', 'trade_value', 'market_value',
];
const BOOL_FIELDS = ['in_hand', 'favorite', 'retired', 'wishlist'];
const WRITE_COLS = [...TEXT_FIELDS, ...NUMBER_FIELDS, ...BOOL_FIELDS];

// Pull a number out of strings like "$85.00", "64.60 g", "56.55 mm".
// One number, optionally with a currency sign, thousands commas and a unit
// ("$1,234.50", "67.5g", "56 mm", "-3"). Anything with a second number in it
// ("1.2.3", "10-20", "5.5g (2)") is not guessed at: it's left empty.
function toNumber(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = String(v).trim().replace(/^[$€£¥]\s*/, '').replace(/,(?=\d{3}(?:\D|$))/g, '');
  const m = t.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*([A-Za-z%]*)\.?$/);
  return m ? Number(m[1]) : null;
}
// Yes/no from a form, a sync client or a spreadsheet cell. "0", "No", "false"
// and an empty cell are all no.
function toBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  return /^(x|1|true|yes|y|on|★|favou?rite)$/i.test(String(v ?? '').trim());
}

// Coerces a raw request body into a { column: value } map matching WRITE_COLS,
// so the caller can hand it straight to a parameterized INSERT/UPDATE.
// Every write path (POST/PUT, CSV import, sync push) comes through here, so
// this is where day fields get normalized.
function sanitizeYoyo(body) {
  const out = {};
  for (const f of TEXT_FIELDS) out[f] = body[f] == null ? '' : String(body[f]).trim();
  for (const f of DAY_FIELDS) out[f] = normalizeDay(out[f]);
  out.condition = canonicalCondition(out.condition);
  out.composition = canonicalComposition(out.composition);
  // "Not listed" is how the UI labels an empty status, never a value to store.
  if (out.sale_status.toLowerCase() === 'not listed') out.sale_status = '';
  for (const f of NUMBER_FIELDS) out[f] = toNumber(body[f]);
  for (const f of BOOL_FIELDS) out[f] = toBool(body[f]) ? 1 : 0;
  if (isOwnedState(out)) out.wishlist = 0;
  return out;
}

// A wishlist yoyo is one you don't have, so having it in hand or giving it a
// sale status takes it off the wishlist. That is also how the phone apps, which
// don't know about the wishlist, move one off it.
const isOwnedState = (y) => !!(y.in_hand || y.sale_status);

// Statuses that count as "actively listed" — used to auto-stamp sale_listed_at
// (see POST/PUT below) so the seller tools can sort/flag by days-listed
// without the client ever having to manage that timestamp itself.
const FOR_SALE_STATUSES = new Set(['For Sale', 'For Trade', 'For Sale or Trade']);

// Discount inferred from retail vs. paid (e.g. 29.41), or null if not computable.
function percentOff(y) {
  if (y.retail && y.retail > 0 && y.paid != null) {
    return Math.round(((y.retail - y.paid) / y.retail) * 10000) / 100;
  }
  return null;
}

// ---- Thumbnails (cut bandwidth: grid/list show small thumbs, full image only on zoom) ----
const THUMB_MAX = 480;
function thumbName(filename) {
  return 'thumb-' + path.basename(String(filename)).replace(/\.[^.]+$/, '') + '.jpg';
}
// Every file the app reads, writes or deletes under uploads/ goes through
// here. basename() means a stored filename can never point outside the folder,
// whatever a backup or a client put in the database (e.g. "../yoyos.db").
function uploadPath(name) {
  return path.join(UPLOAD_DIR, path.basename(String(name)));
}
// What a photo file may be called: letters, digits, dot, dash, underscore,
// starting with a letter or digit, and an image or video extension. Covers every name
// the app has ever written — "<timestamp>-<hex>.jpg" from the web, and
// "<UUID>.jpg" (upper- or lower-case) from the Apple and Android apps.
const SAFE_PHOTO_NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\\.(?:${MEDIA_EXTS})$`, 'i');
const isSafePhotoName = (name) => typeof name === 'string' && SAFE_PHOTO_NAME.test(name) && !name.includes('..');
// The still the browser extracted from a video, stored alongside it. Deriving
// the name means a video row needs no second database row for its poster.
function posterName(filename) {
  return 'poster-' + path.basename(String(filename)).replace(/\.[^.]+$/, '') + '.jpg';
}
async function makeThumb(filename) {
  if (!sharp) return; // image processing unavailable — frontend falls back to full image
  const src = uploadPath(filename);
  const out = uploadPath(thumbName(filename));
  await sharp(src)
    .rotate() // respect EXIF orientation from phone cameras
    .resize(THUMB_MAX, THUMB_MAX, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 72 })
    .toFile(out);
}

// ---- External video embeds (YouTube / Instagram) ----

// Hosts we'll accept a link from. Anything else is rejected outright rather than
// guessed at, so a pasted tracking-redirect URL doesn't become an iframe.
const YT_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtube-nocookie.com', 'www.youtube-nocookie.com',
  'youtu.be', 'www.youtu.be',
]);
const IG_HOSTS = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);

const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const IG_CODE_RE = /^[A-Za-z0-9_-]{5,32}$/;
// Instagram serves the same shortcode under a few path prefixes; keep whichever
// one was pasted, because that's the path its /embed endpoint expects.
const IG_TYPES = { p: 'p', reel: 'reel', reels: 'reel', tv: 'tv' };

// "90", "1m30s", "2h3m4s" -> seconds. YouTube accepts all of these in `t`.
function parseStartSeconds(raw) {
  if (!raw) return 0;
  const v = String(raw).trim();
  if (/^\d+$/.test(v)) return Math.min(Number(v), 86400);
  const m = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!m || !m.slice(1).some(Boolean)) return 0;
  const secs = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return Math.min(secs, 86400);
}

// Turns a pasted link into the pieces needed to embed it, or null if it isn't a
// supported video URL. Returns { provider, embed_ref, vertical, start_s, url } —
// `url` is the NORMALIZED absolute form (scheme guaranteed), which is what gets
// stored: the raw pasted text may be schemeless ("youtube.com/…"), and storing
// that verbatim rendered "Open on YouTube" as a relative link into this app.
function parseVideoUrl(input) {
  const raw = String(input || '').trim();
  if (!raw || raw.length > 2048) return null;
  let u;
  // Tolerate a link copied without its scheme ("youtube.com/watch?v=...").
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); }
  catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);

  if (YT_HOSTS.has(host)) {
    const start = parseStartSeconds(u.searchParams.get('t') || u.searchParams.get('start'));
    // youtu.be/<id> puts the id in the path; every youtube.com form either uses
    // ?v= or a known path prefix.
    let id = null, vertical = false;
    if (host === 'youtu.be' || host === 'www.youtu.be') {
      id = segs[0] || null;
    } else if (segs[0] === 'watch') {
      id = u.searchParams.get('v');
    } else if (['shorts', 'embed', 'live', 'v'].includes(segs[0])) {
      id = segs[1] || null;
      vertical = segs[0] === 'shorts';
    }
    if (!id || !YT_ID_RE.test(id)) return null;
    return { provider: 'youtube', embed_ref: id, vertical, start_s: start, url: u.href };
  }

  if (IG_HOSTS.has(host)) {
    // Reels are also linked as /<username>/reel/<code>, so find the type
    // anywhere in the path rather than assuming it's first.
    // Object.hasOwn, not `in`: `in` also matches inherited Object.prototype
    // keys, so instagram.com/constructor/<code> stored the stringified Object
    // constructor as the embed path.
    const at = segs.findIndex((sg) => Object.hasOwn(IG_TYPES, sg.toLowerCase()));
    if (at === -1) return null;
    const type = IG_TYPES[segs[at].toLowerCase()];
    const code = segs[at + 1];
    if (!code || !IG_CODE_RE.test(code)) return null;
    return { provider: 'instagram', embed_ref: `${type}/${code}`, vertical: type !== 'p', start_s: 0, url: u.href };
  }

  return null;
}

// Rebuilds the embed URL from the stored (already-validated) pair. The player is
// only ever created after the viewer clicks, so nothing here is requested on load.
function buildEmbedUrl(v) {
  if (v.provider === 'youtube') {
    // youtube-nocookie keeps Google from setting tracking cookies for viewers
    // who do press play.
    const qs = new URLSearchParams({ autoplay: '1', rel: '0', playsinline: '1' });
    if (v.start_s > 0) qs.set('start', String(v.start_s));
    return `https://www.youtube-nocookie.com/embed/${v.embed_ref}?${qs}`;
  }
  if (v.provider === 'instagram') return `https://www.instagram.com/${v.embed_ref}/embed`;
  return null;
}

const PROVIDER_LABELS = { youtube: 'YouTube', instagram: 'Instagram' };

// ---- Cached video posters ----
// The placeholder cards deliberately make no third-party requests, which left
// them as blank boxes. Instead of loading YouTube's thumbnail in the viewer's
// browser (which would leak every visit to Google before any consent), the
// SERVER fetches it once per video and serves it from uploads/ like any other
// image — viewers still touch YouTube only when they press play. The filename
// is derived from the video identity, so rows never need a poster column and
// backup/restore carries the file with no special case. Instagram publishes no
// tokenless thumbnail endpoint, so IG cards keep the placeholder.
function vidThumbName(provider, embedRef) {
  const key = crypto.createHash('sha256').update(`${provider}:${embedRef}`).digest('hex').slice(0, 24);
  return `vidthumb-${key}.jpg`;
}

function vidThumbSource(provider, embedRef) {
  // hqdefault exists for every YouTube video (maxresdefault does not).
  if (provider === 'youtube') return `https://i.ytimg.com/vi/${embedRef}/hqdefault.jpg`;
  return null;
}

// Failures are remembered for the life of the process so a dead network isn't
// re-probed on every render (a restart naturally retries). Successes are NOT —
// the file on disk is the record, so a poster that goes missing is re-fetched.
const vidThumbFailed = new Set();
async function fetchVidThumb(provider, embedRef) {
  const src = vidThumbSource(provider, embedRef);
  if (!src) return false;
  const name = vidThumbName(provider, embedRef);
  const dest = uploadPath(name);
  if (fs.existsSync(dest)) return true;
  if (vidThumbFailed.has(name)) return false;
  try {
    const res = await fetch(src, { signal: AbortSignal.timeout(5000), redirect: 'follow' });
    if (!res.ok || !String(res.headers.get('content-type') || '').startsWith('image/')) { vidThumbFailed.add(name); return false; }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 2 * 1024 * 1024) { vidThumbFailed.add(name); return false; }
    fs.writeFileSync(dest, buf);
    return true;
  } catch (e) {
    vidThumbFailed.add(name);
    console.warn(`video poster fetch failed (${provider} ${embedRef}):`, e.message);
    return false;
  }
}

// The video's real title, for cards where the owner didn't type one. Same
// server-side single-fetch pattern as the posters: YouTube's oEmbed endpoint
// needs no API key, and Instagram's requires an access token, so IG cards
// keep their generic label.
async function fetchVideoTitle(provider, embedRef) {
  if (provider !== 'youtube') return '';
  try {
    const watch = encodeURIComponent(`https://www.youtube.com/watch?v=${embedRef}`);
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${watch}`,
      { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return '';
    const meta = await res.json();
    return String(meta?.title || '').trim().slice(0, 200);
  } catch {
    return '';
  }
}

// Fills in titles for videos saved without one (rows that predate this
// feature, or oEmbed being unreachable at add time). The parent gets a
// rev-only bump — same as the sync photo-bytes path — so other devices
// re-pull the row without this looking like a user edit.
async function backfillVideoTitles() {
  const rows = db.prepare(
    "SELECT id, yoyo_id, provider, embed_ref FROM videos WHERE provider = 'youtube' AND (title IS NULL OR title = '')"
  ).all();
  let filled = 0;
  for (const r of rows) {
    const title = await fetchVideoTitle(r.provider, r.embed_ref);
    if (!title) continue;
    db.transaction(() => {
      db.prepare('UPDATE videos SET title = ? WHERE id = ?').run(title, r.id);
      db.prepare('UPDATE yoyos SET rev = ? WHERE id = ?').run(nextRev(), r.yoyo_id);
    })();
    filled++;
  }
  if (filled) console.log(`video titles: filled ${filled} from oEmbed`);
}

// Self-heal: videos that predate the cache (or arrived while offline) get
// their poster fetched in the background the first time something renders
// them; the page that triggered it just shows the placeholder once.
function queueVidThumb(provider, embedRef) {
  fetchVidThumb(provider, embedRef).catch(() => {});
}

// Removes a deleted video's cached poster — unless another row (any yoyo)
// still shows the same video.
function cleanupVidThumbs(rows) {
  for (const v of rows) {
    const left = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE provider = ? AND embed_ref = ?')
      .get(v.provider, v.embed_ref).c;
    if (left === 0) fs.rm(uploadPath(vidThumbName(v.provider, v.embed_ref)), { force: true }, () => {});
  }
}

function videosFor(yoyoId) {
  return shapeVideos(db.prepare('SELECT * FROM videos WHERE yoyo_id = ? ORDER BY sort_order, id').all(yoyoId));
}
// Turns `videos` rows into what the API returns.
function shapeVideos(rows) {
  return rows
    .map((v) => ({
      id: v.id,
      uuid: v.uuid,
      provider: v.provider,
      providerLabel: PROVIDER_LABELS[v.provider] || v.provider,
      title: v.title,
      url: v.url,
      embedUrl: buildEmbedUrl(v),
      posterUrl: (() => {
        const name = vidThumbName(v.provider, v.embed_ref);
        if (fs.existsSync(uploadPath(name))) return `/uploads/${name}`;
        queueVidThumb(v.provider, v.embed_ref);
        return null;
      })(),
      vertical: !!v.vertical,
      start_s: v.start_s,
    }))
    .filter((v) => v.embedUrl) // a row whose provider we no longer build for
    .filter((v) => /^https?:\/\//i.test(v.url || ''));
}

// Folds the one-row-per-file photo table into one entry per gallery item: a
// spin's N frame rows become a single entry carrying a `frames` array.
//
// Every entry's `url` and `thumbUrl` point at a STILL image regardless of kind
// (a video's poster, a spin's first frame). That invariant is what lets the
// grid, table, For Sale, Arrivals and Insights views keep rendering plain
// <img> tags with no idea that video or spins exist — only the detail hero and
// lightbox read `kind` and reach for `videoUrl` / `frames`.
function collapseMedia(rows) {
  const out = [];
  const spinIndex = new Map(); // group_uuid -> position in `out`
  for (const p of rows) {
    const full = `/uploads/${p.filename}`;
    if (p.kind === 'spin' && p.group_uuid) {
      const at = spinIndex.get(p.group_uuid);
      if (at != null) { out[at].frames.push(full); continue; }
      spinIndex.set(p.group_uuid, out.length);
      out.push({
        id: p.id, uuid: p.uuid, kind: 'spin', group: p.group_uuid,
        url: full, thumbUrl: `/uploads/${thumbName(p.filename)}`, frames: [full],
      });
      continue;
    }
    if (p.kind === 'video') {
      // A locally-uploaded video always has its poster (the browser extracted
      // it before upload); one that arrived via sync may not have received the
      // poster bytes yet. Serve a bundled placeholder still until it exists —
      // a missing file here used to mean a permanent 404 tile.
      const poster = posterName(p.filename);
      const hasPoster = fs.existsSync(path.join(UPLOAD_DIR, poster));
      out.push({
        id: p.id, uuid: p.uuid, kind: 'video',
        url: hasPoster ? `/uploads/${poster}` : VIDEO_PENDING_STILL,
        thumbUrl: hasPoster ? `/uploads/${thumbName(poster)}` : VIDEO_PENDING_STILL,
        videoUrl: full,
      });
      continue;
    }
    out.push({ id: p.id, uuid: p.uuid, kind: 'photo', url: full, thumbUrl: `/uploads/${thumbName(p.filename)}` });
  }
  return out;
}

// Expands a raw `yoyos` row into the shape the API/client expects: attaches
// its photos (in sort order, as URLs), parses the `custom` JSON blob back into
// an object, and adds the computed `percent_off`.
function decorate(yoyo) {
  const photos = db
    .prepare('SELECT id, uuid, filename, kind, group_uuid FROM photos WHERE yoyo_id = ? ORDER BY sort_order, id')
    .all(yoyo.id);
  return decorateWith(yoyo, photos, videosFor(yoyo.id));
}

// decorate() for a whole list, with one photo query and one video query in
// total rather than two per yoyo.
function decorateAll(yoyos) {
  const byYoyo = (rows) => {
    const groups = new Map();
    for (const r of rows) {
      const group = groups.get(r.yoyo_id);
      if (group) group.push(r); else groups.set(r.yoyo_id, [r]);
    }
    return groups;
  };
  const photos = byYoyo(db.prepare('SELECT id, uuid, filename, kind, group_uuid, yoyo_id FROM photos ORDER BY sort_order, id').all());
  const videos = byYoyo(db.prepare('SELECT * FROM videos ORDER BY sort_order, id').all());
  return yoyos.map((y) => decorateWith(y, photos.get(y.id) || [], shapeVideos(videos.get(y.id) || [])));
}

function decorateWith(yoyo, photoRows, videos) {
  // A spin's frames collapse into one gallery entry; a video carries its poster.
  const photos = collapseMedia(photoRows.filter((p) => isSafePhotoName(p.filename)));
  let custom = {};
  try { custom = JSON.parse(yoyo.custom || '{}'); } catch { /* ignore bad JSON */ }
  return { ...yoyo, custom, percent_off: percentOff(yoyo), photos, videos };
}

// ---- Custom fields ----
const FIELD_TYPES = ['text', 'number', 'select', 'boolean'];
const RESERVED_KEYS = new Set([...TEXT_FIELDS, ...NUMBER_FIELDS, ...BOOL_FIELDS,
  'id', 'uuid', 'custom', 'created_at', 'updated_at', 'deleted_at', 'rev', 'percent_off', 'photos']);

// All custom field definitions, in display order, with `options` parsed from
// its stored JSON string into a real array.
function loadFieldDefs() {
  return db.prepare('SELECT * FROM field_defs ORDER BY sort_order, id').all()
    .map((d) => ({ ...d, options: JSON.parse(d.options || '[]') }));
}

// Turns a user-typed label ("Wax Finish?") into a safe column-ish key
// ("wax_finish") for storing inside the `custom` JSON blob.
function slugify(label) {
  // Bound the input first so a pathologically long label can't cause a
  // super-linear regex, then collapse non-alphanumerics and trim underscores
  // with a plain loop (no backtracking-prone anchored regex).
  const s = String(label).slice(0, 80).toLowerCase().replace(/[^a-z0-9]+/g, '_');
  let a = 0, b = s.length;
  while (a < b && s[a] === '_') a++;
  while (b > a && s[b - 1] === '_') b--;
  return s.slice(a, b).slice(0, 40) || 'field';
}

// Disambiguates a slugified key against both the built-in columns and any
// existing custom-field keys, appending _2, _3, ... until it's free.
function uniqueKey(base) {
  const taken = new Set(db.prepare('SELECT key FROM field_defs').all().map((r) => r.key));
  let key = base, n = 2;
  while (RESERVED_KEYS.has(key) || taken.has(key)) key = `${base}_${n++}`;
  return key;
}

// Sanitize a { key: value } object against the current field definitions. An
// import or sync batch loads `defs` once and passes them in for every row.
function sanitizeCustom(input, defs = loadFieldDefs()) {
  const src = (input && typeof input === 'object') ? input : {};
  const out = {};
  for (const d of defs) {
    const v = src[d.key];
    if (v === undefined || v === null || v === '') continue;
    if (d.type === 'number') { const n = toNumber(v); if (n != null) out[d.key] = n; }
    else if (d.type === 'boolean') { if (toBool(v)) out[d.key] = true; }
    else if (d.type === 'select') { const s = String(v).trim(); if (s) out[d.key] = s; } // new values allowed (see growSelectOptions)
    else out[d.key] = String(v).trim();
  }
  return out;
}

// When a yoyo is saved with a new choice value, remember it as a dropdown option.
// `defs` is kept up to date too: a later row in the same batch that adds another
// choice must build on this one, not overwrite it.
function growSelectOptions(customObj, defs = loadFieldDefs()) {
  for (const d of defs) {
    if (d.type !== 'select') continue;
    const v = customObj[d.key];
    if (v && !d.options.includes(v)) {
      d.options = [...d.options, v];
      db.prepare('UPDATE field_defs SET options = ? WHERE id = ?').run(JSON.stringify(d.options), d.id);
    }
  }
}

// What a visitor (anyone who isn't the owner) may see. This is a list of what
// IS public, not of what isn't, so a column added later stays private until
// it's deliberately added here. Decided for 1.2.1: Sold items and custom fields
// are never public.
const PUBLIC_KEYS = [
  'id', 'brand', 'model', 'color', 'body_material', 'composition', 'condition',
  'weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'bearing_size', 'response_type',
  'finish', 'shape', 'edition', 'serial_number', 'signature', 'description', 'release_date',
  'favorite', 'retired', 'photos', 'videos',
];
const LISTED_STATUSES = new Set(['For Sale', 'For Trade', 'For Sale or Trade']);
const isSoldRow = (y) => String(y.sale_status || '').trim().toLowerCase() === 'sold';
// Wishlist yoyos are private unless the owner shares them (Settings).
const wishlistIsPublic = () => db.prepare("SELECT value FROM settings WHERE key = 'public_wishlist'").get()?.value === '1';
const isPublicRow = (y, sharedWishlist = wishlistIsPublic()) => !isSoldRow(y) && (!y.wishlist || sharedWishlist);
function publicSafe(y, editable) {
  if (editable) return y;
  const out = {};
  for (const k of PUBLIC_KEYS) if (k in y) out[k] = y[k];
  out.custom = {};
  if (y.wishlist) out.wishlist = 1; // so the page can keep it apart from the collection
  // The asking price is public only while the yoyo is actually listed.
  if (LISTED_STATUSES.has(y.sale_status)) { out.sale_status = y.sale_status; out.sale_price = y.sale_price; }
  else out.sale_status = '';
  return out;
}

// ---- API: yoyos ----

app.get('/api/yoyos', (req, res) => {
  const editable = isOwner(req);
  const sharedWishlist = wishlistIsPublic();
  const rows = db.prepare('SELECT * FROM yoyos WHERE deleted_at IS NULL ORDER BY brand, model, color').all()
    .filter((r) => editable || isPublicRow(r, sharedWishlist));
  res.json(decorateAll(rows).map((y) => publicSafe(y, editable)));
});

// ---- API: recently deleted ----
// Deleting a yoyo only sets deleted_at: its fields, photos, videos and files
// stay until it is restored or deleted forever. Deleting forever blanks the row
// but keeps it (uuid, deleted_at), so devices that sync still learn it is gone.
// A blanked row, or one that only ever recorded a deletion, isn't in the trash.
const isBlankRecord = (y) => TEXT_FIELDS.every((f) => !y[f]) && NUMBER_FIELDS.every((f) => y[f] == null)
  && (y.custom || '{}') === '{}';
const hasPhotoRows = (id) => !!db.prepare('SELECT 1 FROM photos WHERE yoyo_id = ?').get(id);
function trashedRows() {
  return db.prepare('SELECT * FROM yoyos WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC').all()
    .filter((y) => !isBlankRecord(y) || hasPhotoRows(y.id));
}
const trashedRow = (id) => trashedRows().find((y) => String(y.id) === String(id));

// True for a photo or thumbnail that only a deleted yoyo still uses.
function isTrashedPhoto(name) {
  const rows = db.prepare(`SELECT p.filename FROM yoyos y JOIN photos p ON p.yoyo_id = y.id WHERE y.deleted_at IS NOT NULL`).all();
  const hit = rows.find((p) => p.filename === name || thumbName(p.filename) === name);
  return !!hit && !photoInUse(hit.filename);
}
const photoInUse = (filename) => !!db.prepare(
  'SELECT 1 FROM photos p JOIN yoyos y ON y.id = p.yoyo_id WHERE p.filename = ? AND y.deleted_at IS NULL').get(filename);

// A timestamp that beats the row's current one. Sync keeps the strictly newer
// copy, so a change made within the same second as the last must still be later.
function laterThan(previous) {
  const next = new Date(Date.parse(`${String(previous).replace(' ', 'T')}Z`) + 1000);
  const now = nowSql();
  const bumped = Number.isNaN(next.getTime()) ? now : next.toISOString().slice(0, 19).replace('T', ' ');
  return bumped > now ? bumped : now;
}

const BLANK_SQL = [...TEXT_FIELDS.map((f) => `${f} = ''`), ...NUMBER_FIELDS.map((f) => `${f} = NULL`),
  ...BOOL_FIELDS.map((f) => `${f} = 0`), "custom = '{}'", 'sale_listed_at = NULL'].join(', ');
// Deletes trashed yoyos forever. Call inside a transaction; once it commits,
// pass the result to removePurgedFiles().
function purgeRows(rows) {
  const purged = { photos: [], videos: [] };
  for (const y of rows) {
    purged.photos.push(...db.prepare('SELECT filename, kind FROM photos WHERE yoyo_id = ?').all(y.id));
    purged.videos.push(...db.prepare('SELECT provider, embed_ref FROM videos WHERE yoyo_id = ?').all(y.id));
    db.prepare('DELETE FROM photos WHERE yoyo_id = ?').run(y.id);
    db.prepare('DELETE FROM videos WHERE yoyo_id = ?').run(y.id);
    db.prepare('DELETE FROM case_items WHERE yoyo_uuid = ?').run(String(y.uuid).toLowerCase());
    // Like the yoyo itself, its log stays as blank tombstones, for the sync feed.
    for (const e of db.prepare('SELECT uuid, updated_at FROM yoyo_events WHERE yoyo_uuid = ?').all(eventKey(y.uuid))) {
      const at = laterThan(e.updated_at);
      db.prepare(`UPDATE yoyo_events SET note = '', data = '{}', deleted_at = COALESCE(deleted_at, ?), updated_at = ?, rev = ? WHERE uuid = ?`)
        .run(at, at, nextRev(), e.uuid);
    }
    db.prepare(`UPDATE yoyos SET ${BLANK_SQL}, updated_at = ?, rev = ? WHERE id = ?`).run(laterThan(y.updated_at), nextRev(), y.id);
  }
  return purged;
}
function removePurgedFiles({ photos, videos }) {
  removePhotoFiles(photos.filter((p) => !photoInUse(p.filename)));
  cleanupVidThumbs(videos);
}

app.get('/api/yoyos/trash', (req, res) => {
  if (!isOwner(req)) return res.status(LOGIN_ENABLED ? 401 : 403).json({ error: 'Log in to see deleted yoyos.' });
  res.json(decorateAll(trashedRows()));
});

app.post('/api/yoyos/:id/restore', (req, res) => {
  const row = trashedRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'That yoyo is no longer in Recently deleted.' });
  db.transaction(() => {
    db.prepare('UPDATE yoyos SET deleted_at = NULL, updated_at = ?, rev = ? WHERE id = ?').run(laterThan(row.updated_at), nextRev(), row.id);
  })();
  res.json(decorate(db.prepare('SELECT * FROM yoyos WHERE id = ?').get(row.id)));
});

// Delete forever: everything in the trash, or one yoyo from it.
app.delete(['/api/yoyos/trash', '/api/yoyos/trash/:id'], (req, res) => {
  const rows = req.params.id === undefined ? trashedRows() : [trashedRow(req.params.id)].filter(Boolean);
  if (req.params.id !== undefined && !rows.length) return res.status(404).json({ error: 'That yoyo is no longer in Recently deleted.' });
  let purged;
  db.transaction(() => { purged = purgeRows(rows); })();
  removePurgedFiles(purged);
  res.json({ ok: true, deleted: rows.length });
});

app.get('/api/yoyos/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!row || (!isOwner(req) && !isPublicRow(row))) return res.status(404).json({ error: 'Not found' });
  res.json(publicSafe(decorate(row), isOwner(req)));
});

const WRITE_COLS_C = [...WRITE_COLS, 'custom'];
// Columns written when creating a row. `uuid` is server-generated here (not part
// of the client-writable set) so every yoyo gets a stable cross-device id.
// `rev` marks the row's position in the sync change feed (see db.js nextRev).
// `sale_listed_at` is likewise server-managed (see below) rather than client-writable.
const INSERT_COLS = [...WRITE_COLS_C, 'uuid', 'rev', 'sale_listed_at'];
const INSERT_SQL = `INSERT INTO yoyos (${INSERT_COLS.join(', ')}) VALUES (${INSERT_COLS.map((c) => `@${c}`).join(', ')})`;

app.post('/api/yoyos', (req, res) => {
  const y = sanitizeYoyo(req.body);
  const customObj = sanitizeCustom(req.body.custom);
  growSelectOptions(customObj);
  y.custom = JSON.stringify(customObj);
  y.uuid = crypto.randomUUID();
  y.sale_listed_at = FOR_SALE_STATUSES.has(y.sale_status) ? nowSql() : null;
  let info;
  db.transaction(() => {
    y.rev = nextRev();
    info = db.prepare(INSERT_SQL).run(y);
  })();
  const row = db.prepare('SELECT * FROM yoyos WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json(decorate(row));
});

// Updates only the fields the request includes. A field left out is kept as it
// is; to clear one, send it empty. Custom fields merge the same way: a key
// sent empty (or false) is removed, a key left out is kept. The web form sends
// every field, so for it this is the same as a full replace.
app.put('/api/yoyos/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const y = sanitizeYoyo(body);
  const present = WRITE_COLS.filter((c) => Object.hasOwn(body, c));
  const params = { id: existing.id };
  for (const c of present) params[c] = y[c];

  // Wishlist and owned exclude each other, and the newer of the two wins:
  // putting a yoyo on the wishlist takes it out of hand and off sale, and
  // getting (or listing) a wishlist yoyo takes it off the wishlist.
  const set = (c, v) => { y[c] = params[c] = v; if (!present.includes(c)) present.push(c); };
  const wantsWishlist = Object.hasOwn(body, 'wishlist') ? toBool(body.wishlist) : !!existing.wishlist;
  if (wantsWishlist && !existing.wishlist) { set('wishlist', 1); set('in_hand', 0); set('sale_status', ''); }
  else if (wantsWishlist) set('wishlist', isOwnedState({ ...existing, ...params }) ? 0 : 1);

  const assign = present.map((c) => `${c} = @${c}`);
  if (body.custom && typeof body.custom === 'object' && !Array.isArray(body.custom)) {
    let merged = {};
    try { merged = JSON.parse(existing.custom || '{}'); } catch { /* start clean */ }
    const incoming = sanitizeCustom(body.custom);
    for (const k of Object.keys(body.custom)) if (!Object.hasOwn(incoming, k)) delete merged[k];
    Object.assign(merged, incoming);
    growSelectOptions(incoming);
    params.custom = JSON.stringify(merged);
    assign.push('custom = @custom');
  }

  // Stamp sale_listed_at the moment a yoyo first goes live (wasn't for-sale,
  // now is); clear it on unlisting; otherwise leave it alone — this is what
  // lets the seller tools sort/flag by "days listed" without the client
  // needing to know or send this timestamp at all.
  const status = present.includes('sale_status') ? y.sale_status : existing.sale_status;
  const wasListed = FOR_SALE_STATUSES.has(existing.sale_status);
  const nowListed = FOR_SALE_STATUSES.has(status);
  params.sale_listed_at = nowListed
    ? (wasListed ? existing.sale_listed_at : nowSql())
    : (status === '' ? null : existing.sale_listed_at);
  assign.push('sale_listed_at = @sale_listed_at');

  // Nothing actually different? Then nothing changes: bumping updated_at here
  // would make this copy "newer" and beat a real edit a device syncs next.
  const same = (a, b) => (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));
  const customSame = () => {
    try { return JSON.stringify(JSON.parse(existing.custom || '{}')) === params.custom; } catch { return false; }
  };
  const changed = present.some((c) => !same(params[c], existing[c]))
    || (params.custom !== undefined && !customSame())
    || !same(params.sale_listed_at, existing.sale_listed_at);
  if (!changed) return res.json(decorate(existing));

  db.transaction(() => {
    params.rev = nextRev();
    db.prepare(`UPDATE yoyos SET ${assign.join(', ')}, updated_at = datetime('now'), rev = @rev WHERE id = @id`).run(params);
  })();
  const row = db.prepare('SELECT * FROM yoyos WHERE id = ?').get(existing.id);
  res.json(decorate(row));
});

app.delete('/api/yoyos/:id', (req, res) => {
  // Only a live yoyo can be deleted; a soft-deleted one is already gone.
  const existing = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  // Keep the yoyo row as a tombstone (deleted_at set) so the deletion propagates
  // to other devices on sync, rather than re-appearing from a device that still
  // has it. Its photos and videos stay too, so it can be restored from the trash.
  db.transaction(() => {
    db.prepare("UPDATE yoyos SET deleted_at = datetime('now'), updated_at = datetime('now'), rev = ? WHERE id = ?")
      .run(nextRev(), existing.id);
  })();
  res.json({ ok: true });
});

// Removes photo files and their thumbnails. Call only after the database
// change that dropped their rows has committed.
function removePhotoFiles(photos) {
  // mediaFilesFor: the file, its thumbnail, and for a video its poster too.
  for (const p of photos) {
    for (const name of mediaFilesFor(p)) fs.rm(uploadPath(name), { force: true }, () => {});
  }
}

// ---- API: photos ----

// Photo changes ride the parent yoyo through sync (its photo manifest), so
// every photo mutation must look like an edit to the parent: bump updated_at
// and give the row a fresh change-feed position.
function touchYoyo(id) {
  db.prepare("UPDATE yoyos SET updated_at = datetime('now'), rev = ? WHERE id = ?").run(nextRev(), id);
}

app.post('/api/yoyos/:id/photos', upload.array('photos', 12), async (req, res) => {
  const yoyo = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) {
    // The upload is already on disk by now, and no row will ever point at it.
    for (const f of req.files || []) fs.rmSync(uploadPath(f.filename), { force: true });
    return res.status(404).json({ error: 'Not found' });
  }

  const maxRow = db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM photos WHERE yoyo_id = ?')
    .get(req.params.id);
  let order = maxRow.m + 1;

  const insert = db.prepare(
    'INSERT INTO photos (yoyo_id, uuid, filename, sort_order) VALUES (?, ?, ?, ?)'
  );
  const files = req.files || [];
  const tx = db.transaction((fs2) => {
    for (const file of fs2) insert.run(req.params.id, crypto.randomUUID(), file.filename, order++);
    touchYoyo(req.params.id);
  });
  tx(files);

  // Build a small thumbnail for each upload so the grid never serves the full image.
  await Promise.all(files.map((f) => makeThumb(f.filename).catch((e) => console.error('thumb error:', e.message))));

  res.status(201).json(decorate(db.prepare('SELECT * FROM yoyos WHERE id = ?').get(req.params.id)));
});

// Identifies an image by its magic bytes rather than its name. Inside a zip the
// entry name is attacker-controlled, so an extension there proves nothing about
// the contents — this is what decides whether a member is stored at all, and
// what extension it gets.
function sniffImageExt(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  const gif = buf.subarray(0, 6).toString('latin1');
  if (gif === 'GIF87a' || gif === 'GIF89a') return '.gif';
  return null;
}

// Unpacks a zip of spin frames into UPLOAD_DIR and returns them in frame order,
// shaped like multer's file objects so the caller can't tell the two paths apart.
// Streams through unzip.js, the same reader restore uses, so only one frame is
// ever in flight and the archive is never held in memory.
//
// Nothing from inside the archive reaches the filesystem: names are generated,
// entry paths are ignored entirely (so a `../../etc/passwd` member is just
// another image), and members are identified by magic bytes.
async function extractSpinArchive(zipPath) {
  let entries;
  try { entries = listEntries(zipPath); }
  catch { throw new Error('That file is not a readable .zip.'); }

  const members = entries
    .filter((e) => !e.isDirectory)
    // Skip the metadata folders macOS adds when you right-click → Compress, and
    // any dotfile — otherwise ._spin_01.jpg doubles every frame.
    .filter((e) => !e.name.split('/').some((seg) => seg === '__MACOSX' || seg.startsWith('.')))
    .sort((a, b) => path.basename(a.name).localeCompare(path.basename(b.name), undefined, { numeric: true, sensitivity: 'base' }));

  if (members.length > MAX_SPIN_FRAMES) {
    throw new Error(`That archive holds ${members.length} files — the limit is ${MAX_SPIN_FRAMES} frames.`);
  }
  // Check the declared sizes before writing anything, so a zip bomb is refused
  // rather than half-extracted. extractEntry's maxBytes then holds each frame to
  // the size it declared, so a member that lies about it can't get past this.
  let declared = 0;
  for (const e of members) {
    if (e.size > MAX_SPIN_FRAME_BYTES) throw new Error('A frame in that archive is larger than 5 MB.');
    declared += e.size;
  }
  if (declared > MAX_SPIN_ARCHIVE_BYTES) {
    throw new Error(`That archive expands to more than ${Math.round(MAX_SPIN_ARCHIVE_BYTES / 1048576)} MB.`);
  }

  const written = [];
  let part = null;
  try {
    for (const e of members) {
      // Inflate under a neutral name, then sniff the bytes to decide whether it
      // becomes a frame (renamed with its real extension) or is dropped.
      part = path.join(UPLOAD_DIR, tempName('.part'));
      try { await extractEntry(zipPath, e, part, { maxBytes: e.size }); }
      catch { throw new Error('A frame in that archive could not be unpacked.'); }
      const head = Buffer.alloc(12);
      const fd = fs.openSync(part, 'r');
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      const ext = sniffImageExt(head);
      if (!ext) { fs.rmSync(part, { force: true }); part = null; continue; } // not an image — a stray readme, say
      const filename = tempName(ext);
      fs.renameSync(part, path.join(UPLOAD_DIR, filename));
      part = null;
      written.push({ filename, originalname: path.basename(e.name) });
    }
  } catch (err) {
    // Don't leave a partial sequence behind if one member fails to inflate.
    if (part) fs.rmSync(part, { force: true });
    for (const f of written) fs.rmSync(path.join(UPLOAD_DIR, f.filename), { force: true });
    throw err;
  }
  return written;
}

// Shared tail of both spin endpoints: sort the frames, insert them as one
// group, thumbnail the lead frame. The client sorts frames by filename before
// sending, but sort again here so a client that doesn't (or a browser that
// reorders multipart parts) still gets a spin that rotates smoothly rather
// than shuffling.
async function saveSpinFrames(req, res, files) {
  files.sort((a, b) => a.originalname.localeCompare(b.originalname, undefined, { numeric: true, sensitivity: 'base' }));

  const group = crypto.randomUUID();
  const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM photos WHERE yoyo_id = ?').get(req.params.id);
  let order = maxRow.m + 1;
  const insert = db.prepare(
    'INSERT INTO photos (yoyo_id, uuid, filename, kind, group_uuid, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
  );
  db.transaction((frames) => {
    for (const f of frames) insert.run(req.params.id, crypto.randomUUID(), f.filename, 'spin', group, order++);
    touchYoyo(req.params.id);
  })(files);

  // Only the first frame needs a thumbnail — it's the still every list view
  // draws. Thumbnailing the rest would write dozens of images nothing requests.
  await makeThumb(files[0].filename).catch((e) => console.error('thumb error:', e.message));

  res.status(201).json(decorate(db.prepare('SELECT * FROM yoyos WHERE id = ?').get(req.params.id)));
}

// Uploads a 360 spin as loose, already-extracted frames.
app.post('/api/yoyos/:id/spin', uploadSpinFrames.array('frames', MAX_SPIN_FRAMES), async (req, res) => {
  const files = req.files || [];
  const discard = () => files.forEach((f) => fs.rm(path.join(UPLOAD_DIR, f.filename), { force: true }, () => {}));

  const yoyo = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) { discard(); return res.status(404).json({ error: 'Not found' }); }
  if (files.length < 2) { discard(); return res.status(400).json({ error: 'A 360 spin needs at least 2 frames.' }); }

  await saveSpinFrames(req, res, files);
});

// Uploads a 360 spin as one .zip of the frame sequence — the same spin as the
// route above, just delivered in a single file and unpacked here.
app.post('/api/yoyos/:id/spin-archive', uploadSpinArchive.single('archive'), async (req, res) => {
  const archive = req.file;
  // The zip and any frames we refuse are removed synchronously, before the
  // response goes out: a client that lists uploads/ the moment it gets a 400
  // (the tests do) must not catch a rejected file still on disk.
  const dropArchive = () => { if (archive) fs.rmSync(path.join(UPLOAD_DIR, archive.filename), { force: true }); };

  const yoyo = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) { dropArchive(); return res.status(404).json({ error: 'Not found' }); }
  if (!archive) return res.status(400).json({ error: 'No archive uploaded.' });

  let files;
  try {
    files = await extractSpinArchive(path.join(UPLOAD_DIR, archive.filename));
  } catch (err) {
    dropArchive();
    return res.status(400).json({ error: err.message });
  }
  dropArchive();

  if (files.length < 2) {
    files.forEach((f) => fs.rmSync(path.join(UPLOAD_DIR, f.filename), { force: true }));
    return res.status(400).json({ error: 'That archive held fewer than 2 images — a 360 spin needs a frame sequence.' });
  }

  await saveSpinFrames(req, res, files);
});

// Uploads a looped video plus the poster frame the browser extracted from it.
// The poster is mandatory: without it every list view would have to load the
// video itself just to draw a tile.
app.post('/api/yoyos/:id/video',
  uploadVideo.fields([{ name: 'video', maxCount: 1 }, { name: 'poster', maxCount: 1 }]),
  async (req, res) => {
    const video = req.files?.video?.[0];
    const poster = req.files?.poster?.[0];
    const discard = () => [video, poster].forEach((f) => {
      if (f) fs.rm(path.join(UPLOAD_DIR, f.filename), { force: true }, () => {});
    });

    const yoyo = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!yoyo) { discard(); return res.status(404).json({ error: 'Not found' }); }
    if (!video) { discard(); return res.status(400).json({ error: 'No video uploaded.' }); }
    if (!poster) { discard(); return res.status(400).json({ error: 'Could not read a poster frame from that video.' }); }

    // Park the poster at the name derived from the video, so the pairing
    // survives in the filesystem alone (backup/restore copies files by basename).
    const posterFile = posterName(video.filename);
    fs.renameSync(path.join(UPLOAD_DIR, poster.filename), path.join(UPLOAD_DIR, posterFile));

    const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM photos WHERE yoyo_id = ?').get(req.params.id);
    db.transaction(() => {
      db.prepare('INSERT INTO photos (yoyo_id, uuid, filename, kind, sort_order) VALUES (?, ?, ?, ?, ?)')
        .run(req.params.id, crypto.randomUUID(), video.filename, 'video', maxRow.m + 1);
      touchYoyo(req.params.id);
    })();

    await makeThumb(posterFile).catch((e) => console.error('thumb error:', e.message));

    res.status(201).json(decorate(db.prepare('SELECT * FROM yoyos WHERE id = ?').get(req.params.id)));
  });

// The still image that stands in for a media row in list views: the file
// itself for a photo or spin frame, the extracted poster for a video. Every
// surface that needs "the still for this row" goes through here so they can't
// diverge (collapseMedia, /api/photos/optimize, and the sync change feed each
// used to derive it independently — the feed's copy was wrong for videos).
// Served for a synced video whose poster bytes haven't arrived yet (see
// collapseMedia). A static asset, so it caches like any other file.
const VIDEO_PENDING_STILL = '/video-pending.svg';

function stillNameFor(row) {
  return row.kind === 'video' ? posterName(row.filename) : row.filename;
}

// Every file a photo row owns: the media itself, its thumbnail, and (for
// video) the poster still and the poster's thumbnail.
function mediaFilesFor(row) {
  const names = [row.filename, thumbName(row.filename)];
  if (row.kind === 'video') {
    const poster = posterName(row.filename);
    names.push(poster, thumbName(poster));
  }
  return names;
}

app.delete('/api/photos/:photoId', (req, res) => {
  const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(req.params.photoId);
  if (!photo) return res.status(404).json({ error: 'Not found' });
  // A spin is one gallery item, so deleting it deletes the whole sequence —
  // removing a single frame would leave a rotation that jumps.
  const rows = photo.kind === 'spin' && photo.group_uuid
    ? db.prepare('SELECT * FROM photos WHERE group_uuid = ? AND yoyo_id = ?').all(photo.group_uuid, photo.yoyo_id)
    : [photo];
  const del = db.prepare('DELETE FROM photos WHERE id = ?');
  db.transaction(() => {
    for (const r of rows) del.run(r.id);
    touchYoyo(photo.yoyo_id);
  })();
  removePhotoFiles(rows);
  res.json({ ok: true });
});

// One-time backfill: generate thumbnails for existing photos (idempotent).
app.post('/api/photos/optimize', async (req, res) => {
  if (!sharp) return res.status(503).json({ error: 'Image processing (sharp) is not installed on this server.' });
  const rows = db.prepare('SELECT filename, kind, group_uuid FROM photos ORDER BY sort_order, id').all();
  let processed = 0, skipped = 0, failed = 0;
  const seenSpin = new Set();
  for (const r of rows) {
    // Only a spin's lead frame is ever drawn as a still; thumbnailing the rest
    // would write dozens of images nothing requests.
    if (r.kind === 'spin' && r.group_uuid) {
      if (seenSpin.has(r.group_uuid)) { skipped++; continue; }
      seenSpin.add(r.group_uuid);
    }
    // sharp can't decode video, so a video row's still is its poster frame.
    const src = stillNameFor(r);
    if (!fs.existsSync(uploadPath(src))) { skipped++; continue; }
    if (fs.existsSync(uploadPath(thumbName(src)))) { skipped++; continue; }
    try { await makeThumb(src); processed++; } catch (e) { console.error('optimize:', e.message); failed++; }
  }
  res.json({ total: rows.length, processed, skipped, failed });
});

// Reorder a yoyo's photos (first = cover). Body: { ids: [photoId, ...] }.
app.put('/api/yoyos/:id/photos/order', (req, res) => {
  const yoyo = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) return res.status(404).json({ error: 'Not found' });
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n) => Number.isFinite(n)) : [];
  const upd = db.prepare('UPDATE photos SET sort_order = ? WHERE id = ? AND yoyo_id = ?');
  // The client reorders gallery items, but sort_order lives on files. Each id
  // is a spin's first frame or a standalone photo/video, so expand it back into
  // its rows and hand out a contiguous block — that keeps a spin's frames
  // adjacent and in sequence no matter where the spin lands in the gallery.
  const rowsFor = (pid) => {
    const row = db.prepare('SELECT id, kind, group_uuid FROM photos WHERE id = ? AND yoyo_id = ?').get(pid, req.params.id);
    if (!row) return [];
    if (row.kind !== 'spin' || !row.group_uuid) return [row.id];
    return db.prepare('SELECT id FROM photos WHERE group_uuid = ? AND yoyo_id = ? ORDER BY sort_order, id')
      .all(row.group_uuid, req.params.id).map((r) => r.id);
  };
  db.transaction(() => {
    let order = 0;
    for (const pid of ids) {
      for (const rowId of rowsFor(pid)) upd.run(order++, rowId, req.params.id);
    }
    touchYoyo(req.params.id);
  })();
  res.json(decorate(db.prepare('SELECT * FROM yoyos WHERE id = ?').get(req.params.id)));
});

// ---- API: external video embeds ----

app.post('/api/yoyos/:id/videos', async (req, res) => {
  const yoyo = db.prepare('SELECT id FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) return res.status(404).json({ error: 'Not found' });

  const parsed = parseVideoUrl(req.body?.url);
  if (!parsed) {
    return res.status(400).json({
      error: 'Paste a YouTube or Instagram link (youtube.com, m.youtube.com, youtu.be, or instagram.com).',
    });
  }
  let title = String(req.body?.title || '').trim().slice(0, 200);
  if (!title) title = await fetchVideoTitle(parsed.provider, parsed.embed_ref);

  const dupe = db.prepare('SELECT id FROM videos WHERE yoyo_id = ? AND provider = ? AND embed_ref = ?')
    .get(req.params.id, parsed.provider, parsed.embed_ref);
  if (dupe) return res.status(409).json({ error: 'That video is already on this yoyo.' });

  const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM videos WHERE yoyo_id = ?').get(req.params.id);
  db.transaction(() => {
    db.prepare(`INSERT INTO videos (yoyo_id, uuid, provider, embed_ref, url, title, vertical, start_s, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(req.params.id, crypto.randomUUID(), parsed.provider, parsed.embed_ref,
        parsed.url.slice(0, 2048), title, parsed.vertical ? 1 : 0, parsed.start_s, maxRow.m + 1);
    touchYoyo(req.params.id);
  })();

  // Cache the poster before responding so the card renders with it
  // immediately; a failed fetch just means the placeholder until self-heal.
  await fetchVidThumb(parsed.provider, parsed.embed_ref);

  res.status(201).json(decorate(db.prepare('SELECT * FROM yoyos WHERE id = ?').get(req.params.id)));
});

app.delete('/api/videos/:videoId', (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.videoId);
  if (!video) return res.status(404).json({ error: 'Not found' });
  db.transaction(() => {
    db.prepare('DELETE FROM videos WHERE id = ?').run(req.params.videoId);
    touchYoyo(video.yoyo_id);
  })();
  cleanupVidThumbs([video]);
  res.json({ ok: true });
});

// ---- API: events (throw log + maintenance / contest / provenance log) ----
// Dated events on a yoyo, all in yoyo_events (see schema.sql). Everything here
// is owner-only, reads included: the log is private history, like what you paid.
//
// yoyo_events.yoyo_uuid is always stored LOWERCASE, whatever case the yoyo's
// own uuid is in (the Apple apps write uppercase, the web and Android
// lowercase, and a publish can change a yoyo's spelling). Reads therefore join
// on lower(yoyos.uuid), and a yoyo's log survives its uuid changing case.
const eventKey = (yoyoUuid) => String(yoyoUuid).toLowerCase();

// Events deliberately never call touchYoyo(). Photos and videos ride the
// parent through sync, so they must look like an edit to it; events have
// their own feed, and bumping the yoyo's updated_at on every "used today" tap
// would let that tap beat a real edit made on another device.

const EVENT_COLS = 'uuid, yoyo_uuid, type, occurred_on, note, data, deleted_at, created_at, updated_at, rev';
function eventOut(r) {
  let data = {};
  try { data = JSON.parse(r.data || '{}'); } catch { /* ignore bad JSON */ }
  return { ...r, data };
}

// Parses ?type=a,b into a validated list ([] = every type), or null if any
// entry isn't a well-formed type.
function eventTypesParam(raw) {
  const types = String(raw || '').split(',').map((t) => t.trim()).filter(Boolean);
  return types.every((t) => EVENT_TYPE_RE.test(t)) ? types : null;
}

// Builds the shared WHERE for the collection-wide reads: live events on live
// yoyos, narrowed by type list and an inclusive day range. Returns null when
// a parameter is malformed (after sending the 400).
function eventFilter(req, res, { defaultType } = {}) {
  if (!isOwner(req)) { res.status(403).json({ error: 'Log in to see the event log.' }); return null; }
  const types = eventTypesParam(req.query.type ?? defaultType);
  if (!types) { res.status(400).json({ error: 'Bad event type.' }); return null; }
  const where = ['e.deleted_at IS NULL'];
  const params = [];
  if (types.length) { where.push(`e.type IN (${types.map(() => '?').join(', ')})`); params.push(...types); }
  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    const day = req.query[key];
    if (day === undefined || day === '') continue;
    if (!isDay(day)) { res.status(400).json({ error: `${key} must be YYYY-MM-DD.` }); return null; }
    where.push(`e.occurred_on ${op} ?`); params.push(day);
  }
  return {
    from: 'FROM yoyo_events e JOIN yoyos y ON lower(y.uuid) = e.yoyo_uuid AND y.deleted_at IS NULL',
    where, params,
  };
}

// Collection-wide read. Compact by default — { uuid, yoyo_uuid, type,
// occurred_on } — because a year of throws is thousands of rows and the
// client only needs the days; ?full=1 adds note, data and timestamps for the
// rare types (contests, loans) whose details are shown.
app.get('/api/events', (req, res) => {
  const f = eventFilter(req, res);
  if (!f) return;
  const cols = req.query.full ? EVENT_COLS.split(', ').map((c) => `e.${c}`).join(', ') : 'e.uuid, e.yoyo_uuid, e.type, e.occurred_on';
  const rows = db.prepare(`SELECT ${cols} ${f.from} WHERE ${f.where.join(' AND ')} ORDER BY e.occurred_on, e.created_at`).all(...f.params);
  res.json(req.query.full ? rows.map(eventOut) : rows);
});

// One row per yoyo: first and last day, and how many distinct days. Serves
// the spans longer than the client keeps raw rows for ("most thrown in 5
// years"), so its size is bounded by the collection, not by the log's age.
app.get('/api/events/summary', (req, res) => {
  const f = eventFilter(req, res, { defaultType: 'throw' });
  if (!f) return;
  res.json(db.prepare(
    `SELECT e.yoyo_uuid, MIN(e.occurred_on) AS first_on, MAX(e.occurred_on) AS last_on, COUNT(DISTINCT e.occurred_on) AS days
     ${f.from} WHERE ${f.where.join(' AND ')} GROUP BY e.yoyo_uuid`
  ).all(...f.params));
});

// Totals per year or month: `days` is yoyo-days (two yoyos on one day = 2),
// `yoyos` how many different yoyos. Collection-wide unless yoyo_uuid is given.
app.get('/api/events/histogram', (req, res) => {
  const f = eventFilter(req, res, { defaultType: 'throw' });
  if (!f) return;
  const len = req.query.bucket === 'month' ? 7 : 4; // "YYYY-MM" or "YYYY"
  if (req.query.yoyo_uuid) { f.where.push('e.yoyo_uuid = ?'); f.params.push(eventKey(req.query.yoyo_uuid)); }
  res.json(db.prepare(
    `SELECT substr(e.occurred_on, 1, ${len}) AS bucket,
            COUNT(DISTINCT e.yoyo_uuid || ':' || e.occurred_on) AS days,
            COUNT(DISTINCT e.yoyo_uuid) AS yoyos
     ${f.from} WHERE ${f.where.join(' AND ')} GROUP BY bucket ORDER BY bucket`
  ).all(...f.params));
});

// A yoyo's whole log, newest first.
app.get('/api/yoyos/:id/events', (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'Log in to see the event log.' });
  const yoyo = db.prepare('SELECT uuid FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) return res.status(404).json({ error: 'Not found' });
  const types = eventTypesParam(req.query.type);
  if (!types) return res.status(400).json({ error: 'Bad event type.' });
  const typeSql = types.length ? ` AND type IN (${types.map(() => '?').join(', ')})` : '';
  res.json(db.prepare(
    `SELECT ${EVENT_COLS} FROM yoyo_events WHERE yoyo_uuid = ? AND deleted_at IS NULL${typeSql}
     ORDER BY occurred_on DESC, created_at DESC`
  ).all(eventKey(yoyo.uuid), ...types).map(eventOut));
});

// Sets (or, with `on` undefined, flips) whether a yoyo was thrown on a day.
// The row's id is derived, so this is always an upsert of the same row:
// insert, tombstone, or revive. Call inside a transaction. Returns
// { uuid, live }.
function setThrow(yoyoUuid, day, on) {
  yoyoUuid = eventKey(yoyoUuid);
  const uuid = throwUuid(yoyoUuid, day);
  const row = db.prepare('SELECT deleted_at FROM yoyo_events WHERE uuid = ?').get(uuid);
  const isLive = !!row && !row.deleted_at;
  const live = on === undefined ? !isLive : on;
  if (live === isLive) return { uuid, live };
  const now = nowSql();
  if (!row) {
    db.prepare(`INSERT INTO yoyo_events (uuid, yoyo_uuid, type, occurred_on, created_at, updated_at, rev)
      VALUES (?, ?, 'throw', ?, ?, ?, ?)`).run(uuid, yoyoUuid, day, now, now, nextRev());
  } else {
    db.prepare('UPDATE yoyo_events SET deleted_at = ?, updated_at = ?, rev = ? WHERE uuid = ?')
      .run(live ? null : now, now, nextRev(), uuid);
  }
  return { uuid, live };
}

// Validates the user-editable parts of a non-throw event. Returns
// { error } or { note, data }.
function eventBody(body, day) {
  const data = sanitizeEventData(body?.data);
  const bad = precisionError(data, day);
  if (bad) return { error: bad };
  return { note: String(body?.note ?? '').trim().slice(0, NOTE_MAX), data };
}

// Log an event. Body: { type, occurred_on, note?, data?, ensure? }.
//   type "throw" — toggles that day on/off and returns { uuid, live }.
//     occurred_on may be any past day (people forget to log). { ensure: true }
//     only ever turns the day ON, so repeating a bulk "used today" can't
//     un-tick anything.
//   any other type — adds an event and returns it. A contest or milestone
//     also ensures that day's throw.
app.post('/api/yoyos/:id/events', (req, res) => {
  const yoyo = db.prepare('SELECT uuid FROM yoyos WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!yoyo) return res.status(404).json({ error: 'Not found' });
  const type = String(req.body?.type || '');
  if (!EVENT_TYPE_RE.test(type)) return res.status(400).json({ error: 'Bad event type.' });
  const day = req.body?.occurred_on;
  const dayErr = eventDayError(day);
  if (dayErr) return res.status(400).json({ error: dayErr });

  if (type === 'throw') {
    return res.json(db.transaction(() => setThrow(yoyo.uuid, day, req.body?.ensure ? true : undefined))());
  }
  const b = eventBody(req.body, day);
  if (b.error) return res.status(400).json({ error: b.error });
  const uuid = crypto.randomUUID();
  db.transaction(() => {
    const now = nowSql();
    db.prepare(`INSERT INTO yoyo_events (uuid, yoyo_uuid, type, occurred_on, note, data, created_at, updated_at, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(uuid, eventKey(yoyo.uuid), type, day, b.note, JSON.stringify(b.data), now, now, nextRev());
    if (THROW_IMPLYING.has(type)) setThrow(yoyo.uuid, day, true);
  })();
  res.status(201).json(eventOut(db.prepare(`SELECT ${EVENT_COLS} FROM yoyo_events WHERE uuid = ?`).get(uuid)));
});

// Edit an event: any of { type, occurred_on, note, data }; what's omitted is
// kept. A throw can't be edited, and nothing can become one — its id is
// derived from its day, so "moving" it means un-ticking one day and ticking
// another.
app.put('/api/events/:uuid', (req, res) => {
  const uuid = String(req.params.uuid).toLowerCase();
  const ev = db.prepare('SELECT * FROM yoyo_events WHERE uuid = ? AND deleted_at IS NULL').get(uuid);
  if (!ev) return res.status(404).json({ error: 'Not found' });
  const type = req.body?.type === undefined ? ev.type : String(req.body.type);
  if (!EVENT_TYPE_RE.test(type)) return res.status(400).json({ error: 'Bad event type.' });
  if (ev.type === 'throw' || type === 'throw') {
    return res.status(400).json({ error: 'A throw can’t be edited — un-tick that day and tick another instead.' });
  }
  const day = req.body?.occurred_on === undefined ? ev.occurred_on : req.body.occurred_on;
  const dayErr = eventDayError(day);
  if (dayErr) return res.status(400).json({ error: dayErr });
  const b = eventBody({
    note: req.body?.note === undefined ? ev.note : req.body.note,
    data: req.body?.data === undefined ? eventOut(ev).data : req.body.data,
  }, day);
  if (b.error) return res.status(400).json({ error: b.error });
  db.transaction(() => {
    db.prepare('UPDATE yoyo_events SET type = ?, occurred_on = ?, note = ?, data = ?, updated_at = ?, rev = ? WHERE uuid = ?')
      .run(type, day, b.note, JSON.stringify(b.data), nowSql(), nextRev(), uuid);
    // Re-dating a contest ensures the new day's throw; the old day's stays —
    // nothing says the yoyo wasn't thrown then.
    if (THROW_IMPLYING.has(type)) setThrow(ev.yoyo_uuid, day, true);
  })();
  res.json(eventOut(db.prepare(`SELECT ${EVENT_COLS} FROM yoyo_events WHERE uuid = ?`).get(uuid)));
});

// Deleting leaves a tombstone so the delete reaches other devices. Deleting a
// contest keeps the throw it implied.
app.delete('/api/events/:uuid', (req, res) => {
  const uuid = String(req.params.uuid).toLowerCase();
  const ev = db.prepare('SELECT uuid FROM yoyo_events WHERE uuid = ? AND deleted_at IS NULL').get(uuid);
  if (!ev) return res.status(404).json({ error: 'Not found' });
  db.transaction(() => {
    const now = nowSql();
    db.prepare('UPDATE yoyo_events SET deleted_at = ?, updated_at = ?, rev = ? WHERE uuid = ?').run(now, now, nextRev(), uuid);
  })();
  res.json({ ok: true });
});

// ---- API: sync (native apps) ----
// Hub-and-spoke sync: apps pull rows changed since a rev cursor (tombstones
// included), push batched uuid-keyed upserts resolved by last-writer-wins on
// updated_at, and transfer photo files incrementally. See yoyo-ios-plan.md.

const SQL_TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MANIFEST_EXTS = new Set(['jpg', 'png', 'webp', 'gif', 'mp4', 'webm']);

// Same shape as SQLite's datetime('now') so string comparisons stay valid.
function nowSql() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function currentRev() {
  return Number(db.prepare("SELECT value FROM settings WHERE key = 'sync_rev'").get().value);
}

// Accepts only well-formed "YYYY-MM-DD HH:MM:SS"; clamps timestamps more than
// 5 minutes in the future (a skewed device clock must not win conflicts forever).
function acceptTimestamp(ts, now) {
  if (!SQL_TS_RE.test(String(ts || ''))) return null;
  const max = new Date(Date.now() + 5 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  if (ts > max) { console.warn(`sync: clamped future timestamp ${ts}`); return now; }
  return ts;
}

// Sync stores custom keys as-is (the app is a first-class writer and may carry
// keys the web has no field_defs for) — shape-check only, unlike sanitizeCustom.
function sanitizeSyncCustom(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof k !== 'string' || !k || k.length > 60) continue;
    if (!['string', 'number', 'boolean'].includes(typeof v)) continue;
    out[k] = v;
    if (Object.keys(out).length >= 50) break;
  }
  return out;
}

app.get('/api/sync/changes', (req, res) => {
  // GETs bypass the write gate, and this payload includes owner-only fields.
  if (!isLoggedIn(req)) return res.status(401).json({ error: 'Please sign in to sync.' });
  const since = Math.max(0, Number(req.query.since) || 0);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));

  const rows = db.prepare('SELECT * FROM yoyos WHERE rev > ? ORDER BY rev LIMIT ?').all(since, limit);
  const photosFor = db.prepare('SELECT uuid, filename, kind, group_uuid, sort_order FROM photos WHERE yoyo_id = ? ORDER BY sort_order, id');
  const yoyos = rows.map((r) => {
    let custom = {};
    try { custom = JSON.parse(r.custom || '{}'); } catch { /* ignore bad JSON */ }
    // kind/group_uuid ride along so a client can reassemble a spin's frames into
    // one gallery item instead of showing them as N loose photos — and so the
    // manifest it pushes back doesn't flatten the spin.
    //
    // still_url is the image to RENDER for the row (a video's poster, the file
    // itself otherwise); thumb_url is only sent for files a thumbnail is
    // actually generated for — the lead frame of a spin, the poster of a video,
    // every plain photo. It used to name thumb-<video>.jpg and a thumb for all
    // 36 frames of a spin, none of which exist on disk.
    const seenGroups = new Set();
    const photos = r.deleted_at ? [] : photosFor.all(r.id).map((p) => {
      const still = stillNameFor(p);
      let hasThumb = true;
      if (p.kind === 'spin' && p.group_uuid) {
        hasThumb = !seenGroups.has(p.group_uuid); // only the lead frame is thumbnailed
        seenGroups.add(p.group_uuid);
      }
      return {
        uuid: p.uuid,
        sort_order: p.sort_order,
        kind: p.kind,
        group_uuid: p.group_uuid,
        url: `/uploads/${p.filename}`,
        still_url: `/uploads/${still}`,
        thumb_url: hasThumb ? `/uploads/${thumbName(still)}` : null,
      };
    });
    return { ...r, custom, photos, videos: r.deleted_at ? [] : videosFor(r.id) };
  });

  res.json({
    serverTime: nowSql(),
    latestRev: currentRev(),
    hasMore: rows.length === limit,
    yoyos,
  });
});

const SYNC_UPSERT_COLS = [...WRITE_COLS_C, 'uuid', 'created_at', 'updated_at', 'deleted_at', 'rev'];
const SYNC_INSERT_SQL = `INSERT INTO yoyos (${SYNC_UPSERT_COLS.join(', ')}) VALUES (${SYNC_UPSERT_COLS.map((c) => `@${c}`).join(', ')})`;
const SYNC_UPDATE_SQL = `UPDATE yoyos SET ${[...WRITE_COLS_C, 'updated_at', 'deleted_at'].map((c) => `${c} = @${c}`).join(', ')}, rev = @rev WHERE id = @id`;

// A pushed photo or video list is applied only when it is a list and every
// entry has a valid uuid. Anything else ("photos" missing, null, an object, or
// a list with one bad entry) leaves the yoyo's photos exactly as they are —
// it must never be read as "this yoyo has no photos" and delete them all.
// uuids are compared without case: Android sends lower-case, the Apple apps
// upper-case.
const usableList = (list) => Array.isArray(list) && list.every((m) => UUID_RE.test(String(m?.uuid || '')));

// Reconciles a live yoyo's photo rows against a pushed manifest
// [{uuid, sort_order, ext}]. Returns the uuids whose files the client must
// upload (rows exist so other devices see the manifest; bytes follow). Rows it
// drops are added to `removed`, whose files the caller deletes after commit.
function applyPhotoManifest(yoyoId, manifest, removed) {
  const missing = [];
  const entries = manifest.map((m) => {
    // A client that predates spin/video omits kind entirely; treat its rows as
    // plain photos on insert, but remember whether kind was explicit — an
    // explicit kind may correct an existing row (e.g. one created bytes-first),
    // while an absent one must never flatten a video or spin back to 'photo'.
    const kindProvided = ['photo', 'video', 'spin'].includes(m?.kind);
    const kind = kindProvided ? m.kind : 'photo';
    return {
      uuid: m.uuid,
      sort_order: Number(m.sort_order) || 0,
      ext: MANIFEST_EXTS.has(String(m?.ext || '').toLowerCase()) ? String(m.ext).toLowerCase() : 'jpg',
      kind, kindProvided,
      group_uuid: kind === 'spin' && UUID_RE.test(String(m?.group_uuid || '')) ? m.group_uuid : null,
    };
  });
  const keep = new Set(entries.map((e) => e.uuid.toLowerCase()));
  for (const p of db.prepare('SELECT * FROM photos WHERE yoyo_id = ?').all(yoyoId)) {
    if (keep.has(String(p.uuid).toLowerCase())) continue;
    db.prepare('DELETE FROM photos WHERE id = ?').run(p.id);
    removed.push(p);
  }
  for (const e of entries) {
    const row = db.prepare('SELECT * FROM photos WHERE lower(uuid) = lower(?)').get(e.uuid);
    if (row) {
      if (row.yoyo_id !== yoyoId) continue; // uuid belongs to another yoyo — ignore
      if (e.kindProvided) {
        db.prepare('UPDATE photos SET sort_order = ?, kind = ?, group_uuid = ? WHERE id = ?')
          .run(e.sort_order, e.kind, e.group_uuid, row.id);
      } else {
        db.prepare('UPDATE photos SET sort_order = ? WHERE id = ?').run(e.sort_order, row.id);
      }
      // A video needs both its bytes and its poster still; ask again until the
      // client has delivered the pair (see /api/sync/photos).
      const kindNow = e.kindProvided ? e.kind : row.kind;
      const wantPoster = kindNow === 'video' && !fs.existsSync(uploadPath(posterName(row.filename)));
      if (!fs.existsSync(uploadPath(row.filename)) || wantPoster) missing.push(e.uuid);
    } else {
      db.prepare('INSERT INTO photos (yoyo_id, uuid, filename, kind, group_uuid, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
        .run(yoyoId, e.uuid, `${e.uuid}.${e.ext}`, e.kind, e.group_uuid, e.sort_order);
      missing.push(e.uuid);
    }
  }
  return missing;
}

// Reconciles a live yoyo's video rows against a pushed list, mirroring
// applyPhotoManifest. Videos carry no files, so there's nothing to report back.
function applyVideoList(yoyoId, list) {
  const entries = [];
  for (const v of list) {
    const parsed = parseVideoUrl(v?.url);
    if (!parsed) continue; // unsupported or malformed link — don't store it
    entries.push({
      uuid: v.uuid,
      sort_order: Number(v.sort_order) || 0,
      title: String(v?.title || '').trim().slice(0, 200),
      ...parsed,
      url: parsed.url.slice(0, 2048), // normalized absolute form, never the raw paste
    });
  }
  const keep = new Set(entries.map((e) => e.uuid.toLowerCase()));
  const removed = [];
  for (const row of db.prepare('SELECT id, uuid, provider, embed_ref FROM videos WHERE yoyo_id = ?').all(yoyoId)) {
    if (!keep.has(String(row.uuid).toLowerCase())) { removed.push(row); db.prepare('DELETE FROM videos WHERE id = ?').run(row.id); }
  }
  for (const e of entries) {
    const row = db.prepare('SELECT * FROM videos WHERE lower(uuid) = lower(?)').get(e.uuid);
    if (row) {
      if (row.yoyo_id !== yoyoId) continue; // uuid belongs to another yoyo — ignore
      db.prepare(`UPDATE videos SET provider = ?, embed_ref = ?, url = ?, title = ?,
        vertical = ?, start_s = ?, sort_order = ? WHERE id = ?`)
        .run(e.provider, e.embed_ref, e.url, e.title, e.vertical ? 1 : 0, e.start_s, e.sort_order, row.id);
    } else {
      db.prepare(`INSERT INTO videos (yoyo_id, uuid, provider, embed_ref, url, title, vertical, start_s, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(yoyoId, e.uuid, e.provider, e.embed_ref, e.url, e.title, e.vertical ? 1 : 0, e.start_s, e.sort_order);
    }
  }
  // Outside-the-transaction work: posters are a cache, so fetch/cleanup can
  // safely run after commit — queueVidThumb never throws and cleanup re-checks
  // the table before removing a file.
  setImmediate(async () => {
    for (const e of entries) queueVidThumb(e.provider, e.embed_ref);
    cleanupVidThumbs(removed);
    if (entries.some((e) => !e.title)) await backfillVideoTitles().catch(() => {});
  });
}

// A record applies even when its photo or video list was unusable; the result
// says which list was ignored so the client can resend it.
function listResult(r, photosOk, videosOk) {
  if (!photosOk) r.photosIgnored = 'bad-photo-list';
  if (!videosOk) r.videosIgnored = 'bad-video-list';
  return r;
}

app.post('/api/sync/push', (req, res) => {
  const incoming = Array.isArray(req.body?.yoyos) ? req.body.yoyos : null;
  if (!incoming) return res.status(400).json({ error: 'Body must be { yoyos: [...] }.' });
  if (incoming.length > 50) return res.status(400).json({ error: 'Batch too large (max 50 records).' });

  const now = nowSql();
  const results = [];
  const removedPhotos = []; // files to delete once the transaction commits
  const purged = []; // what was deleted forever, its files likewise
  const defs = loadFieldDefs();

  db.transaction(() => {
    for (const rec of incoming) {
      const uuid = String(rec?.uuid || '');
      if (!UUID_RE.test(uuid)) { results.push({ uuid, applied: false, reason: 'bad-uuid' }); continue; }
      const updatedAt = acceptTimestamp(rec.updated_at, now);
      if (!updatedAt) { results.push({ uuid, applied: false, reason: 'bad-timestamp' }); continue; }
      const deletedAt = rec.deleted_at == null ? null : acceptTimestamp(rec.deleted_at, now);
      // A deleted_at that isn't a timestamp is refused, never read as "live".
      if (rec.deleted_at != null && !deletedAt) { results.push({ uuid, applied: false, reason: 'bad-timestamp' }); continue; }
      const photosOk = rec.photos === undefined || usableList(rec.photos);
      const videosOk = rec.videos === undefined || usableList(rec.videos);
      const createdAt = acceptTimestamp(rec.created_at, now) || now;

      const y = sanitizeYoyo(rec);
      const customObj = sanitizeSyncCustom(rec.custom);
      growSelectOptions(customObj, defs);
      y.custom = JSON.stringify(customObj);

      const existing = db.prepare('SELECT * FROM yoyos WHERE lower(uuid) = lower(?)').get(uuid);
      // A client from before the wishlist doesn't send the flag: keep it.
      if (existing?.wishlist && rec.wishlist === undefined && !isOwnedState(y)) y.wishlist = 1;
      if (existing) {
        // Last-writer-wins: strictly newer applies; ties go to the server (the
        // loser's device marks itself clean and re-pulls the winning copy).
        if (updatedAt <= existing.updated_at) {
          results.push({ uuid, applied: false, reason: 'server-newer' });
          continue;
        }
        // A pushed delete mirrors DELETE /api/yoyos/:id: the yoyo moves to the
        // trash with its photos and videos. A device may send a delete with no
        // details, which must not blank the ones kept here. Sent again for a
        // yoyo already in the trash, it means "deleted forever".
        if (deletedAt && isBlankRecord(y)) {
          if (existing.deleted_at) purged.push(purgeRows([existing]));
          const rev = nextRev();
          db.prepare('UPDATE yoyos SET updated_at = ?, deleted_at = ?, rev = ? WHERE id = ?').run(updatedAt, deletedAt, rev, existing.id);
          results.push(listResult({ uuid, applied: true, rev, missingPhotos: [] }, photosOk, videosOk));
          continue;
        }
        const rev = nextRev();
        db.prepare(SYNC_UPDATE_SQL).run({ ...y, updated_at: updatedAt, deleted_at: deletedAt, rev, id: existing.id });
        const missingPhotos = (!deletedAt && rec.photos !== undefined && photosOk)
          ? applyPhotoManifest(existing.id, rec.photos, removedPhotos) : [];
        if (!deletedAt && rec.videos !== undefined && videosOk) applyVideoList(existing.id, rec.videos);
        results.push(listResult({ uuid, applied: true, rev, missingPhotos }, photosOk, videosOk));
      } else {
        // New to the server. Tombstones insert too: a device that still holds
        // the record must learn about the delete on its next pull.
        const rev = nextRev();
        const info = db.prepare(SYNC_INSERT_SQL).run({
          ...y, uuid, created_at: createdAt, updated_at: updatedAt, deleted_at: deletedAt, rev,
        });
        const missingPhotos = (!deletedAt && rec.photos !== undefined && photosOk)
          ? applyPhotoManifest(info.lastInsertRowid, rec.photos, removedPhotos) : [];
        if (!deletedAt && rec.videos !== undefined && videosOk) applyVideoList(info.lastInsertRowid, rec.videos);
        results.push(listResult({ uuid, applied: true, rev, missingPhotos }, photosOk, videosOk));
      }
    }
  })();
  removePhotoFiles(removedPhotos);
  for (const p of purged) removePurgedFiles(p);

  res.json({ serverTime: nowSql(), latestRev: currentRev(), results });
});

// ---- Sync: events ----
// Events get their own feed and push instead of riding the yoyo payloads, so
// a client that never calls these is unaffected. Same cursor, clamps and
// conflict rule as the yoyo routes above; revs come from the same counter, so
// a client keeps one cursor per feed.

app.get('/api/sync/events', (req, res) => {
  if (!isLoggedIn(req)) return res.status(401).json({ error: 'Please sign in to sync.' });
  const since = Math.max(0, Number(req.query.since) || 0);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const rows = db.prepare(`SELECT ${EVENT_COLS} FROM yoyo_events WHERE rev > ? ORDER BY rev LIMIT ?`).all(since, limit);
  res.json({
    serverTime: nowSql(),
    latestRev: currentRev(),
    hasMore: rows.length === limit,
    events: rows.map(eventOut), // tombstones included
  });
});

// Body: { events: [{ uuid, yoyo_uuid, type, occurred_on, note, data,
// created_at, updated_at, deleted_at }] }. uuid and yoyo_uuid may be sent in
// either case; both come back lowercase. Each row is resolved on its own,
// last-writer-wins on updated_at, and nothing is ever deleted by being left
// out of a push. Rows are stored exactly as sent: no throw is derived from a
// pushed contest (a client pushes both rows), so what one device pushed is
// what every other device pulls. Push a yoyo before its events.
app.post('/api/sync/events', (req, res) => {
  const incoming = Array.isArray(req.body?.events) ? req.body.events : null;
  if (!incoming) return res.status(400).json({ error: 'Body must be { events: [...] }.' });
  if (incoming.length > 500) return res.status(400).json({ error: 'Batch too large (max 500 events).' });

  const now = nowSql();
  const results = [];
  const yoyoByUuid = db.prepare('SELECT uuid FROM yoyos WHERE lower(uuid) = lower(?)');

  db.transaction(() => {
    for (const rec of incoming) {
      const sent = String(rec?.uuid || '');
      const refuse = (reason) => results.push({ uuid: sent, applied: false, reason });
      if (!UUID_RE.test(sent)) { refuse('bad-uuid'); continue; }
      const uuid = sent.toLowerCase();
      const updatedAt = acceptTimestamp(rec.updated_at, now);
      const deletedAt = rec.deleted_at == null ? null : acceptTimestamp(rec.deleted_at, now);
      if (!updatedAt || (rec.deleted_at != null && !deletedAt)) { refuse('bad-timestamp'); continue; }
      const type = String(rec.type || '');
      if (!EVENT_TYPE_RE.test(type)) { refuse('bad-type'); continue; }
      const day = rec.occurred_on;
      if (eventDayError(day)) { refuse('bad-day'); continue; }
      // Match the yoyo whatever case the device spells uuids in. A tombstoned
      // yoyo still counts: its events are history.
      const yu = String(rec.yoyo_uuid || '');
      if (!UUID_RE.test(yu) || !yoyoByUuid.get(yu)) { refuse('unknown-yoyo'); continue; }
      const yoyoUuid = eventKey(yu);
      // Convergence is enforced, not hoped for: a throw must carry the id
      // derived from its yoyo and day (see events.js).
      if (type === 'throw' && uuid !== throwUuid(yoyoUuid, day)) { refuse('bad-id'); continue; }
      const data = sanitizeEventData(rec.data);
      if (precisionError(data, day)) { refuse('bad-precision'); continue; }
      const note = String(rec.note ?? '').trim().slice(0, NOTE_MAX);

      const existing = db.prepare('SELECT yoyo_uuid, type, updated_at FROM yoyo_events WHERE uuid = ?').get(uuid);
      if (existing) {
        // An event belongs to one yoyo for life, and a throw stays a throw.
        if (existing.yoyo_uuid !== yoyoUuid || (existing.type === 'throw') !== (type === 'throw')) { refuse('bad-id'); continue; }
        // Strictly newer applies; ties go to the server, as in /api/sync/push.
        if (updatedAt <= existing.updated_at) { refuse('server-newer'); continue; }
        const rev = nextRev();
        db.prepare('UPDATE yoyo_events SET type = ?, occurred_on = ?, note = ?, data = ?, deleted_at = ?, updated_at = ?, rev = ? WHERE uuid = ?')
          .run(type, day, note, JSON.stringify(data), deletedAt, updatedAt, rev, uuid);
        results.push({ uuid: sent, applied: true, rev });
      } else {
        // Tombstones insert too, so other devices learn about the delete.
        const rev = nextRev();
        db.prepare(`INSERT INTO yoyo_events (uuid, yoyo_uuid, type, occurred_on, note, data, deleted_at, created_at, updated_at, rev)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(uuid, yoyoUuid, type, day, note, JSON.stringify(data), deletedAt,
            acceptTimestamp(rec.created_at, now) || now, updatedAt, rev);
        results.push({ uuid: sent, applied: true, rev });
      }
    }
  })();

  res.json({ serverTime: nowSql(), latestRev: currentRev(), results });
});

// Receives the bytes for one photo the client was told is missing. The row
// (created by push) maps uuid -> filename; the parent gets a rev-only bump so
// other devices re-pull and fetch the now-present file — no updated_at bump,
// because the manifest edit already synced and this must not look like a new
// conflicting edit.
const uploadSyncPhoto = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    // The poster part is written to a temp name and renamed once the video's
    // final name is known — deriving it from the uuid directly would let a
    // poster-only request (no video part) plant a file at the video's name.
    filename: (req, file, cb) => cb(null, file.fieldname === 'poster'
      ? tempName('.jpg')
      : `${req.params.photoUuid}${EXT_BY_MIME[file.mimetype] || '.jpg'}`),
  }),
  limits: { fileSize: 50 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, cb) => {
    const ok = file.fieldname === 'poster'
      ? ALLOWED_IMAGE_TYPES.has(file.mimetype)
      : ALLOWED_IMAGE_TYPES.has(file.mimetype) || ALLOWED_VIDEO_TYPES.has(file.mimetype);
    if (ok) cb(null, true);
    else cb(new Error('Only image or video files are allowed.'));
  },
});

app.post('/api/sync/photos/:yoyoUuid/:photoUuid', (req, res, next) => {
  // Validate BEFORE multer touches the filesystem — the uuid becomes a filename.
  if (!UUID_RE.test(req.params.yoyoUuid) || !UUID_RE.test(req.params.photoUuid)) {
    return res.status(400).json({ error: 'Bad identifier.' });
  }
  // The upload is saved as <photoUuid>.<ext>, so it would replace a file of that
  // name even if the request were refused afterwards. Settle whose photo this
  // is first.
  const yoyo = db.prepare('SELECT id FROM yoyos WHERE lower(uuid) = lower(?) AND deleted_at IS NULL').get(req.params.yoyoUuid);
  if (!yoyo) return res.status(404).json({ error: 'Yoyo not found.' });
  const photo = db.prepare('SELECT yoyo_id FROM photos WHERE lower(uuid) = lower(?)').get(req.params.photoUuid);
  if (photo && photo.yoyo_id !== yoyo.id) return res.status(409).json({ error: 'That photo belongs to another yoyo.' });
  next();
}, uploadSyncPhoto.fields([{ name: 'photo', maxCount: 1 }, { name: 'poster', maxCount: 1 }]), async (req, res) => {
  const file = req.files?.photo?.[0];
  const posterPart = req.files?.poster?.[0];
  const dropPoster = () => {
    if (posterPart) fs.rmSync(uploadPath(posterPart.filename), { force: true });
  };
  if (!file) { dropPoster(); return res.status(400).json({ error: 'No photo uploaded.' }); }
  const yoyo = db.prepare('SELECT id FROM yoyos WHERE lower(uuid) = lower(?) AND deleted_at IS NULL').get(req.params.yoyoUuid);
  if (!yoyo) { // deleted while the photo was uploading
    // basename() keeps this strictly inside UPLOAD_DIR even though the filename
    // is already a validated uuid (see the UUID_RE guard above).
    fs.rmSync(uploadPath(file.filename), { force: true });
    dropPoster();
    return res.status(404).json({ error: 'Yoyo not found.' });
  }

  const isVideo = ALLOWED_VIDEO_TYPES.has(file.mimetype);
  let rev;
  db.transaction(() => {
    const row = db.prepare('SELECT * FROM photos WHERE lower(uuid) = lower(?)').get(req.params.photoUuid);
    if (row && row.yoyo_id === yoyo.id) {
      db.prepare('UPDATE photos SET filename = ? WHERE id = ?').run(file.filename, row.id);
    } else if (!row) {
      const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM photos WHERE yoyo_id = ?').get(yoyo.id);
      // Bytes can arrive before the manifest (upload-first client, retries), so
      // this row must carry the right kind from the start — .mp4 bytes filed as
      // kind='photo' render as a broken <img src=".mp4"> in every view, and the
      // manifest's existing-row branch only corrects kind when one is provided.
      db.prepare('INSERT INTO photos (yoyo_id, uuid, filename, kind, sort_order) VALUES (?, ?, ?, ?, ?)')
        .run(yoyo.id, req.params.photoUuid, file.filename, isVideo ? 'video' : 'photo', maxRow.m + 1);
    }
    rev = nextRev();
    db.prepare('UPDATE yoyos SET rev = ? WHERE id = ?').run(rev, yoyo.id);
  })();

  if (isVideo) {
    // The server can't decode video (no ffmpeg), so the still comes from the
    // client, exactly like the web app's own /api/yoyos/:id/video route: an
    // optional `poster` part stored alongside the video under a derived name.
    // Until it arrives, collapseMedia serves a placeholder and the manifest
    // keeps listing this uuid as missing so the client re-sends the pair.
    if (posterPart) {
      const posterFile = posterName(file.filename);
      fs.renameSync(path.join(UPLOAD_DIR, posterPart.filename), path.join(UPLOAD_DIR, posterFile));
      await makeThumb(posterFile).catch((e) => console.error('thumb error:', e.message));
    }
  } else {
    dropPoster(); // a poster only pairs with video bytes
    await makeThumb(file.filename).catch((e) => console.error('thumb error:', e.message));
  }
  res.json({ ok: true, url: `/uploads/${file.filename}`, rev });
});

// ---- API: config ----
app.get('/api/config', (req, res) => res.json({
  canEdit: canEdit(req),
  isOwner: isOwner(req),
  readOnly: siteReadOnly(),
  loginEnabled: LOGIN_ENABLED,
  loggedIn: isLoggedIn(req),
  trackingEnabled: Object.values(configuredCarriers(process.env)).some(Boolean),
  demoMode: DEMO_MODE,
  version: APP_VERSION,
}));

// ---- API: update check ----
// Compares this instance's version against the latest GitHub release and, when
// behind, returns the copy-paste command to update. Owner-only (it makes an
// outbound call) and cached briefly so repeated clicks don't hammer GitHub's
// unauthenticated rate limit. The app never updates itself — a containerized
// process can't safely restart into a new image — so this is advisory only.
let updateCache = { at: 0, data: null };
app.get('/api/check-update', async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'Log in to check for updates.' });
  const base = { current: APP_VERSION, runtime: IN_DOCKER ? 'docker' : 'node', updateCommand: updateCommand(), repo: UPDATE_REPO };

  const now = Date.now();
  if (updateCache.data && now - updateCache.at < 5 * 60 * 1000) {
    return res.json({ ...updateCache.data, cached: true });
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    let r;
    try {
      r = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `yoyo-collection/${APP_VERSION}` },
        signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
    if (!r.ok) throw new Error(`GitHub returned ${r.status}`);
    const j = await r.json();
    const latest = String(j.tag_name || '').replace(/^v/, '');
    const data = {
      ...base,
      latest,
      updateAvailable: latest ? cmpVersion(APP_VERSION, latest) < 0 : false,
      releaseUrl: j.html_url || `https://github.com/${UPDATE_REPO}/releases`,
      releaseName: j.name || null,
      publishedAt: j.published_at || null,
    };
    updateCache = { at: now, data };
    res.json(data);
  } catch (err) {
    // Soft failure (offline, rate-limited, timeout): still a 200 so the client
    // can show a friendly "couldn't check" without treating it as a hard error.
    res.json({ ...base, error: err.name === 'AbortError' ? 'The update check timed out.' : (err.message || 'Update check failed.') });
  }
});

// ---- API: display cases (owner-only; see cases.js) ----
mountCases(app, db, { isOwner });

// ---- API: site settings (key/value; e.g. For Sale shipping notes) ----
// Only these keys are readable/writable through the API.
// public_insights: '1' shares the playful Insights sections with visitors.
// public_wishlist: '1' shows the wishlist on the public For Sale page.
// clean_after_throw_days: the "Due for a clean" reminder threshold ('' = off).
const PUBLIC_SETTINGS = ['sale_notes', 'read_only', 'public_insights', 'public_wishlist', 'clean_after_throw_days'];
app.get('/api/settings', (_req, res) => {
  const out = {};
  for (const k of PUBLIC_SETTINGS) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    out[k] = row ? row.value : '';
  }
  res.json(out);
});
// Owner-only (the write gate above blocks this unless logged in, and in demo mode).
// Sign out everywhere: every token issued so far stops working — browsers,
// the Apple apps and Android all have to sign in again. Owner only (write gate).
app.post('/api/logout-all', (req, res) => {
  if (!isLoggedIn(req)) return res.status(401).json({ error: 'Log in first.' });
  const next = sessionEpoch() + 1;
  db.prepare("INSERT INTO settings (key, value) VALUES ('session_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(String(next));
  cachedEpoch = next;
  res.setHeader('Set-Cookie', ['yoyo_session=', ...sessionCookieAttrs(req, 0)].join('; '));
  res.json({ ok: true });
});

app.put('/api/settings/:key', (req, res) => {
  if (!PUBLIC_SETTINGS.includes(req.params.key)) return res.status(400).json({ error: 'Unknown setting.' });
  const value = String(req.body?.value ?? '').slice(0, 5000);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(req.params.key, value);
  res.json({ ok: true });
});

// ---- API: carrier tracking lookup (UPS / USPS / FedEx) ----
// Resolves a tracking number to an estimated delivery date. Carrier credentials
// are read from the environment; see carriers.js. Owner-only (write gate above).
app.post('/api/track', async (req, res) => {
  const tracking = String(req.body?.tracking || '').trim();
  const carrier = req.body?.carrier ? String(req.body.carrier).toLowerCase() : '';
  if (!tracking) return res.status(400).json({ error: 'Tracking number required.' });
  try {
    res.json(await trackPackage(tracking, carrier, process.env));
  } catch (err) {
    console.error('track error:', err.message);
    res.status(502).json({ error: err.message || 'Tracking lookup failed.' });
  }
});

// ---- API: custom field definitions ----
app.get('/api/fields', (_req, res) => res.json(loadFieldDefs()));

app.post('/api/fields', (req, res) => {
  const label = String(req.body?.label || '').trim();
  if (!label) return res.status(400).json({ error: 'A field name is required.' });
  const type = FIELD_TYPES.includes(req.body?.type) ? req.body.type : 'text';
  let options = Array.isArray(req.body?.options)
    ? [...new Set(req.body.options.map((o) => String(o).trim()).filter(Boolean))] : [];
  if (type !== 'select') options = [];
  if (type === 'select' && !options.length) return res.status(400).json({ error: 'A choice field needs at least one option.' });

  const key = uniqueKey(slugify(label));
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM field_defs').get().m;
  db.prepare('INSERT INTO field_defs (key, label, type, options, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(key, label, type, JSON.stringify(options), maxSort + 1);
  res.status(201).json(loadFieldDefs());
});

// Reorder must be matched before the ":id" route below.
app.put('/api/fields/reorder', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const upd = db.prepare('UPDATE field_defs SET sort_order = ? WHERE id = ?');
  db.transaction(() => ids.forEach((id, i) => upd.run(i, Number(id))))();
  res.json(loadFieldDefs());
});

// Rename a field and/or edit its choices (type is fixed once created).
app.put('/api/fields/:id', (req, res) => {
  const def = db.prepare('SELECT * FROM field_defs WHERE id = ?').get(req.params.id);
  if (!def) return res.status(404).json({ error: 'Not found' });
  const label = req.body?.label != null ? String(req.body.label).trim() : def.label;
  if (!label) return res.status(400).json({ error: 'A field name is required.' });
  let options = JSON.parse(def.options || '[]');
  if (def.type === 'select' && Array.isArray(req.body?.options)) {
    options = [...new Set(req.body.options.map((o) => String(o).trim()).filter(Boolean))];
    if (!options.length) return res.status(400).json({ error: 'A choice field needs at least one option.' });
  }
  db.prepare('UPDATE field_defs SET label = ?, options = ? WHERE id = ?')
    .run(label, JSON.stringify(options), def.id);
  res.json(loadFieldDefs());
});

app.delete('/api/fields/:id', (req, res) => {
  const def = db.prepare('SELECT * FROM field_defs WHERE id = ?').get(req.params.id);
  if (!def) return res.status(404).json({ error: 'Not found' });
  // Remove the definition and strip its values from every yoyo in one
  // transaction. Each changed yoyo gets a new rev and updated_at so synced
  // devices drop the value too.
  const rows = db.prepare('SELECT id, custom FROM yoyos').all();
  const upd = db.prepare("UPDATE yoyos SET custom = ?, updated_at = datetime('now'), rev = ? WHERE id = ?");
  db.transaction(() => {
    db.prepare('DELETE FROM field_defs WHERE id = ?').run(def.id);
    for (const r of rows) {
      try {
        const o = JSON.parse(r.custom || '{}');
        if (Object.hasOwn(o, def.key)) { delete o[def.key]; upd.run(JSON.stringify(o), nextRev(), r.id); }
      } catch { /* ignore */ }
    }
  })();
  res.json(loadFieldDefs());
});

// ---- API: stats ----
// Wishlist yoyos aren't owned, so no figure here counts them.

app.get('/api/stats', (req, res) => {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(in_hand), 0)            AS in_hand,
              COALESCE(SUM(CASE WHEN in_hand = 0 THEN 1 ELSE 0 END), 0) AS on_order,
              COALESCE(SUM(paid), 0)               AS total_paid,
              COALESCE(SUM(retail), 0)             AS total_retail,
              COALESCE(SUM(CASE WHEN retail IS NOT NULL AND paid IS NOT NULL THEN retail - paid END), 0) AS total_saved
       FROM yoyos WHERE deleted_at IS NULL AND wishlist = 0`
    )
    .get();
  const byBrand = db
    .prepare(
      `SELECT CASE WHEN brand = '' THEN 'Unknown' ELSE brand END AS brand,
              COUNT(*) AS count
       FROM yoyos WHERE deleted_at IS NULL AND wishlist = 0 GROUP BY brand ORDER BY count DESC, brand`
    )
    .all();
  // Public viewers get only a count by brand, and Sold yoyos aren't in it
  // (they aren't part of the public collection).
  if (!isOwner(req)) {
    const visible = db.prepare(
      `SELECT CASE WHEN brand = '' THEN 'Unknown' ELSE brand END AS brand, COUNT(*) AS count
       FROM yoyos WHERE deleted_at IS NULL AND wishlist = 0 AND lower(trim(sale_status)) != 'sold'
       GROUP BY brand ORDER BY count DESC, brand`
    ).all();
    return res.json({ count: visible.reduce((n, b) => n + b.count, 0), byBrand: visible });
  }
  res.json({ ...totals, byBrand });
});

// ---- API: CSV import / export ----
//
// The CSV uses the exact column headers from the user's spreadsheet so their
// existing sheet imports cleanly and exports stay drop-in compatible. "Photos"
// and "id" are appended at the end as extras (id enables update-on-reimport).

// [ Spreadsheet header, db field ] in the spreadsheet's original order.
// `null` field = computed/derived (written on export, ignored on import).
const CSV_MAP = [
  ['Brand', 'brand'],
  ['Model', 'model'],
  ['Body Material', 'body_material'],
  ['Composition', 'composition'],
  ['In Hand', 'in_hand'],
  ['Color', 'color'],
  ['Retail', 'retail'],
  ['Paid', 'paid'],
  ['Est. Value', 'market_value'],
  ['Purchase Date', 'purchase_date'],
  ['Seller', 'seller'],
  ['Percent off', null],
  ['Condition', 'condition'],
  ['Weight', 'weight_g'],
  ['Diameter', 'diameter_mm'],
  ['Width', 'width_mm'],
  ['Gap Width', 'gap_mm'],
  ['Bearing Size', 'bearing_size'],
  ['Reponse Type', 'response_type'], // keeps the spreadsheet's original spelling
  ['Finish', 'finish'],
  ['Shape', 'shape'],
  ['Edition', 'edition'],
  ['Serial', 'serial_number'],
  ['Signature', 'signature'],
  ['Description', 'description'],
  ['Release Date', 'release_date'],
  ['Tracking', 'tracking'],
  ['ETA', 'eta'],
  ['Sold Date', 'sold_date'],
  ['Buyer', 'buyer'],
  ['Favorite', 'favorite'],
  ['On Wishlist', 'wishlist'],
  ['Photos', null],
  ['id', 'id'],
];
const CSV_HEADERS = CSV_MAP.map(([h]) => h);

const money = (v) => (v == null ? '' : `$${Number(v).toFixed(2)}`);
const grams = (v) => (v == null ? '' : `${Number(v).toFixed(2)} g`);
const mm = (v) => (v == null ? '' : `${Number(v).toFixed(2)} mm`);

// Formats one built-in column for a CSV export row, matching the spreadsheet's
// original conventions (e.g. "$85.00", "64.60 g") so re-importing round-trips cleanly.
function exportValue(header, y, base) {
  switch (header) {
    case 'In Hand': return y.in_hand ? 'x' : '';
    case 'Favorite': return y.favorite ? 'Yes' : '';
    case 'On Wishlist': return y.wishlist ? 'Yes' : '';
    case 'Retail': return money(y.retail);
    case 'Paid': return money(y.paid);
    case 'Percent off': {
      const p = percentOff(y);
      return p == null ? '' : `${p.toFixed(2)}%`;
    }
    case 'Weight': return grams(y.weight_g);
    case 'Diameter': return mm(y.diameter_mm);
    case 'Width': return mm(y.width_mm);
    case 'Gap Width': return mm(y.gap_mm);
    case 'Photos': return (y._photoUrls || []).map((u) => base + u).join(' | ');
    default: {
      const field = CSV_MAP.find(([h]) => h === header)[1];
      return y[field] ?? '';
    }
  }
}

// A cell a spreadsheet would run as a formula gets a leading ' so it opens as
// text: anything starting with = @ + - tab or CR, except a plain number
// ("-5", "+1.5"), which is left alone. "-2+3+cmd|…" starts like a number but
// isn't one, so it is escaped. The web importer removes the ' again; the Apple
// apps' importer keeps values as written, so it shows the ' until it learns to
// remove it (see docs/APPLE-APPS.md).
const FORMULA_START = /^[=@+\-\t\r]/;
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
function escapeFormula(v) {
  const t = v == null ? '' : String(v);
  return FORMULA_START.test(t) && !PLAIN_NUMBER.test(t) ? `'${t}` : t;
}
const unescapeFormula = (v) => (typeof v === 'string' && /^'(?:[=@\t\r+-])/.test(v) ? v.slice(1) : v);

app.get('/api/export.csv', (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'Log in to export.' });
  const rows = db.prepare('SELECT * FROM yoyos WHERE deleted_at IS NULL ORDER BY brand, model, color').all();
  const base = requestBaseUrl(req);

  // Headers = built-in columns, then custom-field labels, then Photos + id.
  const defs = loadFieldDefs();
  const defByLabel = new Map(defs.map((d) => [d.label, d]));
  const headers = [
    ...CSV_MAP.filter(([h]) => h !== 'Photos' && h !== 'id').map(([h]) => h),
    ...defs.map((d) => d.label),
    'Photos', 'id', 'uuid',
  ];

  const records = rows.map((y) => {
    y._photoUrls = db
      .prepare('SELECT filename FROM photos WHERE yoyo_id = ? ORDER BY sort_order, id')
      .all(y.id)
      .map((p) => `/uploads/${p.filename}`);
    let custom = {};
    try { custom = JSON.parse(y.custom || '{}'); } catch { /* ignore */ }
    const rec = {};
    for (const h of headers) {
      if (defByLabel.has(h)) {
        const d = defByLabel.get(h);
        const v = custom[d.key];
        rec[h] = d.type === 'boolean' ? (v ? 'Yes' : '') : (v == null ? '' : String(v));
      } else if (h === 'uuid') {
        rec[h] = y.uuid || '';
      } else {
        rec[h] = exportValue(h, y, base);
      }
      rec[h] = escapeFormula(rec[h]);
    }
    return rec;
  });

  const csv = stringify(records, { header: true, columns: headers });
  const date = localDayStamp();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="yoyo-collection-${date}.csv"`);
  res.send(csv);
});

app.post('/api/import', uploadCsv.single('file'), (req, res) => {
  const text = req.file ? req.file.buffer.toString('utf8') : req.body?.csv;
  if (!text || !text.trim()) return res.status(400).json({ error: 'No CSV content provided.' });

  let records;
  try {
    records = parse(text, { columns: true, skip_empty_lines: true, trim: true, bom: true });
  } catch (err) {
    return res.status(400).json({ error: `Could not parse CSV: ${err.message}` });
  }

  // Map incoming header names (case/space-insensitive) to db fields.
  const headerToField = {};
  for (const [header, field] of CSV_MAP) {
    if (field) headerToField[header.toLowerCase().trim()] = field;
  }
  // Accept the corrected spelling too.
  headerToField['response type'] = 'response_type';
  // Custom-field columns are matched by their label.
  const defs = loadFieldDefs();
  const customByHeader = new Map(defs.map((d) => [d.label.toLowerCase().trim(), d]));

  const insertSql = db.prepare(INSERT_SQL);
  const findSql = db.prepare('SELECT id, brand, model FROM yoyos WHERE id = ? AND deleted_at IS NULL');
  const findByUuid = db.prepare('SELECT id FROM yoyos WHERE lower(uuid) = lower(?) AND deleted_at IS NULL');
  const uuidTaken = db.prepare('SELECT 1 FROM yoyos WHERE lower(uuid) = lower(?)');
  const getCustomSql = db.prepare('SELECT custom FROM yoyos WHERE id = ?');
  const matchByIdentity = db.prepare(
    `SELECT id FROM yoyos
     WHERE lower(brand) = lower(@brand) AND lower(model) = lower(@model) AND lower(color) = lower(@color)
       AND deleted_at IS NULL ORDER BY id`
  );

  // Which columns does this CSV actually provide? Updates only touch those, so a
  // partial CSV (e.g. just a couple of columns) never blanks out the rest.
  const headerKeys = records.length ? Object.keys(records[0]) : [];
  const presentCols = [];
  let hasInHand = false, hasFavorite = false;
  const presentCustomKeys = [];
  // Columns we have no place for are reported back, so data that didn't come in
  // isn't lost silently. The ones our own export computes don't count.
  const ignoredColumns = [];
  const notData = new Set(['uuid', ...CSV_MAP.filter(([, f]) => !f).map(([h]) => h.toLowerCase())]);
  for (const h of headerKeys) {
    const norm = String(h).toLowerCase().trim();
    const f = headerToField[norm];
    if (f === 'id') continue;
    else if (f === 'in_hand') hasInHand = true;
    else if (f === 'favorite') hasFavorite = true;
    else if (f) presentCols.push(f);
    else if (customByHeader.has(norm)) presentCustomKeys.push(customByHeader.get(norm).key);
    else if (norm && !notData.has(norm)) ignoredColumns.push(String(h).trim());
  }
  const updateCols = [...presentCols];
  if (hasInHand) updateCols.push('in_hand');
  if (hasFavorite) updateCols.push('favorite');
  const hasCustomCols = presentCustomKeys.length > 0;
  const updateAssign = [...updateCols.map((c) => `${c} = @${c}`), ...(hasCustomCols ? ['custom = @custom'] : [])];
  const updateSql = updateAssign.length
    ? db.prepare(`UPDATE yoyos SET ${updateAssign.join(', ')}, updated_at = datetime('now'), rev = @rev WHERE id = @id`)
    : null;

  // A sheet that marks a wishlist yoyo in hand takes it off the wishlist.
  const settleWishlist = db.prepare("UPDATE yoyos SET wishlist = 0 WHERE id = ? AND wishlist = 1 AND (in_hand = 1 OR sale_status != '')");

  const truthy = (v) => /^(x|1|true|yes|y|★|favou?rite)$/i.test(String(v ?? '').trim());

  let created = 0, updated = 0, skipped = 0;

  // Each yoyo can be matched by only one row per import. Without this, a sheet
  // listing two identical yoyos (same brand/model/color) wrote both rows onto
  // the first one, and a single row with two identical candidates created a
  // third. Rows claim the oldest unclaimed match; a row with none left is new.
  const claimed = new Set();
  const run = db.transaction((recs) => {
    for (const rec of recs) {
      // Translate the row's headers into our internal field names first.
      const mapped = {};
      const customIn = {};
      let rawId = '', rawUuid = '';
      const clearedCustom = [];
      for (const [key, raw] of Object.entries(rec)) {
        const value = unescapeFormula(raw);
        const norm = String(key).toLowerCase().trim();
        const field = headerToField[norm];
        if (norm === 'uuid') { rawUuid = String(value || '').trim(); continue; }
        if (customByHeader.has(norm) && !field && String(value ?? '').trim() === '') clearedCustom.push(customByHeader.get(norm).key);
        if (field === 'id') rawId = value;
        else if (field) mapped[field] = value;
        else if (customByHeader.has(norm)) customIn[customByHeader.get(norm).key] = value;
      }

      const sc = sanitizeCustom(customIn, defs);
      growSelectOptions(sc, defs);
      const y = sanitizeYoyo(mapped);
      y.in_hand = truthy(mapped.in_hand) ? 1 : 0;
      y.favorite = truthy(mapped.favorite) ? 1 : 0;
      if (isOwnedState(y)) y.wishlist = 0;
      y.custom = JSON.stringify(sc);

      // Skip rows that aren't real yoyos (blank rows, and the spreadsheet's
      // totals / summary / title footer rows, which have no brand or model).
      if (!y.brand && !y.model) { skipped++; continue; }

      // Match in order of how sure we can be: the uuid (written by this app's
      // export and the Apple and Android apps'), then the numeric id but only
      // if that row is the same brand and model, then brand + model + color.
      // A yoyo can be claimed by one row only.
      const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
      let id = null;
      if (UUID_RE.test(rawUuid)) {
        const hit = findByUuid.get(rawUuid);
        if (hit && !claimed.has(hit.id)) id = hit.id;
      }
      if (!id && /^\d+$/.test(String(rawId ?? '').trim())) {
        const hit = findSql.get(Number(rawId));
        if (hit && !claimed.has(hit.id) && same(hit.brand, y.brand) && same(hit.model, y.model)) id = hit.id;
      }
      if (!id) {
        const open = matchByIdentity.all({ brand: y.brand, model: y.model, color: y.color })
          .filter((m) => !claimed.has(m.id));
        if (open.length) id = open[0].id;
      }

      if (id && findSql.get(id)) {
        if (updateSql) {
          const params = { id, rev: nextRev() };
          for (const c of updateCols) params[c] = y[c];
          if (hasCustomCols) {
            let existing = {};
            try { existing = JSON.parse(getCustomSql.get(id).custom || '{}'); } catch { /* ignore */ }
            const merged = { ...existing, ...sc }; // merge, don't replace
            for (const k of clearedCustom) delete merged[k]; // an empty cell clears that field
            params.custom = JSON.stringify(merged);
          }
          updateSql.run(params);
          settleWishlist.run(id);
        }
        claimed.add(id);
        updated++;
      } else {
        // Keep the sheet's uuid when it has an unused one, so the yoyo keeps its
        // identity across apps; otherwise mint one.
        y.uuid = UUID_RE.test(rawUuid) && !uuidTaken.get(rawUuid) ? rawUuid : crypto.randomUUID();
        y.rev = nextRev();
        claimed.add(Number(insertSql.run(y).lastInsertRowid));
        created++;
      }
    }
  });
  run(records);

  res.json({ created, updated, skipped, total: records.length, ignoredColumns });
});

// ---- API: full backup / restore (database + photos as one .zip) ----

app.get('/api/backup.zip', (req, res) => {
  // Same rule as CSV export: a public read-only showcase (READ_ONLY with no
  // password) has no owner, so nobody may download the database from it.
  if (!isOwner(req)) {
    return res.status(LOGIN_ENABLED ? 401 : 403).json({ error: 'Log in to download a backup.' });
  }
  // VACUUM INTO writes a consistent snapshot to a new file, however busy the
  // live (WAL-mode) database is; copying the live file could catch it mid-write.
  const snapshot = path.join(SCRATCH_DIR, `backup-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
  try {
    db.prepare('VACUUM INTO ?').run(snapshot);
  } catch (err) {
    fs.rmSync(snapshot, { force: true });
    console.error('backup snapshot failed:', err);
    return res.status(500).json({ error: 'Backup failed.' });
  }
  res.on('close', () => fs.rmSync(snapshot, { force: true }));

  const date = localDayStamp();
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="yoyo-backup-${date}.zip"`);

  // Stream the archive straight to the response. Building it in memory (the old
  // AdmZip.toBuffer approach) OOM-crashes the process once the photo collection
  // grows past available RAM; archiver pipes file-by-file with bounded memory.
  // `store: true` (no compression) is deliberate: the bulk is already-compressed
  // JPEGs, so deflating them wastes CPU/time for ~no size gain — and that slow
  // compression burst is what makes shared hosts (LiteSpeed/CloudLinux) kill the
  // request with a 503. Storing makes bytes flow almost immediately.
  const archive = new ZipArchive({ store: true });
  archive.on('error', (err) => {
    console.error('backup archive error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Backup failed.' });
    res.destroy(err);
  });
  archive.pipe(res);
  archive.file(snapshot, { name: 'yoyos.db' });
  // Image files only, one level deep, so a restore staging folder or anything
  // else that ended up in uploads/ is never put in a backup.
  if (fs.existsSync(UPLOAD_DIR)) {
    for (const f of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) {
      if (f.isFile() && SERVABLE_UPLOAD.test(f.name) && !f.name.startsWith('.')) {
        archive.file(path.join(UPLOAD_DIR, f.name), { name: `uploads/${f.name}` });
      }
    }
  }
  archive.finalize();
});

// Restore REPLACES the entire collection with the contents of a backup zip.
// One-shot upload: fine for small backups and for API clients (the native
// apps' "Publish to website" posts a database-only zip here). The web UI uses
// the chunked endpoints below instead, since a full backup can be bigger than
// the request size a reverse proxy will accept.
app.post('/api/restore', uploadZip.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No backup file uploaded.' });
  // Every path out of here has to drop the uploaded temp file, including the
  // early validation returns below.
  try {
    await restoreFromZip(req.file.path, res);
  } finally {
    fs.rmSync(req.file.path, { force: true });
  }
});

// ---- Chunked restore upload ----
// A backup with photos is easily over a gigabyte, and shared hosts put a cap
// on request bodies in the proxy in front of Node (Namecheap's answers 413
// long before multer's own limit). So the browser sends the file in pieces:
// start → PUT each chunk at its byte offset → finish, which restores from the
// assembled file. A PUT is idempotent (a retried chunk overwrites itself), so
// a dropped connection or a 429 costs one chunk, not the whole upload.
const RESTORE_CHUNK_MAX = 16 * 1024 * 1024;
const RESTORE_TOTAL_MAX = Number(process.env.RESTORE_MAX_MB || 8192) * 1024 * 1024;
const UPLOAD_ID_RE = /^[0-9a-f-]{36}$/;
const RESTORE_OPEN_MAX = 3;
const chunkPath = (id) => path.join(SCRATCH_DIR, `chunked-${id}.zip`);

app.post('/api/restore/uploads', (req, res) => {
  const size = Number(req.body?.size);
  if (!Number.isSafeInteger(size) || size <= 0) return res.status(400).json({ error: 'Missing file size.' });
  if (size > RESTORE_TOTAL_MAX) {
    return res.status(400).json({ error: `Backup is larger than this server allows (${Math.round(RESTORE_TOTAL_MAX / 1048576)}MB; see RESTORE_MAX_MB).` });
  }
  // An upload abandoned mid-way (tab closed) would otherwise sit in scratch
  // until the next restart; clear any untouched for six hours.
  for (const f of fs.readdirSync(SCRATCH_DIR)) {
    const fp = path.join(SCRATCH_DIR, f);
    if (f.startsWith('chunked-') && Date.now() - fs.statSync(fp).mtimeMs > 6 * 3_600_000) fs.rmSync(fp, { force: true });
  }
  // Only a few uploads may be open at once, so a client can't fill the disk
  // with half-finished ones.
  const open = fs.readdirSync(SCRATCH_DIR).filter((f) => f.startsWith('chunked-')).length;
  if (open >= RESTORE_OPEN_MAX) {
    return res.status(429).json({ error: 'Another restore is already uploading. Wait for it to finish, or try again later.' });
  }
  const id = crypto.randomUUID();
  fs.writeFileSync(chunkPath(id), '');
  res.status(201).json({ id, chunkSize: RESTORE_CHUNK_MAX });
});

app.put('/api/restore/uploads/:id', async (req, res) => {
  const { id } = req.params;
  const offset = Number(req.query.offset);
  const file = chunkPath(id);
  if (!UPLOAD_ID_RE.test(id) || !fs.existsSync(file)) return res.status(404).json({ error: 'Upload not found — start the restore again.' });
  const have = fs.statSync(file).size;
  // Chunks arrive in order; a retry may resend the last one, so accept any
  // offset up to what's already on disk and drop whatever followed it.
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > have) {
    return res.status(409).json({ error: 'Chunk out of order.', received: have });
  }
  if (offset < have) fs.truncateSync(file, offset);
  let written = 0;
  const out = fs.createWriteStream(file, { flags: 'r+', start: offset });
  try {
    await pipeline(req, async function* (source) {
      for await (const buf of source) {
        written += buf.length;
        if (written > RESTORE_CHUNK_MAX || offset + written > RESTORE_TOTAL_MAX) throw Object.assign(new Error('Chunk too large.'), { status: 413 });
        yield buf;
      }
    }, out);
  } catch (err) {
    fs.truncateSync(file, offset);
    return res.status(err.status || 400).json({ error: err.message });
  }
  res.json({ received: offset + written });
});

app.post('/api/restore/uploads/:id/finish', async (req, res) => {
  const { id } = req.params;
  const file = chunkPath(id);
  if (!UPLOAD_ID_RE.test(id) || !fs.existsSync(file)) return res.status(404).json({ error: 'Upload not found — start the restore again.' });
  try {
    const have = fs.statSync(file).size;
    if (have !== Number(req.body?.size)) {
      return res.status(400).json({ error: `Upload incomplete (${have} of ${req.body?.size} bytes) — try the restore again.` });
    }
    await restoreFromZip(file, res);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

app.delete('/api/restore/uploads/:id', (req, res) => {
  if (UPLOAD_ID_RE.test(req.params.id)) fs.rmSync(chunkPath(req.params.id), { force: true });
  res.status(204).end();
});

// Restore treats the zip as untrusted: it may have been made by someone else.
//
// Two kinds of backup arrive here, and both must keep working:
//   · a web backup (/api/backup.zip): yoyos.db with every table, plus uploads/
//   · an Apple app "Publish to website" (WebPublisher.swift): yoyos.db with
//     only yoyos and photos tables, no uploads/ at all, UPPERCASE uuids and
//     "<UUID>.jpg" photo names. The photo bytes follow one by one through
//     /api/sync/photos, so restore must leave existing photo files alone and
//     keep photo rows whose file hasn't arrived yet.
// Tables a backup doesn't have (videos, field_defs, settings, cases) are kept as they
// are on the site rather than wiped.
const RESTORE_MAX_ENTRIES = 200_000;
const RESTORE_EXTRACT_MAX = Number(process.env.RESTORE_EXTRACT_MAX_MB || 16384) * 1024 * 1024;
// Settings a backup may bring with it. Everything else (read_only, the sync
// counter, the session epoch) belongs to this server, not to the backup.
const RESTORABLE_SETTINGS = ['sale_notes', 'clean_after_throw_days'];
// ---- Restore: the event log ----
// The event log follows the rule linked videos do. A backup that HAS a
// yoyo_events table replaces the log exactly. One that doesn't — taken before
// the log existed, or a native app's "Publish to website" — leaves the site's
// log alone, so publishing from the app can't erase it.

// The backup's events, or null when it has no such table.
function readBackupEvents(src) {
  try { return src.prepare('SELECT * FROM yoyo_events').all(); }
  catch { return null; }
}
// Call inside the restore transaction, after the yoyos are in. Events are
// keyed by yoyo uuid with no foreign key, so deleting the yoyos didn't touch
// them, and kept events reattach to the restored yoyos by uuid; any whose
// yoyo is gone simply stop showing (every read joins a live yoyo). Replaced
// events are re-stamped after the yoyos so sync clients re-pull them.
function restoreEvents(rows, insertFrom) {
  if (!rows) return;
  const cols = new Set(db.prepare('PRAGMA table_info(yoyo_events)').all().map((c) => c.name));
  db.prepare('DELETE FROM yoyo_events').run();
  for (const e of rows) insertFrom('yoyo_events', cols, e);
  db.prepare('UPDATE yoyo_events SET yoyo_uuid = lower(yoyo_uuid) WHERE yoyo_uuid != lower(yoyo_uuid)').run();
  for (const row of db.prepare('SELECT uuid FROM yoyo_events ORDER BY updated_at, uuid').all()) {
    db.prepare('UPDATE yoyo_events SET rev = ? WHERE uuid = ?').run(nextRev(), row.uuid);
  }
}
function restoredEventCounts(rows) {
  const eventsKept = rows ? 0 : db.prepare('SELECT COUNT(*) AS c FROM yoyo_events').get().c;
  return { events: rows ? rows.length : eventsKept, eventsKept };
}

async function restoreFromZip(zipPath, res) {
  let entries;
  try { entries = listEntries(zipPath); }
  catch { return res.status(400).json({ error: 'That file is not a valid .zip backup.' }); }
  if (entries.length > RESTORE_MAX_ENTRIES) {
    return res.status(400).json({ error: 'That backup has too many files in it.' });
  }
  const declared = entries.reduce((n, e) => n + (e.size || 0), 0);
  if (declared > RESTORE_EXTRACT_MAX) {
    return res.status(400).json({ error: `That backup unpacks to more than this server allows (${Math.round(RESTORE_EXTRACT_MAX / 1048576)}MB; see RESTORE_EXTRACT_MAX_MB).` });
  }

  const dbEntry = entries.find((e) => !e.isDirectory && e.name === 'yoyos.db')
    || entries.find((e) => !e.isDirectory && path.basename(e.name) === 'yoyos.db');
  if (!dbEntry) return res.status(400).json({ error: 'Backup is missing yoyos.db — is this a yoyo backup?' });

  // Open the backup DB from a temp file (read-only) and copy its rows in.
  const tmp = path.join(SCRATCH_DIR, `yoyo-restore-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
  let yoyoRows, photoRows, videoRows = [], fieldRows = null, settingRows = null, backupHasVideos = false, backupHasWishlist = false, caseRows = null;
  let backupEvents;
  try {
    await extractEntry(zipPath, dbEntry, tmp);
    const src = openDatabase(tmp, { readOnly: true });
    const tables = new Set(src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
    yoyoRows = src.prepare('SELECT * FROM yoyos').all();
    backupHasWishlist = src.prepare('PRAGMA table_info(yoyos)').all().some((c) => c.name === 'wishlist');
    photoRows = tables.has('photos') ? src.prepare('SELECT * FROM photos').all() : [];
    if (tables.has('videos')) videoRows = src.prepare('SELECT * FROM videos').all();
    if (tables.has('field_defs')) fieldRows = src.prepare('SELECT * FROM field_defs').all();
    if (tables.has('settings')) {
      settingRows = src.prepare(`SELECT key, value FROM settings WHERE key IN (${RESTORABLE_SETTINGS.map(() => '?').join(',')})`).all(...RESTORABLE_SETTINGS);
    }
    backupHasVideos = tables.has('videos');
    caseRows = readCases(src, tables);
    backupEvents = readBackupEvents(src);
    src.close();
  } catch (err) {
    return res.status(400).json({ error: `Could not read backup database: ${err.message}` });
  } finally {
    // Backups are taken from a WAL database, so the copy carries WAL mode in its
    // header and even a read-only open spawns -wal/-shm alongside it.
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(tmp + suffix, { force: true });
  }

  // Photo rows: keep only safe filenames. Anything else ("../yoyos.db", quotes,
  // markup) is dropped, so it can never reach a page or a file deletion.
  const photoRowsIn = photoRows.length;
  photoRows = photoRows.filter((p) => isSafePhotoName(p.filename));
  // Video rows: re-derived from the link exactly as if it had been pasted, so a
  // backup can't smuggle in a javascript: link or an arbitrary embed.
  const videoRowsIn = videoRows.length;
  videoRows = videoRows.flatMap((v) => {
    const parsed = parseVideoUrl(v.url);
    return parsed ? [{ ...v, provider: parsed.provider, embed_ref: parsed.embed_ref, url: parsed.url,
      vertical: parsed.vertical ? 1 : 0, start_s: parsed.start_s }] : [];
  });

  // Photo files are unpacked into a hidden staging folder first (same disk as
  // uploads/, so moving them is instant), and only moved in once the database
  // has been replaced. A restore that fails part-way leaves every existing
  // photo exactly as it was. Existing files are never deleted: a database-only
  // publish from the Apple apps relies on that.
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const staging = path.join(UPLOAD_DIR, `.restore-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(staging);
  const cleanStaging = () => fs.rmSync(staging, { recursive: true, force: true });
  const staged = [];
  let filesSkipped = 0;
  try {
    for (const e of entries) {
      if (e.isDirectory) continue;
      const parts = e.name.split('/');
      if (parts[0] !== 'uploads' || parts.length !== 2) continue;
      const name = parts[1];
      if (!isSafePhotoName(name)) { filesSkipped++; continue; }
      await extractEntry(zipPath, e, path.join(staging, name));
      staged.push(name);
    }
  } catch (err) {
    cleanStaging();
    return res.status(400).json({ error: `Could not restore photos (your collection was not changed): ${err.message}` });
  }

  const yoyoCols = new Set(db.prepare('PRAGMA table_info(yoyos)').all().map((c) => c.name));
  const photoCols = new Set(db.prepare('PRAGMA table_info(photos)').all().map((c) => c.name));
  const videoCols = new Set(db.prepare('PRAGMA table_info(videos)').all().map((c) => c.name));
  const fieldCols = new Set(db.prepare('PRAGMA table_info(field_defs)').all().map((c) => c.name));
  // Only columns this schema has are inserted, and only those are passed as
  // parameters: a backup from a newer build (or the Apple apps) can carry
  // different columns, and an unmatched named parameter would refuse the restore.
  const insertFrom = (table, cols, row) => {
    const keys = Object.keys(row).filter((k) => cols.has(k));
    const params = Object.fromEntries(keys.map((k) => [k, row[k]]));
    return db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((k) => `@${k}`).join(', ')})`)
      .run(params);
  };

  // Linked videos exist only on the web, so a backup without a videos table
  // (an Apple app publish) keeps the site's videos on whichever yoyos — matched
  // by uuid, ignoring case — the backup still contains.
  const keptVideos = backupHasVideos ? [] : db.prepare(
    `SELECT v.*, y.uuid AS yoyo_uuid FROM videos v JOIN yoyos y ON y.id = v.yoyo_id WHERE y.deleted_at IS NULL`
  ).all();
  let videosKept = 0;

  // Yoyos on the site that the backup doesn't mention are kept as tombstones
  // (deleted_at set), so a phone or tablet that syncs with this site learns
  // they're gone instead of pushing them back. Compared without case: the
  // Apple apps write UPPERCASE uuids, the web and Android lower-case.
  const backupUuids = new Set(yoyoRows.map((r) => String(r.uuid || '').toLowerCase()).filter(Boolean));
  const vanished = db.prepare("SELECT uuid, deleted_at FROM yoyos WHERE uuid IS NOT NULL AND uuid != ''").all()
    .filter((r) => !backupUuids.has(String(r.uuid).toLowerCase()));
  // Those already in the trash stay there whole, so an Apple app publish doesn't
  // take away the chance to restore something deleted here.
  const keptTrash = trashedRows().filter((r) => r.uuid && !backupUuids.has(String(r.uuid).toLowerCase())).map((row) => ({
    row,
    photos: db.prepare('SELECT * FROM photos WHERE yoyo_id = ?').all(row.id),
    videos: db.prepare('SELECT * FROM videos WHERE yoyo_id = ?').all(row.id),
  }));
  const keptTrashUuids = new Set(keptTrash.map(({ row }) => row.uuid));

  // The wishlist exists only on the web, so a backup from before it (or an
  // Apple app publish) says nothing about it. Yoyos in both keep their flag.
  // Wishlist yoyos an Apple app publish doesn't mention stay, photos included:
  // the app never knew them, so their absence isn't a deletion. A web backup
  // (it has a settings table) still replaces everything.
  const siteWishlist = backupHasWishlist ? []
    : db.prepare('SELECT * FROM yoyos WHERE wishlist = 1 AND deleted_at IS NULL').all();
  const keptWishlist = settingRows ? [] : siteWishlist
    .filter((r) => !backupUuids.has(String(r.uuid).toLowerCase()))
    .map((r) => ({ row: r, photos: db.prepare('SELECT * FROM photos WHERE yoyo_id = ?').all(r.id) }));
  const keptUuids = new Set(keptWishlist.map((k) => k.row.uuid));

  try {
    db.transaction(() => {
      db.prepare('DELETE FROM yoyos').run(); // cascades to photos and videos
      for (const r of yoyoRows) insertFrom('yoyos', yoyoCols, r);
      for (const p of photoRows) insertFrom('photos', photoCols, p);
      for (const v of videoRows) insertFrom('videos', videoCols, v);
      const flag = db.prepare(`UPDATE yoyos SET wishlist = 1
        WHERE lower(uuid) = lower(?) AND in_hand = 0 AND trim(sale_status) = ''`);
      for (const r of siteWishlist) flag.run(r.uuid);
      for (const { row: { id, ...y }, photos } of keptWishlist) {
        const yoyoId = insertFrom('yoyos', yoyoCols, y).lastInsertRowid; // its old id may be taken now
        for (const { id: _id, ...p } of photos) insertFrom('photos', photoCols, { ...p, yoyo_id: yoyoId });
      }
      const idByUuid = db.prepare('SELECT id FROM yoyos WHERE lower(uuid) = lower(?) AND deleted_at IS NULL');
      for (const { yoyo_uuid, id, ...v } of keptVideos) {
        const target = yoyo_uuid && idByUuid.get(yoyo_uuid);
        if (!target) continue;
        insertFrom('videos', videoCols, { ...v, yoyo_id: target.id });
        videosKept++;
      }
      const now = nowSql();
      const tomb = db.prepare('INSERT INTO yoyos (uuid, deleted_at, updated_at) VALUES (?, ?, ?)');
      for (const r of vanished) if (!keptTrashUuids.has(r.uuid) && !keptUuids.has(r.uuid)) tomb.run(r.uuid, r.deleted_at || now, now);
      const rowByUuid = db.prepare('SELECT id FROM yoyos WHERE uuid = ?');
      const taken = (table, uuid) => !!db.prepare(`SELECT 1 FROM ${table} WHERE lower(uuid) = lower(?)`).get(uuid);
      for (const { row: { id, ...row }, photos, videos } of keptTrash) {
        insertFrom('yoyos', yoyoCols, row);
        const yoyo_id = rowByUuid.get(row.uuid).id;
        for (const { id: _id, ...p } of photos) if (!taken('photos', p.uuid)) insertFrom('photos', photoCols, { ...p, yoyo_id });
        for (const { id: _id, ...v } of videos) if (!taken('videos', v.uuid)) insertFrom('videos', videoCols, { ...v, yoyo_id });
      }
      if (fieldRows) {
        db.prepare('DELETE FROM field_defs').run();
        for (const f of fieldRows) insertFrom('field_defs', fieldCols, f);
      }
      if (settingRows) {
        const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
        for (const r of settingRows) put.run(r.key, String(r.value ?? ''));
      }
      // No cases in the backup (an app publish, or an older backup): the site's stay.
      if (caseRows) replaceCases(db, caseRows);
      // Every row gets a fresh change-feed position above anything a device has
      // already seen, so sync clients re-pull the whole (replaced) collection.
      for (const row of db.prepare('SELECT id FROM yoyos ORDER BY updated_at, id').all()) {
        db.prepare('UPDATE yoyos SET rev = ? WHERE id = ?').run(nextRev(), row.id);
      }
      restoreEvents(backupEvents, insertFrom);
    })();
  } catch (err) {
    cleanStaging();
    return res.status(400).json({ error: `Could not restore that backup (your collection was not changed): ${err.message}` });
  }

  // The database is in; now the staged photo files. Overwriting a file of the
  // same name is expected (it's the same photo).
  let photoFiles = 0;
  for (const name of staged) {
    try { fs.renameSync(path.join(staging, name), uploadPath(name)); photoFiles++; }
    catch (err) { console.error('restore: could not move', name, err.message); }
  }
  cleanStaging();

  // A backup made before the uuid column existed restores rows without one —
  // give those a stable id so the unique index holds and they can sync later.
  backfillUuids(db);
  backfillPhotoUuids(db);

  res.json({
    yoyos: yoyoRows.length, photos: photoRows.length, videos: videoRows.length + videosKept, videosKept, wishlistKept: keptWishlist.length, photoFiles,
    skipped: { photoRows: photoRowsIn - photoRows.length, videoRows: videoRowsIn - videoRows.length, files: filesSkipped },
    ...restoredEventCounts(backupEvents),
  });
}

// ---- Multer / error handling ----
app.use((err, req, res, _next) => {
  console.error(err);
  // Multer aborts a multipart request the moment a part violates a limit or the
  // fileFilter, but it does NOT remove the files it already wrote for earlier
  // parts — without this sweep every rejected upload leaves orphans in uploads/.
  const written = [];
  if (req.file) written.push(req.file);
  if (Array.isArray(req.files)) written.push(...req.files);
  else if (req.files && typeof req.files === 'object') {
    for (const list of Object.values(req.files)) written.push(...list);
  }
  for (const f of written) {
    if (f?.filename) fs.rm(path.join(UPLOAD_DIR, f.filename), { force: true }, () => {});
  }
  res.status(400).json({ error: err.message || 'Something went wrong' });
});

const server = app.listen(PORT, () => {
  // The bound port, not PORT: with PORT=0 the system picks a free one (the
  // test helper relies on reading it from this line).
  console.log(`🪀  Yoyo collection running at http://localhost:${server.address().port}`);
  // A public READ_ONLY site with no password has no owner: nobody can sign in,
  // so nobody can restore or edit from the browser. Usually that's the
  // intent, but say so, since it's easy to set up by accident.
  if (READ_ONLY && !LOGIN_ENABLED) {
    console.warn('⚠️  READ_ONLY is on and ADMIN_PASSWORD is not set: nobody can sign in, so nobody can edit, back up or restore from the browser. Set ADMIN_PASSWORD to manage the site while visitors keep the read-only view.');
  }
  if (!READ_ONLY && !LOGIN_ENABLED && !AUTH_USER && !DEMO_MODE) {
    console.warn('⚠️  No ADMIN_PASSWORD or AUTH_USER is set: anyone who can reach this server can edit, back up and restore. Fine on your own computer; set ADMIN_PASSWORD before putting it on the internet.');
  }
  // Heal quietly after boot: titles for videos saved before oEmbed lookups
  // existed (posters self-heal lazily on render instead).
  setImmediate(() => backfillVideoTitles().catch((e) => console.warn('title backfill:', e.message)));
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `\n⚠️  Port ${PORT} is already in use — the app may already be running in another window.\n` +
      `   • Open http://localhost:${PORT} to use it, or\n` +
      `   • Stop the other instance:  lsof -ti:${PORT} | xargs kill\n` +
      `   • Or start on a different port:  PORT=3001 npm start\n`
    );
  } else {
    console.error('Server failed to start:', err);
  }
  process.exit(1);
});

// Docker, systemd and Ctrl+C all ask nicely first. Let requests in hand finish,
// then close the database so its write-ahead log is folded back in. A request
// that outlasts the grace period (Docker kills after 10 seconds) is cut off.
const SHUTDOWN_GRACE_MS = 8000;
let stopping = false;
function shutDown() {
  if (stopping) return;
  stopping = true;
  const finish = () => {
    try { db.close(); } catch (err) { console.error('closing the database:', err.message); }
    process.exit(0);
  };
  server.close(finish);
  setTimeout(finish, SHUTDOWN_GRACE_MS).unref();
}
process.on('SIGTERM', shutDown);
process.on('SIGINT', shutDown);
