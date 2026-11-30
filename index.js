require('dotenv').config();

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const http = require('node:http');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const { Server } = require('socket.io');
const helmet = require('helmet');
const { createProxyMiddleware } = require('http-proxy-middleware');

const { requireAuth, requireAdmin } = require('./lib/auth');
const db = require('./lib/db');
const userStore = require('./lib/userStore');
const servers = require('./lib/servers');
const nodes = require('./lib/nodes');
const nodeState = require('./lib/nodeState');
const botApi = require('./lib/botApi');
const botManager = require('./lib/botManager');
const { isRateLimited, recordAttempt, clearAttempts, hit } = require('./lib/rateLimiter');

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;

// Refuse to boot with insecure defaults rather than silently running unprotected.
if (!ADMIN_PASSWORD) {
  console.error('FATAL: ADMIN_PASSWORD is not set. Create a .env file (see .env.example) or set it in your host\'s environment variables.');
  process.exit(1);
}
if (!process.env.MONGODB_URI) {
  console.error('FATAL: MONGODB_URI is not set. Add your MongoDB connection string as a variable (see .env.example).');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && !process.env.DATA_ENCRYPTION_KEY) {
  console.error('FATAL: DATA_ENCRYPTION_KEY is not set. It is required in production so that saved Minecraft passwords stay readable if SESSION_SECRET ever changes. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}
if (!SESSION_SECRET) {
  console.error('FATAL: SESSION_SECRET is not set. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer);
nodes.attach(io);

app.set('trust proxy', 1); // required for secure cookies behind Railway/most PaaS reverse proxies

// ---------------------------------------------------------------------------
// Security headers. Pages get a strict CSP: scripts only from this origin plus a
// per-request nonce for the few inline <script> blocks (landing page, boot data).
// Inline styles are allowed because the pages use style="" attributes throughout.
// The prismarine-viewer page (proxied at /viewer, same-origin iframe) gets its own,
// looser policy because its bundle uses web workers and blobs.
// ---------------------------------------------------------------------------
const prod = process.env.NODE_ENV === 'production';
const nonceOf = (req, res) => `'nonce-${res.locals.cspNonce}'`;
const mainHelmet = helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", nonceOf],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameSrc: ["'self'"],
      frameAncestors: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      ...(prod ? { upgradeInsecureRequests: [] } : {})
    }
  },
  crossOriginEmbedderPolicy: false
});
const viewerHelmet = helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", 'ws:', 'wss:', 'blob:', 'data:'],
      frameAncestors: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
});
app.use((req, res, next) => {
  res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
  return (req.path === '/viewer' || req.path.startsWith('/viewer/') ? viewerHelmet : mainHelmet)(req, res, next);
});

app.use(express.json({ limit: '20kb' }));
app.get('/health', (req, res) => res.json({ ok: true }));

const sessionMiddleware = session({
  name: 'aurora.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    clientPromise: db.connect(),
    dbName: process.env.MONGODB_DB || 'aurora',
    collectionName: 'sessions',
    ttl: 60 * 60 * 24 * 7 // seconds, matches cookie maxAge below
  }),
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 24 * 7
  }
});
app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return res.status(400).json({ error: 'Username and password are required' });
  if (isRateLimited(`login:${ip}`)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });

  let authedUser = null;
  try {
    authedUser = await userStore.verifyUser(username, password);
  } catch (err) {
    console.error('Login lookup failed:', err.message);
    return res.status(500).json({ error: 'Login failed, please try again' });
  }

  if (!authedUser) {
    recordAttempt(`login:${ip}`);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  clearAttempts(`login:${ip}`);
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: 'Login failed, please try again' });
    req.session.user = authedUser;
    req.session.save(saveErr => {
      if (saveErr) return res.status(500).json({ error: 'Login failed, please try again' });
      res.json({ user: authedUser });
    });
  });
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ user: req.session.user });
});

// ---------------------------------------------------------------------------
// Admin: user management (public sign-up exists only while the admin has switched it on)
// ---------------------------------------------------------------------------
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  res.json({ users: await userStore.listUsers() });
});

app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || password.length < 6) {
    return res.status(400).json({ error: 'Username and a password of at least 6 characters are required' });
  }
  try {
    const user = await userStore.createUser(username.trim(), password);
    res.json({ user });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:username', requireAuth, requireAdmin, async (req, res) => {
  const { username } = req.params;
  const target = await userStore.findUser(username);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.role === 'admin') return res.status(400).json({ error: 'The admin account cannot be removed' });
  for (const s of await servers.deleteForOwner(target.username)) await removeBot(s);
  const removed = await userStore.deleteUser(target.username); // also deletes their stored login sessions
  // Cut off anything they still have open: live dashboards keep their socket until it is closed.
  const lower = target.username.toLowerCase();
  for (const sock of io.of('/').sockets.values()) if (sock.user?.username.toLowerCase() === lower) sock.disconnect(true);
  res.json({ removed });
});

// ---------------------------------------------------------------------------
// Registration, servers (bots), nodes and access codes
// ---------------------------------------------------------------------------
app.get('/api/public-config', async (req, res) => res.json({ registrationOpen: await servers.registrationOpen() }));

app.post('/api/auth/register', async (req, res) => {
  const ip = req.ip || 'unknown', signupLimit = { max: 10, windowMs: 3600e3 };
  if (isRateLimited(`register:${ip}`, signupLimit)) return res.status(429).json({ error: 'Too many sign-up attempts from this network. Try again later.' });
  if (!(await servers.registrationOpen())) return res.status(403).json({ error: 'Registration is currently closed.' });
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || password.length < 6) return res.status(400).json({ error: 'Choose a username and a password of at least 6 characters' });
  if (password.length > userStore.MAX_PASSWORD_LENGTH) return res.status(400).json({ error: `Password must be at most ${userStore.MAX_PASSWORD_LENGTH} characters` });
  recordAttempt(`register:${ip}`, signupLimit); // counted before the (expensive) bcrypt hash, whether or not it succeeds
  try {
    const user = await userStore.createUser(username.trim(), password);
    const sessionUser = { username: user.username, role: user.role };
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Account created, please sign in' });
      req.session.user = sessionUser;
      req.session.save(() => res.json({ user: sessionUser }));
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

const view = (s, nodeName, status) => ({ status: status || 'offline', id: s._id, name: s.name, plan: s.plan, label: servers.PLANS[s.plan].label, viewer: servers.PLANS[s.plan].viewer, until: s.until, createdAt: s.createdAt, suspended: s.suspended, active: servers.isActive(s), node: nodeName });
const mine = async req => (await servers.listForOwner(req.session.user.username));

let nnCache = { at: 0, v: {} };
async function nodeNames() { // node names rarely change, so don't hit the database on every page load
  if (Date.now() - nnCache.at < 30000) return nnCache.v;
  nnCache = { at: Date.now(), v: Object.fromEntries((await servers.listNodes()).map(n => [n.id, n.name])) };
  return nnCache.v;
}
function statusOf(s) {
  if (s.nodeId === 'local') return botManager.get(s._id)?.state.status || 'offline';
  if (!nodeState.sockets.has(s.nodeId)) return 'node offline';
  return nodeState.stats.get(s.nodeId)?.statuses?.[s._id] || 'offline';
}
const serversHtml = fs.readFileSync(path.join(__dirname, 'public', 'servers.html'), 'utf8');
const landingHtml = fs.readFileSync(path.join(__dirname, 'public', 'landing.html'), 'utf8');
// Inline <script> blocks only run when they carry this request's CSP nonce.
const withNonce = (html, res) => html.replace(/<script(?=[\s>])/g, `<script nonce="${res.locals.cspNonce}"`);
// The bot list is written into the page itself, so it appears on first paint without a second request.
async function sendServersPage(req, res, list) {
  const [mineList, names] = await Promise.all([list || servers.listForOwner(req.session.user.username), nodeNames()]);
  const boot = { servers: mineList.map(s => view(s, names[s.nodeId], statusOf(s))), current: req.session.serverId || null };
  res.set('Cache-Control', 'no-store').type('html').send(withNonce(serversHtml.replace('<!--BOOT-->', '<script>window.__BOOT=' + JSON.stringify(boot).replace(/</g, '\\u003c') + '</script>'), res));
}

app.get('/api/servers', requireAuth, async (req, res) => {
  const names = await nodeNames();
  res.json({ servers: (await mine(req)).map(s => view(s, names[s.nodeId], statusOf(s))), current: req.session.serverId || null });
});
app.get('/api/servers/current', requireAuth, async (req, res) => {
  const s = req.session.serverId && await servers.getServer(req.session.serverId);
  if (!s || s.ownerLower !== req.session.user.username.toLowerCase()) return res.status(404).json({ error: 'No bot selected' });
  res.json(view(s));
});
app.post('/api/servers/:id/select', requireAuth, async (req, res) => {
  const s = await servers.getServer(req.params.id);
  if (!s || s.ownerLower !== req.session.user.username.toLowerCase()) return res.status(404).json({ error: 'Bot not found' });
  req.session.serverId = s._id;
  req.session.save(() => {
    rehomeSockets(req.sessionID, s._id);
    res.json({ ok: true });
  });
});
app.post('/api/redeem', requireAuth, async (req, res) => {
  const ip = req.ip || 'unknown';
  if (isRateLimited('redeem:' + ip)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  try {
    const s = await servers.redeemCode(req.session.user.username, req.body && req.body.code);
    res.json({ server: view(s) });
  } catch (err) {
    recordAttempt('redeem:' + ip);
    res.status(400).json({ error: err.message });
  }
});

const fail = (res, err, code = 400) => res.status(code).json({ error: err.message });
app.get('/api/admin/nodes', requireAuth, requireAdmin, async (req, res) => res.json({ nodes: await servers.listNodes() }));
app.post('/api/admin/nodes', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await nodes.createNode(req.body && req.body.name, req.body && req.body.maxBots)); } catch (err) { fail(res, err); }
});
app.delete('/api/admin/nodes/:id', requireAuth, requireAdmin, async (req, res) => {
  try { await nodes.deleteNode(req.params.id); res.json({ ok: true }); } catch (err) { fail(res, err); }
});
app.get('/api/admin/servers', requireAuth, requireAdmin, async (req, res) => {
  const names = await nodeNames();
  res.json({ servers: (await servers.listAll()).map(s => ({ ...view(s, names[s.nodeId], statusOf(s)), owner: s.owner })) });
});
app.post('/api/admin/servers', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ server: await servers.createServer(req.body || {}) }); } catch (err) { fail(res, err); }
});
app.post('/api/admin/servers/:id/suspend', requireAuth, requireAdmin, async (req, res) => {
  try {
    const suspended = await servers.toggleSuspend(req.params.id);
    if (suspended) { const s = await servers.getServer(req.params.id); if (s) runOn(s, 'action', 'stop', {}).catch(() => {}); }
    res.json({ suspended });
  } catch (err) { fail(res, err, 404); }
});
app.post('/api/admin/servers/:id/renew', requireAuth, requireAdmin, async (req, res) => {
  try { await servers.renew(req.params.id, req.body && req.body.days); res.json({ ok: true }); } catch (err) { fail(res, err); }
});
app.delete('/api/admin/servers/:id', requireAuth, requireAdmin, async (req, res) => {
  const s = await servers.getServer(req.params.id);
  if (s) await removeBot(s);
  res.json({ removed: await servers.deleteServer(req.params.id) });
});
app.get('/api/admin/codes', requireAuth, requireAdmin, async (req, res) => res.json({ codes: await servers.listCodes() }));
app.post('/api/admin/codes', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ codes: await servers.createCodes(req.body || {}) }); } catch (err) { fail(res, err); }
});
app.post('/api/admin/codes/:code/toggle', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ disabled: await servers.toggleCode(req.params.code) }); } catch (err) { fail(res, err, 404); }
});
app.get('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => res.json({ registrationOpen: await servers.registrationOpen() }));
app.post('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  await servers.setRegistrationOpen(req.body && req.body.registrationOpen); res.json({ registrationOpen: await servers.registrationOpen() });
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------
app.get('/register', async (req, res) => {
  if (req.session.user) return res.redirect('/');
  if (!(await servers.registrationOpen())) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'public', 'register.html'));
});

app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/admin', requireAuth, requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/servers', requireAuth, (req, res) => sendServersPage(req, res));

app.get('/', async (req, res) => {
  // The same URL shows different pages depending on login, so never cache it.
  res.set({ 'Cache-Control': 'no-store, must-revalidate', Vary: 'Cookie' });
  const user = req.session?.user;
  if (!user) return res.type('html').send(withNonce(landingHtml, res));
  const list = await servers.listForOwner(user.username);
  if (req.session.serverId && list.some(s => s._id === req.session.serverId)) return res.sendFile(path.join(__dirname, 'public', 'index.html'));
  if (list.length === 1) { req.session.serverId = list[0]._id; return req.session.save(() => res.sendFile(path.join(__dirname, 'public', 'index.html'))); }
  sendServersPage(req, res, list); // none or several: pick / redeem
});

// The page shells are served by the guarded routes above; don't also expose them as plain static files.
const SHELLS = { '/index.html': '/', '/landing.html': '/', '/servers.html': '/', '/admin.html': '/admin', '/register.html': '/register', '/login.html': '/login' };
app.use((req, res, next) => (SHELLS[req.path.toLowerCase()] ? res.redirect(302, SHELLS[req.path.toLowerCase()]) : next()));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '10m', setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));

// ---------------------------------------------------------------------------
// Bot control API — each request acts on the bot (server) this session has
// selected, wherever it runs: on this panel's own node, or on a remote node.
// ---------------------------------------------------------------------------
function runOn(s, kind, action, body) {
  if (s.nodeId === 'local') return Promise.resolve(botApi.handle(botManager.getOrCreate(s._id, io), kind, action, body));
  return nodes.rpc(s.nodeId, { id: s._id, config: db.getBot(s._id), kind, action, body });
}
async function removeBot(s) {
  if (s.nodeId === 'local') botManager.remove(s._id);
  else await nodes.rpc(s.nodeId, { id: s._id, kind: 'delete' }).catch(() => {});
}
async function selectedServer(req) {
  const s = req.session.serverId && await servers.getServer(req.session.serverId);
  return s && s.ownerLower === req.session.user.username.toLowerCase() ? s : null;
}
// Per-user limiter (falls back to the IP) for the bot-control endpoints.
const limit = (name, opts) => (req, res, next) =>
  hit(`${name}:${req.session?.user?.username?.toLowerCase() || req.ip}`, opts)
    ? res.status(429).json({ error: 'Slow down a little and try again in a moment.' })
    : next();
async function dispatchTo(req, res, kind, action, body) {
  const s = await selectedServer(req);
  if (!s) return res.status(409).json({ error: 'No bot selected', code: 'NO_SERVER' });
  const r = await runOn(s, kind, action, body);
  res.status(r.status).json(r.json);
}

app.get('/api/state', requireAuth, (req, res) => dispatchTo(req, res, 'state'));
app.post('/api/chat', requireAuth, limit('chat', { max: 15, windowMs: 10e3 }), (req, res) => dispatchTo(req, res, 'chat', null, req.body));
app.post('/api/config', requireAuth, limit('config', { max: 10, windowMs: 60e3 }), (req, res) => dispatchTo(req, res, 'config', null, req.body));
app.post('/api/route/:action', requireAuth, (req, res) => dispatchTo(req, res, 'route', req.params.action, req.body));

app.post('/api/action/:action', requireAuth, async (req, res) => {
  const { action } = req.params;
  if (action === 'start' || action === 'reconnect') {
    const s = await selectedServer(req);
    if (!s) return res.status(409).json({ error: 'No bot selected', code: 'NO_SERVER' });
    if (!servers.isActive(s)) return res.status(403).json({ error: 'This bot is suspended or its time has run out. Contact the admin on Discord.' });
  }
  return dispatchTo(req, res, 'action', action);
});

app.post('/api/viewer/:action', requireAuth, async (req, res) => {
  const s = await selectedServer(req);
  if (!s) return res.status(409).json({ error: 'No bot selected', code: 'NO_SERVER' });
  if (req.params.action === 'start') {
    if (!servers.isActive(s)) return res.status(403).json({ error: 'This bot is suspended or its time has run out. Contact the admin on Discord.' });
    if (!servers.PLANS[s.plan]?.viewer) return res.status(403).json({ error: 'The live 3D view needs a Pro or Premium plan.' });
    if (s.nodeId !== 'local') return res.status(400).json({ error: 'The live 3D view is only available on the main node for now.' });
  }
  return dispatchTo(req, res, 'viewer', req.params.action);
});

// ---------------------------------------------------------------------------
// Socket.io — authenticated via the same session cookie, each socket only
// joins its own user's private room.
// ---------------------------------------------------------------------------
io.use((socket, next) => {
  const user = socket.request.session?.user;
  if (!user) return next(new Error('unauthorized'));
  socket.user = user;
  next();
});

io.on('connection', async socket => {
  try {
    const sid = socket.request.session?.serverId, s = sid && await servers.getServer(sid);
    if (!s || s.ownerLower !== socket.user.username.toLowerCase()) return socket.disconnect();
    if (!socket.connected) return;
    socket.data.serverId = s._id;
    socket.join(`bot:${s._id}`);
    const snap = (await runOn(s, 'snapshot')).json;
    if (!snap.state) return; // node offline: the dashboard keeps its last known state
    socket.emit('state', snap.state);
    socket.emit('history', snap.logs);
    socket.emit('versions', snap.versions);
    socket.emit('route', snap.route);
  } catch (err) {
    console.error('Socket setup failed:', err.message);
    socket.disconnect();
  }
});

// The selected bot lives in the shared login session, so picking another bot in
// one tab changes what every other tab's buttons control. Move those tabs' sockets
// out of the old bot's room and tell them to reload, so a tab never shows bot A's
// console while its buttons act on bot B.
function rehomeSockets(sessionId, serverId) {
  for (const sock of io.of('/').sockets.values()) {
    if (sock.request.sessionID !== sessionId || sock.data.serverId === serverId) continue;
    if (sock.data.serverId) sock.leave(`bot:${sock.data.serverId}`);
    sock.data.serverId = null;
    sock.emit('switched', { id: serverId });
  }
}

// ---------------------------------------------------------------------------
// Live 3D viewer — each connected bot runs its own prismarine-viewer server
// on a loopback-only internal port. We proxy it through the single public
// port so it works behind Railway/any PaaS without exposing extra ports.
// ---------------------------------------------------------------------------
function getViewerProxyForUser(username) {
  const bot = botManager.get(username);
  if (!bot?.viewerPort) return null;
  if (bot._viewerProxy && bot._viewerProxyPort === bot.viewerPort) return bot._viewerProxy;
  bot._viewerProxy = createProxyMiddleware({
    target: `http://127.0.0.1:${bot.viewerPort}`,
    changeOrigin: true,
    ws: true,
    pathRewrite: { '^/viewer': '' }
  });
  bot._viewerProxyPort = bot.viewerPort;
  return bot._viewerProxy;
}

// Everything about /viewer is checked against the database on every request: a
// signed-in session, ownership of the selected bot, an active (not suspended or
// expired) bot, and a plan that includes the viewer.
async function viewerTarget(sess) {
  const user = sess?.user;
  if (!user || !sess.serverId) return null;
  const s = await servers.getServer(sess.serverId);
  if (!s || s.ownerLower !== user.username.toLowerCase()) return null;
  if (!servers.isActive(s) || servers.PLANS[s.plan]?.viewer !== true) return null;
  return s;
}

app.use('/viewer', requireAuth, async (req, res, next) => {
  const s = await viewerTarget(req.session);
  if (!s) return res.status(403).send('The live view is not available for this bot.');
  const proxy = getViewerProxyForUser(s._id);
  if (!proxy) return res.status(503).send('Live view is not available yet. Start the bot and wait for it to connect.');
  return proxy(req, res, next);
});

// Express doesn't forward WebSocket 'upgrade' events to middleware on its
// own, so we handle it manually — reusing the same session cookie to figure
// out which user's (and therefore which internal port's) viewer to proxy to.
httpServer.on('upgrade', (request, socket, head) => {
  if (!request.url.startsWith('/viewer')) return; // let socket.io's own listener handle the rest
  socket.on('error', () => {});
  const origin = request.headers.origin;
  if (origin) { // browsers always send Origin on WebSocket handshakes: refuse other sites
    let host = null;
    try { host = new URL(origin).host; } catch { /* malformed */ }
    if (host !== request.headers.host) { socket.destroy(); return; }
  }
  const fakeRes = { getHeader() {}, setHeader() {}, end() {}, writeHead() {}, on() {}, once() {}, emit() {} };
  sessionMiddleware(request, fakeRes, async err => {
    try {
      const s = err ? null : await viewerTarget(request.session);
      const proxy = s ? getViewerProxyForUser(s._id) : null;
      if (!proxy) { socket.destroy(); return; }
      proxy.upgrade(request, socket, head);
    } catch {
      socket.destroy();
    }
  });
});

let telemetryTimer = null, enforceTimer = null; // assigned once the panel is configured, below
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('Shutting down, disconnecting all bots...');
  setTimeout(() => process.exit(code || 1), 8000).unref(); // never hang on a stuck connection
  clearInterval(telemetryTimer); clearInterval(enforceTimer);
  for (const bot of botManager.all()) {
    try { bot.stop(); } catch (err) { console.error(err); }
  }
  try { io.close(); } catch { /* not listening yet */ }
  await new Promise(resolve => setTimeout(resolve, 300)); // let the quit packets go out
  try { await db.close(); } catch (err) { console.error('Could not flush the database cleanly:', err.message); code = code || 1; }
  process.exit(code);
}
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));
// After an uncaught exception the process may be in an inconsistent state, so
// log it, save what can be saved and exit; the host (Railway, systemd, ...) restarts it.
process.on('uncaughtException', err => { console.error('Uncaught exception:', err); shutdown(1); });
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

// 404 handler (must come after every route)
app.use((req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

// Last resort for errors thrown inside routes (Express 5 forwards rejected async handlers here).
app.use((err, req, res, next) => {
  console.error('Request failed:', req.method, req.path, err.message);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api')) return res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : 'Something went wrong' });
  res.status(err.status || 500).type('text').send('Something went wrong');
});

const panelPort = Number(process.env.PORT || process.env.PANEL_PORT || 3000);
telemetryTimer = setInterval(() => { for (const bot of botManager.all()) bot.updateTelemetry(); }, 1000);
// Stop bots that are suspended or out of time (on this node or a remote one).
// Only those servers are fetched, not the whole collection.
const stoppedRemote = new Set();
let enforcing = false;
enforceTimer = setInterval(async () => {
  if (enforcing) return; // a slow node must not make runs pile up
  enforcing = true;
  try {
    const inactive = await servers.listInactive();
    const ids = new Set(inactive.map(s => s._id));
    for (const id of stoppedRemote) if (!ids.has(id)) stoppedRemote.delete(id); // active again: stop it next time it lapses
    for (const s of inactive) {
      if (s.nodeId === 'local') {
        const b = botManager.get(s._id);
        if (b && b.state.status !== 'offline') { b.addLog('This bot is suspended or its time has run out, so it was stopped', 'warning'); b.stop(); }
      } else if (!stoppedRemote.has(s._id)) {
        const r = await runOn(s, 'action', 'stop', {});
        if (r.status === 200) stoppedRemote.add(s._id);
      }
    }
  } catch { /* try again next minute */ } finally { enforcing = false; }
}, 60000);

db.init().then(() => servers.init()).then(() => {
  httpServer.listen(panelPort, process.env.PANEL_HOST || '0.0.0.0', () => {
    console.log(`Control panel running on port ${panelPort}`);
    console.log(`Admin login: ${ADMIN_USERNAME}`);
  });
}).catch(err => {
  console.error('FATAL: startup failed:', err.message);
  process.exit(1);
});
