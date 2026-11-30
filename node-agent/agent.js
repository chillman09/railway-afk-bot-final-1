// Remote node agent. It runs bots on this machine and takes its orders from the
// panel over the /node Socket.IO namespace (see lib/nodes.js for the panel side).
//
//   PANEL_URL=https://your-panel.example.com  NODE_TOKEN=ndk_...  npm run start:node
//
// The token is created in the panel's admin page (Nodes -> Add node).
require('dotenv').config();

const os = require('os');
const { io } = require('socket.io-client');

const db = require('../lib/db');
const botApi = require('../lib/botApi');
const botManager = require('../lib/botManager');

const PANEL_URL = String(process.env.PANEL_URL || '').trim().replace(/\/+$/, '');
const NODE_TOKEN = String(process.env.NODE_TOKEN || '').trim();
const STATS_EVERY_MS = 10000;
const SAVE_DEBOUNCE_MS = 400;
const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

if (!PANEL_URL || !NODE_TOKEN) {
  console.error('FATAL: set PANEL_URL (e.g. https://your-panel.example.com) and NODE_TOKEN (shown once when the node is created in the admin page).');
  process.exit(1);
}

const socket = io(`${PANEL_URL}/node`, {
  auth: { token: NODE_TOKEN },
  transports: ['websocket'],
  reconnection: true,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 15000
});

// ---------------------------------------------------------------------------
// What a BotSession needs from "io": to(room).emit(event, payload). Here every
// event is forwarded to the panel, which re-emits it into the browser room, but
// only for bots that are assigned to this node.
// ---------------------------------------------------------------------------
const remoteIo = {
  to: room => ({ emit: (ev, payload) => { if (socket.connected) socket.emit('evt', { room, ev, payload }); } })
};

// ---------------------------------------------------------------------------
// Config saves: the panel owns the database. Saves are debounced per bot and
// kept until the panel is reachable again, so a brief disconnect loses nothing.
// ---------------------------------------------------------------------------
const pendingSaves = new Map(); // bot id -> latest config
const saveTimers = new Map();

function flushSaves() {
  if (!socket.connected) return;
  for (const [id, data] of pendingSaves) {
    socket.emit('save', { id, data });
    pendingSaves.delete(id);
  }
}
db.useRemoteStore((id, data) => {
  pendingSaves.set(id, data);
  if (saveTimers.has(id)) return;
  saveTimers.set(id, setTimeout(() => { saveTimers.delete(id); flushSaves(); }, SAVE_DEBOUNCE_MS));
});

// ---------------------------------------------------------------------------
// RPC from the panel: { id, config, kind, action, body }. The reply is { status, json }.
// ---------------------------------------------------------------------------
async function handleRpc(payload) {
  const { id, config, kind, action, body } = payload || {};
  if (typeof id !== 'string' || !BOT_ID.test(id)) return { status: 400, json: { error: 'Invalid bot id' } };

  if (kind === 'delete') {
    botManager.remove(id);
    db.deleteBot(id);
    pendingSaves.delete(id);
    return { status: 200, json: { ok: true } };
  }
  if (kind === 'viewer') return { status: 400, json: { error: 'The live 3D view is only available on the main node' } };

  // The panel sends the saved config with every call; it only matters the first time this bot is seen here.
  if (!botManager.get(id) && config && typeof config === 'object') db.seedBot(id, config);
  const bot = botManager.getOrCreate(id, remoteIo);
  return botApi.handle(bot, kind, action, body);
}

socket.on('rpc', async (payload, ack) => {
  if (typeof ack !== 'function') return;
  try {
    ack(await handleRpc(payload));
  } catch (err) {
    console.error('RPC failed:', err);
    ack({ status: 500, json: { error: 'The node failed to handle that request' } });
  }
});

// ---------------------------------------------------------------------------
// Stats the panel shows in the admin page and uses to report bot statuses.
// ---------------------------------------------------------------------------
function sendStats() {
  if (!socket.connected) return;
  const statuses = {};
  for (const bot of botManager.all()) statuses[bot.ownerUsername] = bot.state.status;
  socket.emit('stats', { load: os.loadavg()[0], freeMb: Math.round(os.freemem() / 1048576), statuses });
}
const statsTimer = setInterval(sendStats, STATS_EVERY_MS);

// Keep the dashboards of connected browsers fresh (position, health, ping) like the panel does for its own bots.
const telemetryTimer = setInterval(() => { for (const bot of botManager.all()) bot.updateTelemetry(); }, 1000);

// ---------------------------------------------------------------------------
// Connection lifecycle. Bots keep running while the panel is unreachable.
// ---------------------------------------------------------------------------
socket.on('connect', () => {
  console.log(`Connected to the panel at ${PANEL_URL}`);
  flushSaves();
  sendStats();
});
socket.on('disconnect', reason => console.warn(`Disconnected from the panel (${reason}). Bots keep running; reconnecting...`));
socket.on('connect_error', err => {
  console.error(`Could not connect to the panel: ${err.message}${err.message === 'unauthorized' ? ' (check NODE_TOKEN, and that this node still exists and is enabled)' : ''}`);
  // When the panel refuses us outright, socket.io does not retry on its own.
  if (!socket.active) setTimeout(() => socket.connect(), 15000);
});

let stopping = false;
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  console.log('Shutting down, disconnecting all bots...');
  setTimeout(() => process.exit(code || 1), 5000).unref();
  clearInterval(statsTimer);
  clearInterval(telemetryTimer);
  for (const bot of botManager.all()) { try { bot.stop(); } catch (err) { console.error(err); } }
  flushSaves();
  await new Promise(resolve => setTimeout(resolve, 400)); // let the quit packets and the last saves go out
  socket.disconnect();
  process.exit(code);
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));
process.on('uncaughtException', err => { console.error('Uncaught exception:', err); shutdown(1); });

console.log(`Node agent starting, panel: ${PANEL_URL}`);
