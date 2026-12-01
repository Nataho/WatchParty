import { exec } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { AdminAuth, DEFAULT_ADMIN_PASSWORD, DEFAULT_ADMIN_USERNAME } from './lib/admin-auth.js';
import { FileManager } from './lib/files.js';
import { VideoLibrary } from './lib/library.js';
import { PartyHub, publicVideo } from './lib/party-hub.js';
import { ResumeStore } from './lib/resume.js';
import { UploadManager } from './lib/uploads.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const VIDEOS_DIR = path.resolve(
  process.env.WATCHPARTY_VIDEOS_DIR?.trim() || path.join(__dirname, 'videos'),
);
const DATA_DIR = path.resolve(
  process.env.WATCHPARTY_DATA_DIR?.trim() || path.join(__dirname, 'data'),
);
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '0.0.0.0';
const OPEN_BROWSER = !process.argv.includes('--no-open') && process.env.NO_OPEN !== '1';
const EPISODE_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const BASE_PATH = normalizeBasePath(process.env.WATCHPARTY_BASE_PATH);
const PUBLIC_URL = normalizePublicUrl(process.env.WATCHPARTY_PUBLIC_URL, BASE_PATH);
const BASE_HREF = `${BASE_PATH || ''}/`;
const ADMIN_COOKIE_PATH = cookiePathFor(BASE_PATH, PUBLIC_URL);
const PUBLIC_CONFIG = { basePath: BASE_PATH, publicUrl: PUBLIC_URL };
const INDEX_HTML = injectBase(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'), 'app');
const ADMIN_HTML = injectBase(fs.readFileSync(path.join(PUBLIC_DIR, 'admin.html'), 'utf8'), 'admin');

fs.mkdirSync(VIDEOS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const logger = {
  log: (...args) => console.log('[watchparty]', ...args),
  warn: (...args) => console.warn('[watchparty]', ...args),
  error: (...args) => console.error('[watchparty]', ...args),
};

const library = new VideoLibrary(VIDEOS_DIR, DATA_DIR, logger);
const resumeStore = new ResumeStore(DATA_DIR, logger);
const hub = new PartyHub({ resumeStore, logger });
const adminAuth = new AdminAuth(DATA_DIR, logger);
const uploads = new UploadManager({ dataDir: DATA_DIR, videosDir: VIDEOS_DIR, library, logger });
const files = new FileManager({ videosDir: VIDEOS_DIR, library, hub, logger });

await resumeStore.init();
await library.init();
await adminAuth.init();
await uploads.init();

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
if (BASE_PATH) {
  app.use((req, _res, next) => {
    req.url = stripBasePath(req.url);
    next();
  });
}
app.use(express.json({ limit: '128kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'watchparty', network: networkInfo(PORT) });
});

app.get('/api/videos', async (req, res, next) => {
  try {
    const videos = await library.scan();
    res.json({
      videos: videos.map((video) => videoResponse(video, resumeStore.get(video.fingerprint))),
      folders: library.listFolders(),
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/folders', async (req, res, next) => {
  try {
    await library.scan();
    res.json({ folders: library.listFolders() });
  } catch (err) {
    next(err);
  }
});

app.get('/api/videos/:id', async (req, res, next) => {
  try {
    await library.scan();
    const video = library.get(req.params.id);
    if (!video) {
      res.status(404).json({ error: 'Video not found. Put an MP4 in the videos folder and refresh.' });
      return;
    }
    res.json({ video: videoResponse(video, resumeStore.get(video.fingerprint)) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/videos/:id/file', async (req, res, next) => {
  try {
    let video = library.get(req.params.id);
    if (!video) {
      await library.scan();
      video = library.get(req.params.id);
    }
    if (!video) {
      res.status(404).json({ error: 'Video not found' });
      return;
    }

    res.sendFile(
      video.path,
      {
        headers: {
          'Content-Type': video.mime,
          'Cache-Control': 'private, max-age=3600',
        },
      },
      (err) => {
        if (!err) return;
        if (err.code === 'ECONNABORTED' || res.headersSent) return;
        next(err);
      },
    );
  } catch (err) {
    next(err);
  }
});

app.post('/api/parties', async (req, res, next) => {
  try {
    const body = req.body || {};
    await library.scan();
    const video =
      (body.videoPath ? library.getByPath(String(body.videoPath)) : null) ||
      library.get(body.videoId);

    if (!video) {
      res.status(404).json({ error: 'Video not found. Refresh the movie list and try again.' });
      return;
    }

    const queue = buildPartyQueue(video);
    const party = hub.create(video, {
      hostName: body.hostName,
      startAt: body.startAt,
      queue,
    });
    const queueIndex = queue.findIndex((item) => item.relativePath === video.relativePath);
    logger.log(
      `party ${party.code} created for "${video.relativePath}" (${queue.length} in playlist)`,
    );
    res.status(201).json({
      code: party.code,
      hostToken: party.hostToken,
      video: publicVideo(video),
      queue: {
        index: Math.max(0, queueIndex),
        total: queue.length,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/parties/:code', (req, res) => {
  const info = hub.info(req.params.code);
  if (!info) {
    res.status(404).json({ error: 'Party not found or already ended.' });
    return;
  }
  res.json(info);
});

// ---------- uploads ----------

app.post('/api/uploads', async (req, res, next) => {
  try {
    const result = await uploads.create(req.body || {});
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/api/uploads/:id', async (req, res, next) => {
  try {
    res.json(await uploads.status(req.params.id));
  } catch (err) {
    next(err);
  }
});

app.patch(
  '/api/uploads/:id',
  express.raw({ type: 'application/octet-stream', limit: '4mb' }),
  async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: 'Expected an application/octet-stream chunk.' });
        return;
      }
      const result = await uploads.appendChunk(req.params.id, Number(req.query.offset), req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

app.post('/api/uploads/:id/complete', async (req, res, next) => {
  try {
    const result = await uploads.complete(req.params.id);
    const video = result.video;
    res.json({
      upload: {
        name: result.name,
        relativePath: result.relativePath,
        folder: result.folder,
        size: result.size,
      },
      video: video ? videoResponse(video, resumeStore.get(video.fingerprint)) : null,
    });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/uploads/:id', async (req, res, next) => {
  try {
    res.json(await uploads.cancel(req.params.id));
  } catch (err) {
    next(err);
  }
});

// ---------- admin auth ----------

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

function loginAllowed(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return true;
  if (entry.resetAt <= Date.now()) {
    loginAttempts.delete(ip);
    return true;
  }
  return entry.count < LOGIN_MAX_ATTEMPTS;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

app.post('/api/admin/login', async (req, res) => {
  if (req.get('x-wp-admin') !== '1') {
    res.status(403).json({ error: 'Missing admin request header.' });
    return;
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!loginAllowed(ip)) {
    res.status(429).json({ error: 'Too many login attempts. Wait five minutes and try again.' });
    return;
  }

  const { username, password } = req.body || {};
  const ok = await adminAuth.verify(username, password);
  if (!ok) {
    recordLoginFailure(ip);
    res.status(401).json({ error: 'Invalid username or password.' });
    return;
  }

  loginAttempts.delete(ip);
  const token = adminAuth.createSession();
  setAdminCookie(req, res, token);
  res.json({
    ok: true,
    username: adminAuth.username,
    defaultPassword: adminAuth.isDefaultPassword(),
  });
});

app.post('/api/admin/logout', (req, res) => {
  for (const token of getCookies(req, 'wp_admin')) adminAuth.destroySession(token);
  res.clearCookie('wp_admin', { path: ADMIN_COOKIE_PATH });
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => {
  const token = findAdminToken(req);
  const authenticated = Boolean(token);
  res.json({
    authenticated,
    username: authenticated ? adminAuth.username : null,
    defaultPassword: authenticated ? adminAuth.isDefaultPassword() : false,
  });
});

function requireAdmin(req, res, next) {
  const token = findAdminToken(req);
  if (!token) {
    res.status(401).json({ error: 'Admin login required.' });
    return;
  }
  if (req.method !== 'GET' && req.get('x-wp-admin') !== '1') {
    res.status(403).json({ error: 'Missing admin request header.' });
    return;
  }
  req.adminToken = token;
  next();
}

app.use('/api/admin', requireAdmin);

app.get('/api/admin/tree', async (req, res, next) => {
  try {
    const tree = await files.tree();
    res.json({
      ...tree,
      username: adminAuth.username,
      defaultPassword: adminAuth.isDefaultPassword(),
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/folders', async (req, res, next) => {
  try {
    const result = await files.createFolder(req.body || {});
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/rename', async (req, res, next) => {
  try {
    res.json(await files.rename(req.body || {}));
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/move', async (req, res, next) => {
  try {
    res.json(await files.move(req.body || {}));
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/copy', async (req, res, next) => {
  try {
    res.json(await files.copy(req.body || {}));
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/delete', async (req, res, next) => {
  try {
    res.json(await files.remove(req.body || {}));
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/password', async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    await adminAuth.changePassword(currentPassword, newPassword);
    adminAuth.clearSessions(req.adminToken);
    res.json({ ok: true, defaultPassword: false });
  } catch (err) {
    next(err);
  }
});

// ---------- admin page + static app ----------

function sendHtml(res, html) {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(html);
}

app.get(['/', '/index.html'], (req, res) => sendHtml(res, INDEX_HTML));
app.get(['/admin', '/admin.html'], (req, res) => sendHtml(res, ADMIN_HTML));

app.use(
  express.static(PUBLIC_DIR, {
    setHeaders: (res, filePath) => {
      if (/\.(?:html|js|css)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);

app.get('/party/:code', (req, res) => {
  res.redirect(`${BASE_PATH || ''}/#/party/${String(req.params.code || '').toUpperCase()}`);
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  const status = Number(err.status) || 500;
  if (status >= 500) logger.error('request failed:', err);

  if (res.headersSent) {
    next(err);
    return;
  }

  const body = {
    error: status >= 500 ? 'The server hit an unexpected error.' : err.message,
  };
  if (err.received != null) body.received = err.received;
  res.status(status).json(body);
});

const server = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 64 * 1024,
  perMessageDeflate: false,
});

server.on('upgrade', (req, socket, head) => {
  const url = stripBasePath(req.url || '');
  const pathname = url.split('?')[0];

  if (pathname !== '/ws') {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }

  socket.on('error', () => socket.destroy());
  req.url = url;
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => hub.handleConnection(ws));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logger.error(`Port ${PORT} is already in use. Set PORT to something else and try again.`);
  } else {
    logger.error('server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const urls = lanUrls(PORT);
  const localUrl = `http://localhost:${PORT}${BASE_HREF}`;
  console.log('');
  console.log('  Watch Party is running');
  console.log(`  Local:    ${localUrl}`);
  if (BASE_PATH) console.log(`  Base:     ${BASE_PATH}`);
  if (PUBLIC_URL) console.log(`  Public:   ${PUBLIC_URL}/`);
  for (const item of urls) {
    console.log(`  Network:  ${item.url}${BASE_HREF}  (${item.name})`);
  }
  console.log(`  Admin:    ${localUrl}admin`);
  console.log(`  Videos:   ${VIDEOS_DIR}`);
  console.log(`  Data:     ${DATA_DIR}`);
  console.log('');
  if (adminAuth.isDefaultPassword()) {
    console.log(
      `  Admin login: ${DEFAULT_ADMIN_USERNAME} / ${DEFAULT_ADMIN_PASSWORD} - change it in the admin page.`,
    );
    console.log('');
  }
  console.log('  Put MP4 files in the videos folder, then refresh the movie list.');
  console.log('  Press Ctrl+C to stop.');
  console.log('');

  if (OPEN_BROWSER && process.platform === 'win32') {
    exec(`start "" "${localUrl}"`, { windowsHide: true }, () => {});
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.log(`shutting down (${signal})...`);
  hub.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => {
  logger.error('unhandled rejection:', err);
});

function videoResponse(video, resume) {
  return {
    id: video.id,
    name: video.name,
    relativePath: video.relativePath,
    folder: video.folder,
    size: video.size,
    mime: video.mime,
    mtime: video.mtimeMs,
    resume: resume
      ? {
          resumeAt: resume.resumeAt,
          position: resume.position,
          reason: resume.reason,
          updatedAt: resume.updatedAt,
        }
      : null,
  };
}

function buildPartyQueue(video) {
  if (!video.folder) return [video];

  const items = library
    .list()
    .filter((item) => item.folder === video.folder)
    .sort((a, b) => EPISODE_COLLATOR.compare(a.name, b.name));

  if (!items.some((item) => item.id === video.id)) items.push(video);
  return items;
}

function normalizeBasePath(value) {
  let raw = String(value || '').trim();
  if (!raw || raw === '/') return '';

  raw = raw.replace(/\/+$/, '');
  if (!raw.startsWith('/')) raw = `/${raw}`;

  const segments = raw.split('/').filter(Boolean);
  if (
    !segments.length ||
    segments.some((segment) => segment === '.' || segment === '..' || !/^[A-Za-z0-9._~-]+$/.test(segment))
  ) {
    throw new Error('WATCHPARTY_BASE_PATH must be a URL path such as /watchparty.');
  }

  return `/${segments.join('/')}`;
}

function normalizePublicUrl(value, basePath) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('WATCHPARTY_PUBLIC_URL must be a full http:// or https:// URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('WATCHPARTY_PUBLIC_URL must use http:// or https://.');
  }
  if (url.search || url.hash) {
    throw new Error('WATCHPARTY_PUBLIC_URL must not include a query string or hash.');
  }

  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (basePath && pathname !== basePath) {
    throw new Error('WATCHPARTY_PUBLIC_URL must end with WATCHPARTY_BASE_PATH.');
  }

  url.pathname = pathname;
  return url.href.replace(/\/$/, '');
}

function cookiePathFor(basePath, publicUrl) {
  if (basePath) return basePath;
  if (!publicUrl) return '/';
  try {
    return new URL(publicUrl).pathname.replace(/\/+$/, '') || '/';
  } catch {
    return '/';
  }
}

function stripBasePath(url) {
  if (!BASE_PATH || !url) return url;
  if (url === BASE_PATH) return '/';
  if (url.startsWith(`${BASE_PATH}?`)) return `/${url.slice(BASE_PATH.length)}`;
  if (url.startsWith(`${BASE_PATH}/`)) return url.slice(BASE_PATH.length);
  return url;
}

function injectBase(html, page) {
  if (!html.includes('<head>')) throw new Error('The app HTML has no <head> block.');
  const config = JSON.stringify(PUBLIC_CONFIG).replaceAll('<', '\\u003c');

  if (BASE_PATH) {
    const injection = `<base href="${BASE_HREF}">
    <script>window.__WATCHPARTY__ = ${config};</script>`;
    return html.replace('<head>', `<head>\n    ${injection}`);
  }

  // With no configured base path, let the browser use the URL it was served
  // from. A proxy may strip a prefix (Tailscale does), so the server cannot
  // see the path that the browser needs for assets and API calls.
  const dynamicBase = `<script>
    (function () {
      var path = location.pathname || '/';
      if (${JSON.stringify(page)} === 'admin') {
        path = path.replace(/\\/+$/, '');
        var index = path.lastIndexOf('/');
        path = index < 0 ? '/' : path.slice(0, index + 1);
      } else if (/\\/index\\.html?$/i.test(path)) {
        path = path.replace(/\\/index\\.html?$/i, '/');
      } else if (path.charAt(path.length - 1) !== '/') {
        path += '/';
      }
      var base = document.createElement('base');
      base.href = path;
      document.head.insertBefore(base, document.head.firstChild);
    })();
  </script>`;
  const injection = `${dynamicBase}
    <script>window.__WATCHPARTY__ = ${config};</script>`;
  return html.replace('<head>', `<head>\n    ${injection}`);
}

function getCookies(req, name) {
  const header = req.headers.cookie;
  if (!header) return [];
  const values = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf('=');
    if (separator < 0 || trimmed.slice(0, separator) !== name) continue;
    const value = trimmed.slice(separator + 1);
    try {
      values.push(decodeURIComponent(value));
    } catch {
      values.push(value);
    }
  }
  return values;
}

function findAdminToken(req) {
  return getCookies(req, 'wp_admin').find((token) => adminAuth.validateSession(token)) || null;
}

function setAdminCookie(req, res, token) {
  res.cookie('wp_admin', token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: Boolean(req.secure),
    path: ADMIN_COOKIE_PATH,
    maxAge: 12 * 60 * 60 * 1000,
  });
}

function lanUrls(port) {
  const result = [];
  const seen = new Set();
  const interfaces = os.networkInterfaces();

  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (seen.has(address.address)) continue;
      seen.add(address.address);
      result.push({
        url: `http://${address.address}:${port}`,
        name,
        address: address.address,
      });
    }
  }

  return result;
}

function networkInfo(port) {
  const urls = lanUrls(port);
  const preferred =
    urls.find((item) => /wi-?fi|wlan/i.test(item.name)) ||
    urls.find((item) => item.address.startsWith('192.168.')) ||
    urls.find((item) => !/tailscale|zerotier|vethernet|virtualbox|vmware/i.test(item.name)) ||
    urls[0] ||
    null;

  return {
    urls,
    preferred: preferred?.url || null,
  };
}
