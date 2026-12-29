'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pty = require('node-pty');
const { WebSocketServer, WebSocket } = require('ws');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const ENV_FILE = path.join(ROOT_DIR, '.env');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(ENV_FILE);

if (!process.env.TERM_PASSWORD) {
  const generated = crypto.randomBytes(18).toString('base64url');
  process.env.TERM_PASSWORD = generated;
  try {
    fs.writeFileSync(
      ENV_FILE,
      `# Generated automatically by xterm-web\nTERM_PASSWORD=${generated}\nHOST=127.0.0.1\nPORT=7681\n`,
      { mode: 0o600 }
    );
    console.log(`[auth] Generated password and saved to ${ENV_FILE} (mode 0600)`);
  } catch (err) {
    console.warn(`[auth] Could not write ${ENV_FILE}: ${err.message}`);
  }
}

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 7681);
const PASSWORD = process.env.TERM_PASSWORD;
const TOTP_SECRET = (process.env.TERM_TOTP_SECRET || '').replace(/\s+/g, '').toUpperCase();
const TOTP_ENABLED = Boolean(TOTP_SECRET);
const TOTP_STEP_SEC = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const DEFAULT_SHELL = process.env.TERM_SHELL || process.env.SHELL || '/bin/bash';
const DEFAULT_CWD = process.env.TERM_CWD || os.homedir();
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 12);
const MAX_SCROLLBACK = 512 * 1024; // 512 KB per session
const SHELL_INTEGRATION_BASH = path.join(ROOT_DIR, 'shell-integration.bash');
const AUTH_COOKIE = 'xterm_sid';
const TRUST_COOKIE = 'xterm_trust';
const AUTH_STATE_FILE = path.join(ROOT_DIR, '.auth-state.json');
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const TRUST_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

// Pre-hash password for constant-time comparisons
const PASSWORD_HASH = crypto.createHash('sha256').update(PASSWORD).digest();

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val)).digest('hex');
}

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = String(input).toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character in TERM_TOTP_SECRET');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

const TOTP_KEY = TOTP_ENABLED ? base32Decode(TOTP_SECRET) : null;
let lastAcceptedTotpStep = -1;

function hotpCode(keyBuf, counter) {
  const counterBuf = Buffer.alloc(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i--) {
    counterBuf[i] = Number(c & 0xffn);
    c >>= 8n;
  }
  const hmac = crypto.createHmac('sha1', keyBuf).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binCode % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

function verifyTotp(candidate) {
  if (!TOTP_ENABLED || typeof candidate !== 'string') return false;
  const clean = candidate.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const candBuf = Buffer.from(clean, 'utf8');
  const currentStep = Math.floor(Date.now() / 1000 / TOTP_STEP_SEC);
  for (const delta of [0, -1, 1]) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const expectedBuf = Buffer.from(hotpCode(TOTP_KEY, step), 'utf8');
    if (crypto.timingSafeEqual(candBuf, expectedBuf)) {
      // Single-use replay protection
      if (step <= lastAcceptedTotpStep) return false;
      lastAcceptedTotpStep = step;
      return true;
    }
  }
  return false;
}

// Persistent auth tokens & trusted device hashes: sha256(token) -> expiresAt
const authTokens = new Map();
const trustedDevices = new Map();

function loadAuthState() {
  if (!fs.existsSync(AUTH_STATE_FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(AUTH_STATE_FILE, 'utf8'));
    const now = Date.now();
    if (raw && typeof raw.sessions === 'object') {
      for (const [k, exp] of Object.entries(raw.sessions)) {
        if (typeof exp === 'number' && exp > now) authTokens.set(k, exp);
      }
    }
    if (raw && typeof raw.trustedDevices === 'object') {
      for (const [k, exp] of Object.entries(raw.trustedDevices)) {
        if (typeof exp === 'number' && exp > now) trustedDevices.set(k, exp);
      }
    }
  } catch (err) {
    console.warn(`[auth] Could not read ${AUTH_STATE_FILE}: ${err.message}`);
  }
}

function saveAuthState() {
  const now = Date.now();
  const data = { sessions: {}, trustedDevices: {} };
  for (const [k, exp] of authTokens.entries()) {
    if (exp > now) data.sessions[k] = exp;
  }
  for (const [k, exp] of trustedDevices.entries()) {
    if (exp > now) data.trustedDevices[k] = exp;
  }
  try {
    fs.writeFileSync(AUTH_STATE_FILE, JSON.stringify(data), { mode: 0o600 });
  } catch (err) {
    console.warn(`[auth] Could not write ${AUTH_STATE_FILE}: ${err.message}`);
  }
}

loadAuthState();

// Failed login tracker: ip -> { count, resetAt }
const failedLogins = new Map();
// Terminal sessions: id -> session object
const sessions = new Map();
let nextSessionNum = 1;

const STATIC_FILES = new Map([
  ['/', { file: path.join(PUBLIC_DIR, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: path.join(PUBLIC_DIR, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: path.join(PUBLIC_DIR, 'styles.css'), type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: path.join(PUBLIC_DIR, 'app.js'), type: 'application/javascript; charset=utf-8' }],
  ['/vendor/xterm.js', { file: path.join(ROOT_DIR, 'node_modules/@xterm/xterm/lib/xterm.js'), type: 'application/javascript; charset=utf-8' }],
  ['/vendor/xterm.css', { file: path.join(ROOT_DIR, 'node_modules/@xterm/xterm/css/xterm.css'), type: 'text/css; charset=utf-8' }],
  ['/vendor/addon-search.js', { file: path.join(ROOT_DIR, 'node_modules/@xterm/addon-search/lib/addon-search.js'), type: 'application/javascript; charset=utf-8' }],
  ['/vendor/addon-webgl.js', { file: path.join(ROOT_DIR, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.js'), type: 'application/javascript; charset=utf-8' }],
  ['/vendor/codicon.ttf', { file: path.join(ROOT_DIR, 'node_modules/@vscode/codicons/dist/codicon.ttf'), type: 'font/ttf' }],
]);

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self' data:;"
  );
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function isSecureRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function getClientIp(req) {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function isAuthenticated(req) {
  const cookies = parseCookies(req);
  const token = cookies[AUTH_COOKIE];
  if (!token) return false;
  const hash = sha256Hex(token);
  const expiresAt = authTokens.get(hash);
  if (!expiresAt) return false;
  if (expiresAt < Date.now()) {
    authTokens.delete(hash);
    saveAuthState();
    return false;
  }
  return true;
}

function isDeviceTrusted(req) {
  if (!TOTP_ENABLED) return true;
  const cookies = parseCookies(req);
  const token = cookies[TRUST_COOKIE];
  if (!token) return false;
  const hash = sha256Hex(token);
  const expiresAt = trustedDevices.get(hash);
  if (!expiresAt) return false;
  if (expiresAt < Date.now()) {
    trustedDevices.delete(hash);
    saveAuthState();
    return false;
  }
  return true;
}

function verifyPassword(candidate) {
  if (typeof candidate !== 'string') return false;
  const candidateHash = crypto.createHash('sha256').update(candidate).digest();
  return crypto.timingSafeEqual(PASSWORD_HASH, candidateHash);
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return Boolean(hostHeader) && originHost === hostHeader;
}

function readJsonBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function clampDim(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeName(name, fallback) {
  if (typeof name !== 'string') return fallback;
  const trimmed = name.trim().slice(0, 40);
  return trimmed || fallback;
}

function appendScrollback(session, chunk) {
  session.scrollback += chunk;
  if (session.scrollback.length > MAX_SCROLLBACK) {
    session.scrollback = session.scrollback.slice(session.scrollback.length - MAX_SCROLLBACK);
  }
}

// Strip terminal capability/status queries before replaying scrollback so xterm
// does not emit stale replies (e.g. DECRQM $y, OSC 11 rgb, CPR R) into the live PTY.
function sanitizeScrollback(data) {
  if (!data) return data;
  return data
    .replace(/\x1b\[\?\d+(?:;\d+)*\$p/g, '')
    .replace(/\x1b\]1[012];\?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[\??[56]n/g, '')
    .replace(/\x1b\[[>?]?0?c/g, '')
    .replace(/\x1b\[>0?q/g, '')
    .replace(/\x1b\[\?u/g, '');
}

function broadcast(session, payloadObj) {
  const msg = JSON.stringify(payloadObj);
  for (const ws of session.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(msg);
    }
  }
}

function serializeSession(session) {
  return {
    id: session.id,
    name: session.name,
    pid: session.pid,
    cols: session.cols,
    rows: session.rows,
    alive: session.alive,
    exitCode: session.exitCode,
    createdAt: session.createdAt,
  };
}

function createSession({ name, cols, rows } = {}) {
  if (sessions.size >= MAX_SESSIONS) {
    throw new Error(`Maximum of ${MAX_SESSIONS} sessions reached`);
  }

  const id = crypto.randomBytes(8).toString('hex');
  const num = nextSessionNum++;
  const sessionName = sanitizeName(name, `bash ${num}`);
  const safeCols = clampDim(cols, 20, 400, 100);
  const safeRows = clampDim(rows, 5, 200, 30);

  const env = { ...process.env };
  delete env.TERM_PASSWORD;
  delete env.TERM_TOTP_SECRET;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';

  const isBash = path.basename(DEFAULT_SHELL).includes('bash');
  const useIntegration =
    isBash && process.env.DISABLE_SHELL_INTEGRATION !== '1' && fs.existsSync(SHELL_INTEGRATION_BASH);
  const shellArgs = useIntegration ? ['--rcfile', SHELL_INTEGRATION_BASH, '-i'] : isBash ? ['-l'] : [];
  const ptyProcess = pty.spawn(DEFAULT_SHELL, shellArgs, {
    name: 'xterm-256color',
    cols: safeCols,
    rows: safeRows,
    cwd: DEFAULT_CWD,
    env,
  });

  const session = {
    id,
    name: sessionName,
    pty: ptyProcess,
    pid: ptyProcess.pid,
    cols: safeCols,
    rows: safeRows,
    alive: true,
    exitCode: null,
    createdAt: new Date().toISOString(),
    scrollback: '',
    clients: new Set(),
  };

  ptyProcess.onData((data) => {
    appendScrollback(session, data);
    broadcast(session, { type: 'output', data });
  });

  ptyProcess.onExit(({ exitCode, signal }) => {
    session.alive = false;
    session.exitCode = exitCode;
    broadcast(session, { type: 'exit', exitCode, signal });
  });

  sessions.set(id, session);
  return session;
}

function destroySession(id) {
  const session = sessions.get(id);
  if (!session) return false;
  sessions.delete(id);
  for (const ws of session.clients) {
    try {
      ws.close(1000, 'Session closed');
    } catch {}
  }
  session.clients.clear();
  if (session.alive) {
    try {
      session.pty.kill();
    } catch {}
  }
  return true;
}

function makeCookieHeader(name, token, maxAgeSec, secure) {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function checkRateLimit(ip) {
  const now = Date.now();
  const rec = failedLogins.get(ip);
  if (!rec || rec.resetAt < now) return { allowed: true, retryAfter: 0 };
  if (rec.count >= LOGIN_MAX_FAILS) {
    return { allowed: false, retryAfter: Math.ceil((rec.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfter: 0 };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  let rec = failedLogins.get(ip);
  if (!rec || rec.resetAt < now) {
    rec = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    failedLogins.set(ip, rec);
  }
  rec.count += 1;
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'Bad request' });
  }

  const pathname = url.pathname;

  // Health endpoint (non-sensitive)
  if (pathname === '/health' && req.method === 'GET') {
    return sendJson(res, 200, { status: 'ok', sessions: sessions.size });
  }

  // Auth status
  if (pathname === '/api/auth/status' && req.method === 'GET') {
    const trusted = isDeviceTrusted(req);
    return sendJson(res, 200, {
      authenticated: isAuthenticated(req),
      totpEnabled: TOTP_ENABLED,
      totpRequired: TOTP_ENABLED && !trusted,
      trustDays: Math.round(TRUST_TTL_MS / (24 * 60 * 60 * 1000)),
      hostname: os.hostname(),
      user: os.userInfo().username,
      shell: DEFAULT_SHELL,
    });
  }

  // Login
  if (pathname === '/api/login' && req.method === 'POST') {
    if (!isSameOrigin(req)) {
      return sendJson(res, 403, { error: 'Cross-origin request rejected' });
    }
    const ip = getClientIp(req);
    const rate = checkRateLimit(ip);
    if (!rate.allowed) {
      return sendJson(
        res,
        429,
        { error: `Too many failed attempts. Try again in ${rate.retryAfter}s.` },
        { 'Retry-After': String(rate.retryAfter) }
      );
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    const alreadyTrusted = isDeviceTrusted(req);

    if (!verifyPassword(body.password)) {
      recordFailedLogin(ip);
      console.warn(`[auth] Failed password attempt from ${ip}`);
      return sendJson(res, 401, {
        error: 'Invalid password',
        totpRequired: TOTP_ENABLED && !alreadyTrusted,
      });
    }

    if (TOTP_ENABLED && !alreadyTrusted) {
      const code = typeof body.totp === 'string' ? body.totp.trim() : '';
      if (!code) {
        return sendJson(res, 401, {
          error: 'Enter the 6-digit code from Microsoft Authenticator',
          totpRequired: true,
        });
      }
      if (!verifyTotp(code)) {
        recordFailedLogin(ip);
        console.warn(`[auth] Failed TOTP attempt from ${ip}`);
        return sendJson(res, 401, {
          error: 'Invalid or already used authenticator code',
          totpRequired: true,
        });
      }
    }

    failedLogins.delete(ip);
    const secure = isSecureRequest(req);
    const trustDevice = body.trustDevice !== false;
    const useLongSession = trustDevice || (TOTP_ENABLED && alreadyTrusted);
    const sessionTtlMs = useLongSession ? TRUST_TTL_MS : SESSION_TTL_MS;

    const sessionToken = crypto.randomBytes(32).toString('hex');
    authTokens.set(sha256Hex(sessionToken), Date.now() + sessionTtlMs);
    const setCookies = [
      makeCookieHeader(AUTH_COOKIE, sessionToken, Math.floor(sessionTtlMs / 1000), secure),
    ];

    if (TOTP_ENABLED && trustDevice) {
      // Reuse valid existing trust token or mint a fresh 7-day device token
      const trustToken = crypto.randomBytes(32).toString('hex');
      const existingTrust = parseCookies(req)[TRUST_COOKIE];
      if (existingTrust) trustedDevices.delete(sha256Hex(existingTrust));
      trustedDevices.set(sha256Hex(trustToken), Date.now() + TRUST_TTL_MS);
      setCookies.push(makeCookieHeader(TRUST_COOKIE, trustToken, Math.floor(TRUST_TTL_MS / 1000), secure));
    }

    saveAuthState();
    return sendJson(
      res,
      200,
      { ok: true, trusted: useLongSession },
      { 'Set-Cookie': setCookies }
    );
  }

  // Logout
  if (pathname === '/api/logout' && req.method === 'POST') {
    const cookies = parseCookies(req);
    const token = cookies[AUTH_COOKIE];
    let dirty = false;
    if (token && authTokens.delete(sha256Hex(token))) dirty = true;
    const setCookies = [makeCookieHeader(AUTH_COOKIE, '', 0, isSecureRequest(req))];

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {}
    if (body && body.revokeTrust === true) {
      const trustTok = cookies[TRUST_COOKIE];
      if (trustTok && trustedDevices.delete(sha256Hex(trustTok))) dirty = true;
      setCookies.push(makeCookieHeader(TRUST_COOKIE, '', 0, isSecureRequest(req)));
    }
    if (dirty) saveAuthState();
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setCookies });
  }

  // Protected session API
  if (pathname.startsWith('/api/')) {
    if (!isAuthenticated(req)) {
      return sendJson(res, 401, { error: 'Authentication required' });
    }
    if (req.method !== 'GET' && !isSameOrigin(req)) {
      return sendJson(res, 403, { error: 'Cross-origin request rejected' });
    }

    if (pathname === '/api/sessions' && req.method === 'GET') {
      const list = Array.from(sessions.values()).map(serializeSession);
      return sendJson(res, 200, { sessions: list });
    }

    if (pathname === '/api/sessions' && req.method === 'POST') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const session = createSession(body);
        return sendJson(res, 201, { session: serializeSession(session) });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([a-f0-9]+)$/);
    if (sessionMatch) {
      const id = sessionMatch[1];
      const session = sessions.get(id);
      if (!session) {
        return sendJson(res, 404, { error: 'Session not found' });
      }

      if (req.method === 'PATCH') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        session.name = sanitizeName(body.name, session.name);
        return sendJson(res, 200, { session: serializeSession(session) });
      }

      if (req.method === 'DELETE') {
        destroySession(id);
        return sendJson(res, 200, { ok: true });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  // Static files
  if (req.method === 'GET' || req.method === 'HEAD') {
    const asset = STATIC_FILES.get(pathname);
    if (asset) {
      fs.readFile(asset.file, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': asset.type,
          'Cache-Control': pathname === '/' || pathname.endsWith('.html') ? 'no-store' : 'public, max-age=3600',
        });
        res.end(req.method === 'HEAD' ? undefined : data);
      });
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024, // 1 MB
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!isSameOrigin(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!isAuthenticated(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const sessionId = url.searchParams.get('sessionId');
  const session = sessions.get(sessionId);
  if (!session) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, session);
  });
});

wss.on('connection', (ws, req, session) => {
  ws.isAlive = true;
  session.clients.add(ws);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // Replay buffered output so refresh/reconnect preserves recent context
  // without triggering stale terminal query replies back into the live PTY
  if (session.scrollback) {
    ws.send(JSON.stringify({ type: 'output', data: sanitizeScrollback(session.scrollback), replay: true }));
  }
  if (!session.alive) {
    ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode, signal: null }));
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
      return;
    }

    if (msg.type === 'input' && typeof msg.data === 'string' && session.alive) {
      session.pty.write(msg.data);
      return;
    }

    if (msg.type === 'resize' && session.alive) {
      const cols = clampDim(msg.cols, 20, 400, session.cols);
      const rows = clampDim(msg.rows, 5, 200, session.rows);
      if (cols !== session.cols || rows !== session.rows) {
        session.cols = cols;
        session.rows = rows;
        try {
          session.pty.resize(cols, rows);
        } catch {}
      }
    }
  });

  ws.on('close', () => {
    session.clients.delete(ws);
  });

  ws.on('error', () => {
    session.clients.delete(ws);
  });
});

// Keepalive ping/pong every 25s so reverse proxies keep WS open
const heartbeat = setInterval(() => {
  for (const session of sessions.values()) {
    for (const ws of session.clients) {
      if (!ws.isAlive) {
        session.clients.delete(ws);
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }
}, 25000);
heartbeat.unref();

// Periodic expired token & rate-limit cleanup
const cleanup = setInterval(() => {
  const now = Date.now();
  let dirty = false;
  for (const [hash, expiresAt] of authTokens.entries()) {
    if (expiresAt < now) {
      authTokens.delete(hash);
      dirty = true;
    }
  }
  for (const [hash, expiresAt] of trustedDevices.entries()) {
    if (expiresAt < now) {
      trustedDevices.delete(hash);
      dirty = true;
    }
  }
  if (dirty) saveAuthState();
  for (const [ip, rec] of failedLogins.entries()) {
    if (rec.resetAt < now) failedLogins.delete(ip);
  }
}, 5 * 60 * 1000);
cleanup.unref();

function shutdown() {
  clearInterval(heartbeat);
  clearInterval(cleanup);
  for (const id of Array.from(sessions.keys())) {
    destroySession(id);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`xterm-web listening on http://${HOST}:${PORT}`);
  console.log(`Host: ${os.hostname()} | User: ${os.userInfo().username} | Shell: ${DEFAULT_SHELL}`);
  console.log(`Auth: password + ${TOTP_ENABLED ? 'TOTP (7-day trusted devices enabled)' : 'no TOTP'}`);
});
