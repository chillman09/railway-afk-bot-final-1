const db = require('./db');
const mineflayer = require('mineflayer');
const minecraftData = require('minecraft-data');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { SocksClient } = require('socks');
const { allocatePort, releasePort } = require('./viewerPorts');
const connectThrottle = require('./connectThrottle');
const { runSpawnerDebug } = require('./spawnerDebug');

// FIX: prismarine-viewer's bundled client only ships texture/model data for
// a small hardcoded list of releases. If the bot's actual server version
// (e.g. a snapshot string, or anything outside that list) doesn't resolve,
// its own client-side code crashes with the unhelpful alert "null is not
// supported". We clamp to the closest version it actually supports before
// handing the bot off to it, with a hard fallback so this can never be null.
const VIEWER_FALLBACK_VERSION = '1.21.4';

// The 3D viewer needs the native `canvas` module. Load it lazily so the bot,
// console and routes still work on servers where canvas could not be built.
let viewerLib;
function loadViewer() {
  if (viewerLib === undefined) {
    try {
      viewerLib = {
        start: require('prismarine-viewer').mineflayer,
        getVersion: require('prismarine-viewer/viewer/lib/version').getVersion
      };
    } catch (err) {
      console.warn('Live 3D view disabled:', err.message.split('\n')[0]);
      viewerLib = null;
    }
  }
  return viewerLib;
}

function clampVersionForViewer(version) {
  try {
    return loadViewer().getVersion(version) || VIEWER_FALLBACK_VERSION;
  } catch {
    return VIEWER_FALLBACK_VERSION;
  }
}

function wrapBotForViewer(bot) {
  return new Proxy(bot, {
    get(target, prop, receiver) {
      if (prop === 'version') return clampVersionForViewer(target.version);
      return Reflect.get(target, prop, receiver);
    }
  });
}

function createProxyConnector(proxyAddress, targetHost, targetPort) {
  if (!proxyAddress) return undefined;

  const proxyUrl = new URL(proxyAddress);
  if (proxyUrl.protocol !== 'socks5:' && proxyUrl.protocol !== 'socks5h:') {
    throw new Error('MC_PROXY must use a socks5:// or socks5h:// URL');
  }
  if (!proxyUrl.hostname || !proxyUrl.port) {
    throw new Error('MC_PROXY must include a proxy hostname and port');
  }

  return client => {
    SocksClient.createConnection({
      proxy: {
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port),
        type: 5,
        userId: proxyUrl.username ? decodeURIComponent(proxyUrl.username) : undefined,
        password: proxyUrl.password ? decodeURIComponent(proxyUrl.password) : undefined
      },
      command: 'connect',
      destination: { host: targetHost, port: targetPort }
    }).then(({ socket }) => {
      client.setSocket(socket);
      client.emit('connect');
    }).catch(error => client.emit('error', error));
  };
}

// AFK movement must never break or place blocks: inside a protected claim or an
// AFK pool that only produces dig_error loops and trips anti-cheat.
function createAfkMovements(bot) {
  const movements = new Movements(bot);
  movements.canDig = false;
  movements.allow1by1towers = false;
  movements.scafoldingBlocks = []; // (sic) mineflayer-pathfinder's own spelling: no block placing
  movements.scaffoldingBlocks = [];
  return movements;
}

const allSupportedVersions = minecraftData.supportedVersions.pc;
const PREFERRED_LATEST = '1.21.11';
const latestSupportedIndex = allSupportedVersions.indexOf(PREFERRED_LATEST);
// FIX: if minecraft-data ever drops this exact version string, indexOf returns
// -1 and the old code's slice(0, 0) silently produced an EMPTY version list.
// Fall back to the full supported list instead of quietly breaking the dropdown.
const supportedJavaVersions = latestSupportedIndex === -1
  ? allSupportedVersions.slice()
  : allSupportedVersions.slice(0, latestSupportedIndex + 1);

const MOVEMENT_WATCHDOG_MS = 15000;
const MOVEMENT_STUCK_RETRY_MS = 3000;
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 120000;
const RATE_LIMIT_COOLDOWN_MS = 45000;
const AUTH_COOLDOWN_MS = 5000;          // minimum gap between automatic /login or /register sends
const REPLY_COOLDOWN_MS = 8000;         // global gap between automatic chat/whisper replies
const REPLY_USER_COOLDOWN_MS = 20000;   // gap between auto-replies to the same player
const SPAWNER_DEFAULT_INTERVAL_MIN = 30;
const SPAWNER_WINDOW_TIMEOUT_MS = 6000;
const SPAWNER_SETTLE_MS = 4500;           // post-spawn wait so world + inventory are ready
const SPAWNER_SETTLE_AUTH_MS = 9000;      // longer when an AuthMe login has to happen first
const SPAWNER_CLICK_SETTLE_MS = 500;
const SPAWNER_RETRY_MS = 20000;
// Keep the loot menu open after a successful sale and just re-click the emerald next cycle.
// Verified by the server's "Sold ..." message; falls back to the full open-the-spawner flow. Set SPAWNER_KEEP_OPEN=0 to disable.
const SPAWNER_KEEP_OPEN = process.env.SPAWNER_KEEP_OPEN !== '0';
const MC_NAME = /^[.\w]{1,20}$/;         // Java names (plus a leading '.' for Floodgate/Bedrock players)
const SECRET_COMMANDS = /^\/(login|l|register|reg|changepassword|changepass|unregister)\b/i;

function parseSpawnerInterval(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Slots that belong to the container itself (not the player inventory part of the window).
function containerSlotCount(window) {
  if (Number.isInteger(window.inventoryStart)) return window.inventoryStart;
  return Math.max(0, (window.slots?.length || 0) - 36);
}

function findContainerItem(window, name) {
  if (!window) return -1;
  const end = containerSlotCount(window);
  for (let i = 0; i < end; i += 1) if (window.slots[i]?.name === name) return i;
  return -1;
}

function parseNameList(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/);
  return [...new Set(list.map(v => String(v).trim()).filter(v => MC_NAME.test(v)))].slice(0, 50);
}

class BotSession {
  constructor(username, io) {
    this.ownerUsername = username;
    this.io = io;
    this.room = `bot:${username}`;
    this.bot = null;
    this.shouldRun = false;
    this.proxyFallbackActive = false;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.movementTimers = [];
    this.navigationMode = 'idle';
    this.routeRecording = false;
    this.lastWatchdogPosition = null;
    this.logs = [];
    this._pendingEndResolve = null;
    this._epoch = 0;              // bumped by stop() so an in-flight reconnect() can tell it was cancelled
    this._authSent = { login: false, register: false };
    this._lastAuthAt = 0;
    this._lastReplyAt = 0;
    this._replyAt = new Map();    // player name -> time of our last auto-reply
    this._lastStateSig = '';
    this.viewerPort = null;
    this.spawnerTimer = null;      // single pending timeout (start delay, retry or next interval)
    this._spawnerBusy = false;
    this._relogNext = false;       // set after a failed cycle pair: the next scheduled cycle starts with a fresh login
    this._lootKept = false;        // true while the loot menu is intentionally left open between cycles
    this._spawnerRun = 0;          // id of the cycle holding the lock, so a stale cycle can't release a newer one

    this.owner = username;
    const saved = this._load();

    this.loginPassword = saved.password || '';
    this.route = saved.route || [];
    this.state = {
      status: 'offline',
      host: saved.host || '',
      port: saved.port || 25565,
      username: saved.mcUsername || `${username}_bot`,
      version: saved.version || 'auto',
      useProxy: Boolean(saved.useProxy),
      tpaAcceptAll: Boolean(saved.tpaAcceptAll),
      tpaPlayers: parseNameList(saved.tpaPlayers),
      spawnerFarming: {
        enabled: Boolean(saved.spawnerFarming?.enabled),
        intervalMinutes: parseSpawnerInterval(saved.spawnerFarming?.intervalMinutes) || SPAWNER_DEFAULT_INTERVAL_MIN
      },
      spawnerNextRunAt: null,
      lastEvent: 'Waiting to connect',
      health: null,
      food: null,
      ping: null,
      position: null,
      navigation: 'idle',
      viewerAvailable: false
    };
  }

  _load() {
    return db.getBot(this.owner) || {};
  }

  persist() {
    db.saveBot(this.owner, {
      host: this.state.host,
      port: this.state.port,
      mcUsername: this.state.username,
      version: this.state.version,
      useProxy: this.state.useProxy,
      password: this.loginPassword,
      tpaAcceptAll: this.state.tpaAcceptAll,
      tpaPlayers: this.state.tpaPlayers,
      spawnerFarming: { enabled: this.state.spawnerFarming.enabled, intervalMinutes: this.state.spawnerFarming.intervalMinutes },
      route: this.route
    });
  }

  emit(event, payload) {
    this.io.to(this.room).emit(event, payload);
  }

  // True when at least one browser is subscribed to this bot's room. A bot on a
  // remote node agent cannot tell (its io is a thin forwarder), so it assumes yes.
  _hasListeners() {
    const rooms = this.io?.sockets?.adapter?.rooms;
    return rooms ? (rooms.get(this.room)?.size || 0) > 0 : true;
  }

  // Push the state to the room, but only if somebody is listening and it changed.
  emitState() {
    if (!this._hasListeners()) return;
    const sig = JSON.stringify(this.state);
    if (sig === this._lastStateSig) return;
    this._lastStateSig = sig;
    this.emit('state', this.state);
  }

  addLog(message, level = 'info') {
    const entry = { message, level, time: new Date().toISOString() };
    this.logs.push(entry);
    if (this.logs.length > 150) this.logs.shift();
    this.state.lastEvent = message;
    this.emit('log', entry);
    this.emitState();
    console.log(`[${this.ownerUsername}] ${message}`);
  }

  updateTelemetry() {
    this.state.navigation = this.navigationMode;
    if (this.bot?.entity) {
      this.state.health = Math.round(this.bot.health * 10) / 10;
      this.state.food = Math.round(this.bot.food * 10) / 10;
      this.state.ping = this.bot.player?.ping ?? null;
      this.state.position = `${Math.floor(this.bot.entity.position.x)}, ${Math.floor(this.bot.entity.position.y)}, ${Math.floor(this.bot.entity.position.z)}`;
    } else {
      this.state.health = null;
      this.state.food = null;
      this.state.ping = null;
      this.state.position = null;
    }
    this.emitState(); // no-op while offline and unchanged, or while nobody has the dashboard open
  }

  sendChat(message) {
    if (!this.bot?.entity) {
      this.addLog('Command skipped: bot is not connected', 'warning');
      return false;
    }
    this.bot.chat(message);
    // Never write credentials into the console, stdout or Socket.IO: mask the arguments of auth commands.
    const shown = SECRET_COMMANDS.test(message.trim()) ? message.trim().split(/\s+/)[0] + ' ********' : message;
    this.addLog(`You: ${shown}`, 'command');
    return true;
  }

  // Automatic replies are rate-limited (globally and per player) so two bots, or a
  // chatty player, can never get this one stuck in a reply loop or kicked for spam.
  autoReply(username, send) {
    const now = Date.now();
    if (now - this._lastReplyAt < REPLY_COOLDOWN_MS) return false;
    if (username && now - (this._replyAt.get(username) || 0) < REPLY_USER_COOLDOWN_MS) return false;
    this._lastReplyAt = now;
    if (username) {
      this._replyAt.set(username, now);
      if (this._replyAt.size > 100) for (const [name, at] of this._replyAt) if (now - at > REPLY_USER_COOLDOWN_MS) this._replyAt.delete(name);
    }
    send();
    return true;
  }

  stopMovement() {
    this.movementTimers.forEach(timer => clearTimeout(timer));
    this.movementTimers = [];
    if (this.bot) {
      this.bot.setControlState('forward', false);
      this.bot.setControlState('jump', false);
    }
    if (this.bot?.pathfinder) this.bot.pathfinder.setGoal(null);
  }

  emitRoute() {
    this.emit('route', { recording: this.routeRecording, points: this.route });
  }

  addCheckpoint(label) {
    if (!this.bot?.entity) return false;
    const point = {
      label: label || `Checkpoint ${this.route.length + 1}`,
      x: Math.round(this.bot.entity.position.x * 100) / 100,
      y: Math.round(this.bot.entity.position.y * 100) / 100,
      z: Math.round(this.bot.entity.position.z * 100) / 100
    };
    this.route.push(point);
    this.persist();
    this.addLog(`Route checkpoint saved: ${point.label} (${point.x}, ${point.y}, ${point.z})`, 'success');
    this.emitRoute();
    return true;
  }

  startViewer() {
    if (this.viewerPort) return { ok: true };
    if (!this.bot?.entity) return { ok: false, error: 'Bot is not connected' };
    const viewer = loadViewer();
    if (!viewer) return { ok: false, error: '3D view is not available on this server' };
    let port = null;
    try {
      port = allocatePort();
      this.viewerPort = port;
      viewer.start(wrapBotForViewer(this.bot), { port, firstPerson: false, viewDistance: 4 });
      this.addLog('Live 3D view started', 'success');
      return { ok: true };
    } catch (err) {
      try { this.bot?.viewer?.close?.(); } catch { /* best effort */ }
      if (port !== null) releasePort(port); // don't leak the port when the viewer fails to start
      this.viewerPort = null;
      this.addLog(`Could not start live view: ${err.message}`, 'warning');
      return { ok: false, error: err.message };
    }
  }

  stopViewer() {
    if (this.viewerPort) {
      try { this.bot?.viewer?.close?.(); } catch { /* best effort */ }
      releasePort(this.viewerPort);
      this.viewerPort = null;
      this.addLog('Live 3D view stopped', 'system');
    }
  }

  clearWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  // FIX: dead-man switch. Pathfinder can sometimes neither succeed nor emit a
  // clean failure event (e.g. against certain server anti-cheat/lag spikes).
  // If AFK mode hasn't moved the bot in 15s, force a fresh movement target.
  // DISABLED: the stuck-detection watchdog kept forcing new wander targets, which walked the bot
  // out of claims/away from spawners. AFK wandering still works, it just isn't force-restarted.
  startWatchdog() {
    this.clearWatchdog();
  }

  randomMovement() {
    if (this._spawnerActive() || this._spawnerBusy || !this.bot?.entity || !this.shouldRun || this.navigationMode === 'route') return;
    const x = this.bot.entity.position.x + (Math.random() > 0.5 ? 1 : -1) * (3 + Math.floor(Math.random() * 5));
    const z = this.bot.entity.position.z + (Math.random() > 0.5 ? 1 : -1) * (3 + Math.floor(Math.random() * 5));
    this.navigationMode = 'afk';
    this.bot.pathfinder.setGoal(new goals.GoalNear(x, this.bot.entity.position.y, z, 1));
    this.addLog(`AFK movement target: ${Math.round(x)}, ${Math.round(z)}`, 'system');
  }

  // FIX: A* pathfinding can legitimately fail to find any route at all in a
  // tight AFK pen/cage — every random target ends up unreachable, so the bot
  // keeps "trying" (repeated path_reset) without ever actually moving. After
  // a few consecutive failures, fall back to plain WASD-style walking, which
  // can shuffle around a small enclosed space where A* gives up outright.
  simpleWander() {
    if (this._spawnerActive() || this._spawnerBusy || !this.bot?.entity || !this.shouldRun) return;
    this.navigationMode = 'afk';
    const yaw = Math.random() * Math.PI * 2;
    this.bot.look(yaw, 0, true).catch(() => {});
    this.bot.setControlState('forward', true);
    if (Math.random() < 0.3) this.bot.setControlState('jump', true);
    const walkMs = 700 + Math.floor(Math.random() * 500);
    this.movementTimers.push(setTimeout(() => {
      if (!this.bot) return;
      this.bot.setControlState('forward', false);
      this.bot.setControlState('jump', false);
      this.navigationMode = 'idle';
      if (this.shouldRun) this.movementTimers.push(setTimeout(() => this.attemptMovement(), 1500));
    }, walkMs));
  }

  attemptMovement() {
    if (this._spawnerActive() || this._spawnerBusy) return;
    if ((this._consecutiveFailures || 0) >= 3) {
      this._consecutiveFailures = 0;
      this.addLog('Pathfinding kept failing — trying a simple walk instead', 'system');
      this.simpleWander();
    } else {
      this.randomMovement();
    }
  }

  // ---------------------------------------------------------------------------
  // Spawner farming: open the spawner GUI, click the chest, then the emerald, on a timer.
  // While enabled, all AFK movement / pathfinding is off and the bot stays put.
  // ---------------------------------------------------------------------------
  _spawnerActive() {
    return Boolean(this.state.spawnerFarming?.enabled);
  }

  clearSpawnerTimer() {
    if (this.spawnerTimer) clearTimeout(this.spawnerTimer);
    this.spawnerTimer = null;
    this.state.spawnerNextRunAt = null;
  }

  // Cancels timers AND releases the lock: used whenever the connection goes away.
  _resetSpawner() {
    this.clearSpawnerTimer();
    this._spawnerBusy = false;
    this._lootKept = false;
    this._spawnerRun += 1;
  }

  _scheduleSpawner(delayMs) {
    this.clearSpawnerTimer();
    if (!this.bot || !this._spawnerActive()) return;
    this.state.spawnerNextRunAt = Date.now() + delayMs;
    const bot = this.bot;
    this.spawnerTimer = setTimeout(() => {
      this.spawnerTimer = null;
      this.state.spawnerNextRunAt = null;
      if (this.bot !== bot) return;
      this._spawnerTick(false).catch(err => this.addLog(`Spawner cycle crashed: ${err.message}`, 'error'));
    }, delayMs);
    this.emitState();
  }

  // One scheduled attempt: run a cycle, retry once after 20s on failure, then wait for the next interval.
  async _spawnerTick(isRetry, manual = false) {
    const intervalMs = this.state.spawnerFarming.intervalMinutes * 60 * 1000;
    // Clicks on the spawner block were only accepted shortly after a fresh login in the logs, so after a
    // failed cycle pair the next scheduled cycle reconnects first (the spawn handler then runs the cycle).
    if (!isRetry && !manual && this._relogNext && this._spawnerActive() && Date.now() - (this._spawnedAt || 0) > 60000) {
      this._relogNext = false;
      this.addLog('Previous spawner cycles failed: reconnecting for a fresh login before the next cycle', 'system');
      await this.reconnect();
      return;
    }
    const result = await this.runSpawnerCycle();
    if (result.skipped) {
      if (this._spawnerActive() && this.bot) this._scheduleSpawner(isRetry ? intervalMs : SPAWNER_RETRY_MS);
      return;
    }
    if (!this.bot || !this._spawnerActive()) return;
    if (result.ok) { this._relogNext = false; this._scheduleSpawner(intervalMs); }
    else if (!isRetry) {
      this.addLog(`Spawner cycle failed (${result.error}). Retrying in ${SPAWNER_RETRY_MS / 1000}s...`, 'warning');
      const bot = this.bot;
      this.clearSpawnerTimer();
      this.state.spawnerNextRunAt = Date.now() + SPAWNER_RETRY_MS;
      this.spawnerTimer = setTimeout(() => {
        this.spawnerTimer = null;
        this.state.spawnerNextRunAt = null;
        if (this.bot !== bot) return;
        this._spawnerTick(true).catch(err => this.addLog(`Spawner cycle crashed: ${err.message}`, 'error'));
      }, SPAWNER_RETRY_MS);
      this.emitState();
    } else {
      this._relogNext = true;
      this.addLog(`Spawner retry failed too. Next attempt in ${this.state.spawnerFarming.intervalMinutes} min, starting with a fresh login`, 'warning');
      this._scheduleSpawner(intervalMs);
    }
  }

  // Wait until `predicate()` is true (polled, so it covers both a fresh windowOpen and an
  // in-place slot/title update of the same window) or the timeout passes.
  _waitUntil(bot, predicate, timeoutMs) {
    return new Promise(resolve => {
      const started = Date.now();
      const check = () => {
        if (this.bot !== bot) return resolve(false);
        let done = false;
        try { done = predicate(); } catch { /* window mid-update */ }
        if (done) return resolve(true);
        if (Date.now() - started >= timeoutMs) return resolve(false);
        setTimeout(check, 100);
      };
      check();
    });
  }

  async runSpawnerCycle() {
    const bot = this.bot;
    if (!bot?.entity) return { ok: false, skipped: true, error: 'Bot is not connected' };
    if (this._spawnerBusy) return { ok: false, skipped: true, error: 'A spawner cycle is already running' };
    this._spawnerBusy = true;
    const runId = ++this._spawnerRun;
    let diag = '';
    // Collect server messages that explain a refusal (claims, trust, cooldowns...) while the cycle runs.
    const note = { msgs: [] };
    let soldSeen = false;
    let keepOpen = false;
    const onMsg = m => { const t = String(m).trim(); if (/\bsold\b/i.test(t)) soldSeen = true; if (/claim|trust|protect|permission|cooldown|wait|cannot|can't|not allowed|spawner/i.test(t) && note.msgs.length < 3) note.msgs.push(t.slice(0, 120)); };
    bot.on('messagestr', onMsg);
    try {
      // Freeze in place first: wandering is what moves the bot out of reach / out of the claim.
      this.stopMovement();
      bot.clearControlStates?.();
      bot.setControlState?.('sneak', false);
      bot.deactivateItem?.();
      // Prefer an empty hotbar slot (or a non-food/non-block tool) so right-click opens the GUI instead of eating/placing.
      if (bot.inventory?.slots && typeof bot.setQuickBarSlot === 'function') {
        const slots = [0, 1, 2, 3, 4, 5, 6, 7, 8];
        const emptySlot = slots.find(i => !bot.inventory.slots[36 + i]);
        const safeSlot = emptySlot !== undefined ? emptySlot : slots.find(i => {
          const n = bot.inventory.slots[36 + i]?.name || '';
          return /sword|pickaxe|axe|shovel|hoe|diamond|emerald|stick/i.test(n);
        });
        if (safeSlot !== undefined && bot.quickBarSlot !== safeSlot) {
          try { bot.setQuickBarSlot(safeSlot); } catch { /* ignore */ }
        }
      }
      await sleep(600);

      // Fast path: the loot menu was left open after the last sale, so only the emerald has to be clicked again.
      if (SPAWNER_KEEP_OPEN && this._lootKept) {
        const win = bot.currentWindow;
        const slot = win ? findContainerItem(win, 'emerald') : -1;
        if (slot !== -1) {
          soldSeen = false;
          try { await bot.clickWindow(slot, 0, 0); } catch (e) { this.addLog(`Kept-open menu click failed: ${e.message}`, 'warning'); }
          if (await this._waitUntil(bot, () => soldSeen, 2500)) {
            keepOpen = Boolean(bot.currentWindow && findContainerItem(bot.currentWindow, 'emerald') !== -1);
            this._lootKept = keepOpen;
            this.addLog(`Spawner cycle complete: emerald clicked on the kept-open menu${keepOpen ? '' : ' (menu closed itself)'}`, 'success');
            return { ok: true };
          }
          this.addLog('Kept-open menu did not sell anything; reopening the spawner normally', 'warning');
        } else {
          this.addLog('Kept-open menu is gone; reopening the spawner normally', 'warning');
        }
        this._lootKept = false;
        try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
        await sleep(500);
      }

      // Step 1: open the spawner. Aim, wait for a physics tick so the server receives our rotation,
      // and verify with blockAtCursor() so the clicked face/cursor matches the server's raycast.
      const block = bot.findBlock({ matching: b => b.name === 'spawner', maxDistance: 5 });
      if (!block) throw new Error('no spawner within 5 blocks of the bot' + (note.msgs.length ? ` | server said: ${note.msgs.join(' / ')}` : ''));
      const p0 = bot.entity.position, bp = block.position;
      diag = `bot ${Math.floor(p0.x)},${Math.floor(p0.y)},${Math.floor(p0.z)} -> spawner ${bp.x},${bp.y},${bp.z}`;
      const Vec3 = bp.constructor;
      const FACE_VECS = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];
      const eye = p0.offset(0, bot.entity.height || 1.62, 0);
      const targets = [
        { center: bp.offset(0.5, 0.5, 0.5), d: null },
        ...[new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
          .map(d => ({ d, center: bp.offset(0.5 + d.x * 0.48, 0.5 + d.y * 0.48, 0.5 + d.z * 0.48) }))
          .filter(f => { const n = bot.blockAt(bp.plus(f.d)); return !n || n.boundingBox !== 'block'; })
          .sort((x, y) => x.center.distanceTo(eye) - y.center.distanceTo(eye))
          .slice(0, 3)
      ];
      let firstWindow = null;
      let lastHitInfo = 'none';
      let lastErr = '';
      // The server may rubber-band the bot (repeated `position` resets). Interactions sent while a reset is
      // still pending are silently dropped, so each click is synced to the moment right after a reset was confirmed.
      let forcedMoves = 0;
      const onForced = () => { forcedMoves += 1; };
      const waitForced = ms => new Promise(resolve => {
        const t = setTimeout(() => { bot.removeListener('forcedMove', h); resolve(false); }, ms);
        const h = () => { clearTimeout(t); resolve(true); };
        bot.once('forcedMove', h);
      });
      const onOpen = window => { firstWindow = window; };
      bot.on('windowOpen', onOpen);
      bot.on('forcedMove', onForced);
      let attempts = 0;
      const deadline = Date.now() + SPAWNER_WINDOW_TIMEOUT_MS;
      try {
        while (!firstWindow && !bot.currentWindow && Date.now() < deadline && this.bot === bot) {
          const t = targets[attempts % targets.length];
          attempts += 1;
          const movesBefore = forcedMoves;
          await bot.lookAt(t.center, true);
          await sleep(60); // (bot.waitForTicks can hang when physics are paused)
          const hit = typeof bot.blockAtCursor === 'function' ? bot.blockAtCursor(5) : null;
          lastHitInfo = hit ? `${hit.name}@${hit.position.x},${hit.position.y},${hit.position.z}` : 'null';
          if (hit && !hit.position.equals(bp)) continue; // blocked by another block (e.g. slab/glass)
          if (forcedMoves > 0) { await waitForced(800); await sleep(40); } // click right after a confirmed reset
          const faceVec = typeof hit?.face === 'number' ? FACE_VECS[hit.face] : (hit?.face || t.d);
          try {
            if (faceVec && hit?.intersect) await bot.activateBlock(block, faceVec, hit.intersect.minus(bp));
            else await bot.activateBlock(block);
          } catch (e) { lastErr = e?.message || String(e); }
          if (await this._waitUntil(bot, () => Boolean(firstWindow || bot.currentWindow), 300)) break;
          if (forcedMoves === movesBefore && attempts % 3 === 0) await sleep(150); // calm server: don't spam clicks
        }
        firstWindow = firstWindow || bot.currentWindow;
        if (firstWindow) this.addLog(`Spawner menu opened on click attempt ${attempts} (${forcedMoves} server position resets seen, ${Math.round((Date.now() - (this._spawnedAt || Date.now())) / 1000)}s after spawn)`, 'system');
      } finally { bot.removeListener('windowOpen', onOpen); bot.removeListener('forcedMove', onForced); }
      if (!firstWindow) throw new Error(`spawner menu did not open (timeout) [${diag}; hit=${lastHitInfo}; attempts=${attempts}; serverResets=${forcedMoves}; sinceSpawn=${Math.round((Date.now() - (this._spawnedAt || Date.now())) / 1000)}s${lastErr ? `; err=${lastErr}` : ''}]` + (note.msgs.length ? ` | server said: ${note.msgs.join(' / ')}` : ''));

      // Step 2: first menu -> chest
      const chestSlot = findContainerItem(firstWindow, 'chest');
      if (chestSlot === -1) throw new Error('chest item not found in the spawner menu');
      await bot.clickWindow(chestSlot, 0, 0);

      // Step 3: loot menu (new window, or the same window updated in place) -> wait for an emerald
      const gotLoot = await this._waitUntil(bot, () => findContainerItem(bot.currentWindow, 'emerald') !== -1, SPAWNER_WINDOW_TIMEOUT_MS);
      if (!gotLoot) throw new Error('loot menu / emerald did not appear (timeout)');

      // Step 4: click the emerald
      const lootWindow = bot.currentWindow;
      const emeraldSlot = findContainerItem(lootWindow, 'emerald');
      if (emeraldSlot === -1) throw new Error('emerald item not found in the loot menu');
      await bot.clickWindow(emeraldSlot, 0, 0);
      await sleep(SPAWNER_CLICK_SETTLE_MS);

      // If the menu is still open and still shows the emerald, leave it open for the next cycles.
      keepOpen = SPAWNER_KEEP_OPEN && Boolean(bot.currentWindow && findContainerItem(bot.currentWindow, 'emerald') !== -1);
      this._lootKept = keepOpen;
      this.addLog(`Spawner cycle complete: emerald clicked${keepOpen ? ' (loot menu kept open for the next cycles)' : ''}`, 'success');
      return { ok: true };
    } catch (err) {
      this.addLog(`Spawner cycle warning: ${err.message}`, 'warning');
      return { ok: false, error: err.message };
    } finally {
      // Step 5: never leave a GUI open
      bot.removeListener('messagestr', onMsg);
      if (!keepOpen) { this._lootKept = false; try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); } catch { /* connection may be gone */ } }
      if (this._spawnerRun === runId) {
        this._spawnerBusy = false;
        if (this.bot === bot && !this._spawnerActive() && this.shouldRun) this.movementTimers.push(setTimeout(() => this.attemptMovement(), 1500));
      }
    }
  }

  // Manual trigger (POST /api/action/spawner-now). Also works with farming disabled, as a one-off test.
  spawnerNow() {
    if (!this.bot?.entity) return { ok: false, error: 'Bot is not connected' };
    if (this._spawnerBusy) return { ok: false, error: 'A spawner cycle is already running' };
    this.clearSpawnerTimer();
    this.addLog('Running spawner cycle on demand', 'system');
    this._spawnerTick(false, true).catch(err => this.addLog(`Spawner cycle crashed: ${err.message}`, 'error'));
    return { ok: true };
  }

  // Instrumented spawner click: full packet trace + several click methods (see lib/spawnerDebug.js).
  spawnerDebug() {
    return runSpawnerDebug(this);
  }

  // Apply the current enabled/disabled state to a connected bot.
  _applySpawnerMode(delayMs = 1000) {
    if (!this.bot?.entity) return;
    if (this._spawnerActive()) {
      this.stopMovement();
      this.clearWatchdog();
      this.navigationMode = 'spawner';
      this._scheduleSpawner(delayMs);
      this.addLog('Spawner farming enabled: AFK movement is off', 'system');
    } else {
      this._resetSpawner();
      this.navigationMode = 'idle';
      this.startWatchdog();
      this.movementTimers.push(setTimeout(() => this.attemptMovement(), 1000));
      this.addLog('Spawner farming disabled: AFK movement resumed', 'system');
    }
  }

  // Backoff with jitter: a fixed delay creates a kick/reconnect death loop against
  // servers that rate-limit logins ("logging in too fast"). The delay doubles on
  // repeated failures and resets as soon as a connection succeeds.
  _scheduleReconnect() {
    if (!this.shouldRun) return;
    clearTimeout(this.reconnectTimer);
    const base = this._reconnectDelayMs || RECONNECT_BASE_MS;
    const delay = Math.min(base, RECONNECT_MAX_MS);
    const jitter = Math.floor(delay * 0.2 * Math.random());
    this._reconnectDelayMs = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.addLog(`Reconnecting in ${Math.round((delay + jitter) / 1000)} seconds...`, 'system');
    this.reconnectTimer = setTimeout(() => this.createBot(), delay + jitter);
  }

  // Does this server message look like an AuthMe prompt (and not a player talking)?
  _isAuthPrompt(text, position, sender) {
    if (position === 'game_info') return false;                                      // action bar
    if (sender && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(String(sender))) return false; // signed chat from a real player
    if (/^\s*<[^>]{1,40}>\s/.test(text)) return false;                               // vanilla "<player> message"
    return text.length <= 250;
  }

  // Our own login/register: sent directly (never through sendChat, which logs its
  // argument) and logged redacted. At most once per kind per connection, and never
  // faster than AUTH_COOLDOWN_MS, so a server that keeps re-prompting can't make us spam.
  _sendAuth(bot, kind) {
    if (!this.loginPassword) {
      this.addLog(`The server asked for /${kind}, but no password is saved in Server settings`, 'warning');
      return;
    }
    const now = Date.now();
    if (this._authSent[kind] || now - this._lastAuthAt < AUTH_COOLDOWN_MS) return;
    this._authSent[kind] = true;
    this._lastAuthAt = now;
    bot.chat(kind === 'register' ? `/register ${this.loginPassword} ${this.loginPassword}` : `/login ${this.loginPassword}`);
    this.addLog(`Sent AuthMe /${kind} command`, 'system');
  }

  _tpaAllowed(requester) {
    if (this.state.tpaAcceptAll) return true;
    if (!requester) return false;
    return this.state.tpaPlayers.some(name => name.toLowerCase() === requester.toLowerCase());
  }

  async createBot() {
    if (this.bot || this._connecting || !this.shouldRun) return;
    this._connecting = true;

    const hostKey = `${this.state.host}:${this.state.port}`.toLowerCase();
    await connectThrottle.waitForSlot(hostKey, ms => {
      this.state.status = 'queued';
      this.addLog(`Waiting for a free connection slot to ${hostKey} (about ${Math.max(1, Math.round(ms / 1000))}s)...`, 'system');
    });

    // Re-check: stop()/reconnect() or another call may have run while we
    // were queued waiting for a free connection slot on this host.
    if (this.bot || !this.shouldRun) {
      this._connecting = false;
      if (!this.bot && this.state.status === 'queued') this.state.status = 'offline';
      return;
    }

    this.state.status = 'connecting';
    this.addLog(`Connecting to ${this.state.host}:${this.state.port} on ${this.state.version}...`);

    // Proxy is used when either the user has manually enabled it in Server
    // settings, or the automatic IP-limit fallback kicked in for this
    // session. Manual enable takes priority in the log message since it was
    // a deliberate choice, not a reaction to a kick.
    if (this.state.useProxy && !process.env.MC_PROXY) {
      this._connecting = false;
      this.state.status = 'offline';
      this.addLog('Proxy is enabled in Server settings, but no MC_PROXY is configured on the host. Set MC_PROXY or turn the proxy toggle off.', 'error');
      return;
    }

    let proxyConnector;
    try {
      const useProxy = this.state.useProxy || this.proxyFallbackActive;
      const proxyAddress = useProxy ? process.env.MC_PROXY : undefined;
      proxyConnector = createProxyConnector(proxyAddress, this.state.host, this.state.port);
      if (proxyConnector) this.addLog(this.state.useProxy ? 'Connecting through the configured SOCKS5 proxy' : 'Using SOCKS5 fallback proxy', 'system');
    } catch (err) {
      this._connecting = false;
      this.state.status = 'offline';
      this.addLog(`Invalid MC_PROXY configuration: ${err.message}`, 'error');
      return;
    }

    let bot;
    try {
      bot = mineflayer.createBot({
        host: this.state.host,
        port: this.state.port,
        username: this.state.username,
        version: this.state.version === 'auto' ? false : this.state.version,
        connect: proxyConnector
      });
    } catch (err) {
      // createBot can throw synchronously (bad version string, invalid host, ...);
      // no 'end' event will ever fire for it, so recover here.
      this._connecting = false;
      this.state.status = 'offline';
      this.addLog(`Could not start the bot: ${err.message}`, 'error');
      this._scheduleReconnect();
      return;
    }
    this._connecting = false;
    this.bot = bot;
    this._authSent = { login: false, register: false };
    bot.loadPlugin(pathfinder);

    // Handlers of a bot that stop()/reconnect() already replaced must never act on
    // the session: a late event from the old connection would otherwise drive the new one.
    const live = () => this.bot === bot;

    bot.on('messagestr', (message, position, jsonMsg, sender) => {
      if (!live()) return;
      const text = String(message);
      const msg = text.toLowerCase();
      this.addLog(text, 'server');
      if (!this._isAuthPrompt(text, position, sender)) return;

      if (/\/register\b|please register/.test(msg)) {
        this.addLog('Registration prompt detected', 'system');
        this._sendAuth(bot, 'register');
      } else if (/\/login\b|please log ?in/.test(msg)) {
        this.addLog('Login prompt detected', 'system');
        this._sendAuth(bot, 'login');
      } else if (msg.includes('teleport to you') || msg.includes('teleport to them')) {
        const requester = (text.match(/^\s*(?:\[[^\]]{1,24}\]\s*)*([.\w]{1,20})\b/) || [])[1];
        if (this._tpaAllowed(requester)) {
          this.addLog(`Teleport request from ${requester || 'a player'}. Accepting...`, 'system');
          this.sendChat('/tpaccept');
        } else {
          this.addLog(`Teleport request from ${requester || 'a player'} ignored (not on the allowed list)`, 'system');
        }
      }
    });

    bot.on('chat', (username, message) => {
      if (!live() || username === bot.username) return;
      this.addLog(`${username}: ${message}`, 'chat');
      if (!MC_NAME.test(username)) return;
      const lower = message.toLowerCase();

      if (lower.startsWith('!')) {
        const command = lower.slice(1).split(' ')[0].replace(/[^a-z0-9_-]/g, '').slice(0, 20);
        this.autoReply(username, () => {
          switch (command) {
            case 'help':
              this.sendChat(`Hi ${username}, I respond to hello, how are you, and commands like !help, !ping.`);
              break;
            case 'ping':
              this.sendChat(`Pong, ${username}!`);
              break;
            default:
              this.sendChat(`Unknown command: ${command}`);
          }
        });
      } else if (lower.includes('hello')) {
        this.autoReply(username, () => this.sendChat(`Hi ${username}!`));
      } else if (lower.includes('how are you')) {
        this.autoReply(username, () => this.sendChat(`I'm just a bot, but thanks for asking!`));
      }
    });

    bot.on('whisper', (username, message) => {
      if (!live() || username === bot.username) return;
      this.addLog(`[Whisper] <${username}>: ${message}`, 'chat');
      if (!MC_NAME.test(username)) return; // never put an unvalidated name into a command
      this.autoReply(username, () => this.sendChat(`/tell ${username} Hello ${username}, I got your message!`));
    });

    // Every spawn (also after a lobby/world switch) may legitimately prompt for AuthMe again.
    bot.on('spawn', () => { if (live()) this._authSent = { login: false, register: false }; });

    bot.once('spawn', () => {
      if (!live()) return;
      this.state.status = 'online';
      this._spawnedAt = Date.now();
      this.addLog(`Connected as ${bot.username}`, 'success');
      bot.pathfinder.setMovements(createAfkMovements(bot));
      this._reconnectDelayMs = null; // successful connection: reset backoff
      // PERF: the live viewer used to auto-start here for every bot the
      // moment it connected. prismarine-viewer runs a full chunk-meshing
      // renderer + its own HTTP/WS server per instance, so with several
      // bots online that's several of those running in the background even
      // when nobody has the 3D view open. It now only starts on request,
      // from the /api/viewer/start route, and stops when the user
      // closes it or the bot disconnects. viewerAvailable here just means
      // "connected enough to view", not "viewer running".
      this.state.viewerAvailable = true;
      if (this._spawnerActive()) {
        // Stay put next to the spawner; first cycle after the world/inventory (and AuthMe login) settled.
        this.navigationMode = 'spawner';
        this._scheduleSpawner(this.loginPassword ? SPAWNER_SETTLE_AUTH_MS : SPAWNER_SETTLE_MS);
      } else {
        this.startWatchdog();
        this.movementTimers.push(setTimeout(() => this.attemptMovement(), 1000));
      }
    });

    bot.on('goal_reached', goal => {
      if (!live() || this._spawnerActive()) return;
      const wasRoute = this.navigationMode === 'route';
      this._consecutiveFailures = 0;
      this.addLog(wasRoute ? `Reached route checkpoint near ${goal.x}, ${goal.y}, ${goal.z}` : 'AFK movement target reached', 'success');
      this.navigationMode = 'idle';
      if (this.shouldRun) {
        this.movementTimers.push(setTimeout(() => wasRoute ? this.randomMovement() : this.attemptMovement(), wasRoute ? 1000 : 2000));
      }
    });

    bot.on('path_reset', reason => {
      if (!live() || reason === 'goal_updated' || this._spawnerActive()) return;
      this.addLog(`Pathfinding stopped: ${reason}`, 'warning');
      if (this.navigationMode === 'route') return;
      this.navigationMode = 'idle';
      this._consecutiveFailures = (this._consecutiveFailures || 0) + 1;
      // Pathfinder emits many reset reasons (dig_error, no_scaffolding_blocks,
      // block_interact_timeout, chunk_not_loaded, ...). Retry on any of them, and
      // escalate to simple walking after repeated failures (see attemptMovement).
      if (this.shouldRun) {
        this.movementTimers.push(setTimeout(() => this.attemptMovement(), MOVEMENT_STUCK_RETRY_MS));
      }
    });

    bot.on('end', () => {
      // stop()/reconnect() may already have detached this bot (and a newer one may
      // be running): then there is nothing to clean up, and above all this event must
      // not null out `this.bot` or schedule a reconnect for the wrong connection.
      const current = live();
      if (current) {
        this.clearWatchdog();
        this._resetSpawner();
        this.stopViewer();
        this.movementTimers.forEach(timer => clearTimeout(timer));
        this.movementTimers = [];
        this.bot = null;
        this._authSent = { login: false, register: false };
        this.state.status = 'offline';
        this.state.viewerAvailable = false;
        this.addLog('Bot disconnected', 'warning');
        this._scheduleReconnect();
      }
      if (this._pendingEndResolve) {
        const resolve = this._pendingEndResolve;
        this._pendingEndResolve = null;
        resolve();
      }
    });

    bot.on('error', err => { if (live()) this.addLog(`Bot error: ${err.message}`, 'error'); });
    bot.on('kicked', reason => {
      if (!live()) return;
      this.addLog(`Bot was kicked: ${JSON.stringify(reason)}`, 'error');
      const text = JSON.stringify(reason).toLowerCase();

      if (text.includes('too many players') && text.includes('ip address')) {
        if (process.env.MC_PROXY) {
          this.proxyFallbackActive = true;
          this.addLog('IP connection limit detected. The next reconnect will use the configured SOCKS5 proxy.', 'system');
        } else {
          this.addLog('IP connection limit detected, but MC_PROXY is not configured. The next reconnect will use the normal connection.', 'warning');
        }
      }

      // Retrying forever with a password the server has already rejected is the
      // exact behavior that gets an account (or this app's whole outbound IP)
      // banned. Stop auto-reconnecting and surface a clear, actionable message.
      if (text.includes('wrong password') || text.includes('incorrect password') || text.includes('invalid password')) {
        this.shouldRun = false;
        this.addLog('Login stopped: the server rejected the configured password too many times. Update the password in Server settings, then Start the bot again.', 'error');
        return;
      }

      if (text.includes('too fast') || text.includes('rate limit') || text.includes('throttle')) {
        this._reconnectDelayMs = Math.max(this._reconnectDelayMs || 0, RATE_LIMIT_COOLDOWN_MS);
      }
    });
  }

  _waitForEnd() {
    if (!this.bot) return Promise.resolve();
    return new Promise(resolve => { this._pendingEndResolve = resolve; });
  }

  stop() {
    this._epoch += 1;
    this.shouldRun = false;
    this.navigationMode = 'idle';
    clearTimeout(this.reconnectTimer);
    this.clearWatchdog();
    this._resetSpawner();
    this.stopMovement();
    this.stopViewer(); // needs this.bot, so it runs before the bot is detached
    // Detach first: the old bot's delayed 'end' event is then recognised as stale
    // and ignored, so it can neither log a second message nor clobber a bot that
    // start() creates right after this.
    const old = this.bot;
    this.bot = null;
    if (old) { try { old.quit('Stopped from control panel'); } catch { /* socket already closed */ } }
    this.state.status = 'offline';
    this.state.viewerAvailable = false;
    this.addLog('Bot stopped from control panel', 'warning');
  }

  start() {
    if (this.bot) return;
    this._reconnectDelayMs = null;
    this.proxyFallbackActive = false;
    this.shouldRun = true;
    this.createBot();
  }

  // Waits for the previous bot's real 'end' event (bounded by a 3s safety cap)
  // before spinning up the replacement, instead of guessing with a fixed delay.
  async reconnect() {
    const epoch = ++this._epoch;
    this.shouldRun = false;
    this.navigationMode = 'idle';
    clearTimeout(this.reconnectTimer);
    this.clearWatchdog();
    this._resetSpawner();
    this.stopMovement();
    const pendingEnd = this._waitForEnd();
    const old = this.bot;
    if (old) { try { old.quit('Reconnecting from control panel'); } catch { /* socket already closed */ } }
    this.stopViewer();
    await Promise.race([pendingEnd, new Promise(resolve => setTimeout(resolve, 3000))]);
    if (epoch !== this._epoch) return; // stop() (or another reconnect) took over while we waited
    if (this.bot === old) this.bot = null; // 'end' never came: detach so its late event is ignored
    this._pendingEndResolve = null;
    this.state.status = 'offline';
    this.shouldRun = true;
    this.createBot();
  }

  updateConfig({ host, port, username, version, password, useProxy, tpaAcceptAll, tpaPlayers, spawnerEnabled, spawnerIntervalMinutes }) {
    const nextPort = Number(port);
    if (
      typeof host !== 'string' || !host.trim() || host.length > 253 ||
      !Number.isInteger(nextPort) ||
      nextPort < 1 ||
      nextPort > 65535 ||
      typeof username !== 'string' || !username.trim() || username.length > 32 ||
      typeof version !== 'string' || !version ||
      (version !== 'auto' && !supportedJavaVersions.includes(version))
    ) {
      return { ok: false, error: 'Host, port, username, and version are required' };
    }
    if (typeof password === 'string' && password.length > 128) return { ok: false, error: 'Password is too long' };
    let nextInterval = this.state.spawnerFarming.intervalMinutes;
    if (spawnerIntervalMinutes !== undefined) {
      nextInterval = parseSpawnerInterval(spawnerIntervalMinutes);
      if (nextInterval === null) return { ok: false, error: 'Spawner interval must be a whole number between 1 and 1440 minutes' };
    }
    if (spawnerEnabled !== undefined && typeof spawnerEnabled !== 'boolean') return { ok: false, error: 'spawnerEnabled must be true or false' };
    this.state.host = host.trim();
    this.state.port = nextPort;
    this.state.username = username.trim();
    this.state.version = version.trim();
    this.state.useProxy = Boolean(useProxy);
    if (tpaAcceptAll !== undefined) this.state.tpaAcceptAll = Boolean(tpaAcceptAll);
    if (tpaPlayers !== undefined) this.state.tpaPlayers = parseNameList(tpaPlayers);
    if (typeof password === 'string' && password.length > 0) this.loginPassword = password;
    const wasEnabled = this.state.spawnerFarming.enabled;
    const wasInterval = this.state.spawnerFarming.intervalMinutes;
    if (spawnerEnabled !== undefined) this.state.spawnerFarming.enabled = spawnerEnabled;
    this.state.spawnerFarming.intervalMinutes = nextInterval;
    this.persist();
    if (this.bot?.entity) {
      const nowEnabled = this.state.spawnerFarming.enabled;
      if (nowEnabled !== wasEnabled) this._applySpawnerMode(2000);
      else if (nowEnabled && nextInterval !== wasInterval) this._scheduleSpawner(nextInterval * 60 * 1000);
    }
    this.addLog(`Configuration updated for ${this.state.host}:${this.state.port}`, 'system');
    return { ok: true };
  }

  dispose() {
    this.stop();
    this.stopViewer();
    this.clearWatchdog();
    this._resetSpawner();
  }
}

module.exports = { BotSession, supportedJavaVersions, createAfkMovements };
