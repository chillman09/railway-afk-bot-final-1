// MongoDB layer. Users/admin/sessions/bot configs all live in an external
// database (e.g. MongoDB Atlas), so nothing depends on the host's disk.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');
const bcrypt = require('bcryptjs');

const DB_NAME = process.env.MONGODB_DB || 'aurora';
let clientPromise = null;
let db = null;
let encKey = null;
const bots = new Map();      // username -> bot config (kept in memory, written behind to Mongo)
const dirty = new Set();
let timer = null;

function connect() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
  if (!clientPromise) clientPromise = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 }).connect();
  return clientPromise;
}

// ---- encryption for the bot's server password (AES-256-GCM) ----
function key() {
  if (encKey) return encKey;
  const raw = process.env.DATA_ENCRYPTION_KEY;
  if (raw) {
    encKey = Buffer.from(raw, 'hex');
    if (encKey.length !== 32) { encKey = null; throw new Error('DATA_ENCRYPTION_KEY must be 64 hex characters'); }
  } else if (process.env.NODE_ENV === 'production') {
    // Deriving the key from SESSION_SECRET would make every saved Minecraft
    // password unreadable the day SESSION_SECRET is rotated, so never do it in production.
    throw new Error('DATA_ENCRYPTION_KEY is required when NODE_ENV=production. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  } else {
    console.warn('WARNING: DATA_ENCRYPTION_KEY not set; deriving the encryption key from SESSION_SECRET (development only). Changing SESSION_SECRET would make saved bot passwords unreadable.');
    encKey = crypto.scryptSync(process.env.SESSION_SECRET || '', 'aurora-bot-data', 32);
  }
  return encKey;
}
function encrypt(text) {
  if (!text) return '';
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return `enc:v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}
function decrypt(text) {
  if (!text || !String(text).startsWith('enc:v1:')) return text || '';
  try {
    const [, , iv, tag, ct] = text.split(':');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  } catch {
    console.error('Could not decrypt a saved bot password (wrong key?).');
    return '';
  }
}

const users = () => db.collection('users');
const botCol = () => db.collection('bots');
const col = n => db.collection(n);
const codes = () => db.collection('codes');
const settings = () => db.collection('settings');

async function seedAdmin() {
  const name = process.env.ADMIN_USERNAME || 'admin', pw = process.env.ADMIN_PASSWORD;
  const existing = await users().findOne({ role: 'admin' });
  if (!existing) {
    await users().insertOne({ username: name, usernameLower: name.toLowerCase(), passwordHash: await bcrypt.hash(pw, 10), role: 'admin', createdAt: new Date().toISOString() });
    console.log(`Admin account "${name}" created in the database.`);
  } else if (process.env.RESET_ADMIN_PASSWORD === 'true') {
    await users().updateOne({ _id: existing._id }, { $set: { username: name, usernameLower: name.toLowerCase(), passwordHash: await bcrypt.hash(pw, 10) } });
    console.warn('Admin password reset from ADMIN_PASSWORD. Remove RESET_ADMIN_PASSWORD now, or it resets on every boot.');
  }
}

// One-time import of the old file-based data (only runs if those files exist).
async function migrateFiles() {
  const dir = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'data');
  let n = 0;
  try {
    const old = JSON.parse(fs.readFileSync(path.join(dir, 'users.json'), 'utf8'));
    for (const u of old) {
      try { await users().insertOne({ username: u.username, usernameLower: u.username.toLowerCase(), passwordHash: u.passwordHash, role: 'user', createdAt: u.createdAt || new Date().toISOString() }); n++; } catch { /* already imported */ }
    }
  } catch { /* no old users file */ }
  let b = 0;
  try {
    for (const f of fs.readdirSync(path.join(dir, 'bots')).filter(f => f.endsWith('.json'))) {
      const name = f.slice(0, -5);
      if (await botCol().findOne({ _id: name })) continue;
      const data = JSON.parse(fs.readFileSync(path.join(dir, 'bots', f), 'utf8'));
      await botCol().insertOne({ _id: name, ...data, password: encrypt(data.password) }); b++;
    }
  } catch { /* no old bots dir */ }
  if (n || b) console.log(`Imported ${n} user(s) and ${b} bot config(s) from local files into the database.`);
}

async function init() {
  key(); // fail fast on a missing/invalid DATA_ENCRYPTION_KEY instead of silently losing passwords on decrypt
  db = (await connect()).db(DB_NAME);
  await users().createIndex({ usernameLower: 1 }, { unique: true });
  await codes().createIndex({ createdAt: -1 });
  await seedAdmin();
  await migrateFiles();
  for await (const d of botCol().find()) { const { _id, ...rest } = d; bots.set(_id, { ...rest, password: decrypt(rest.password) }); }
  console.log(`Database ready (${DB_NAME}), ${bots.size} saved bot config(s) loaded.`);
}

// ---- bot configs: synchronous reads/writes against memory, async write-behind to Mongo ----
// A node agent has no database: it calls useRemoteStore() so saves are forwarded
// to the panel (which owns Mongo) instead of being written here.
let remoteSave = null;
let retryMs = 500;
const getBot = name => bots.get(name) || {};
function useRemoteStore(onSave) { remoteSave = onSave; }
function seedBot(name, data) { if (!bots.has(name)) bots.set(name, data || {}); }
function saveBot(name, data) {
  bots.set(name, data);
  if (remoteSave) { remoteSave(name, data); return; }
  dirty.add(name); schedule();
}
function deleteBot(name) {
  bots.delete(name);
  if (remoteSave) return;
  dirty.add(name); schedule();
}
function schedule(delay = 500) { if (!timer) timer = setTimeout(() => flush().catch(() => {}), delay); }
async function flush() {
  clearTimeout(timer); timer = null;
  if (!db) return;
  const names = [...dirty]; dirty.clear();
  let failed = false;
  await Promise.all(names.map(async n => {
    const d = bots.get(n);
    try {
      if (!d) await botCol().deleteOne({ _id: n });
      else await botCol().replaceOne({ _id: n }, { ...d, password: encrypt(d.password) }, { upsert: true });
    } catch (err) { failed = true; console.error(`Database save failed for "${n}": ${err.message}`); dirty.add(n); }
  }));
  // Back off while the database is unhappy instead of retrying (and logging) twice a second.
  if (failed) { retryMs = Math.min(retryMs * 2, 30000); schedule(retryMs); } else retryMs = 500;
}
// Flush everything that is still pending (a few tries), then close the connection.
async function close() {
  for (let i = 0; i < 3; i += 1) { await flush(); if (!dirty.size) break; }
  clearTimeout(timer); timer = null;
  if (dirty.size) console.error(`Shutting down with ${dirty.size} bot config(s) that could not be saved.`);
  if (clientPromise) await (await clientPromise).close();
}

module.exports = { connect, init, flush, close, users, col, codes, settings, getBot, saveBot, deleteBot, seedBot, useRemoteStore };
