const bcrypt = require('bcryptjs');
const db = require('./db');

const MAX_PASSWORD_LENGTH = 128; // bcrypt is deliberately slow, so cap the input size to keep it from being a CPU DoS
const pub = u => ({ username: u.username, role: u.role, createdAt: u.createdAt });
const findUser = username => db.users().findOne({ usernameLower: String(username).toLowerCase() });

async function createUser(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string') throw new Error('Username and password are required');
  if (password.length < 6) throw new Error('Password must be at least 6 characters');
  if (password.length > MAX_PASSWORD_LENGTH) throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
    throw new Error('Username must be 3-32 characters: letters, numbers, underscore, or hyphen only');
  }
  const lower = username.toLowerCase();
  if (lower === 'admin' || lower === (process.env.ADMIN_USERNAME || 'admin').toLowerCase()) throw new Error('That username is reserved for the admin account');
  const user = { username, usernameLower: lower, passwordHash: await bcrypt.hash(password, 10), role: 'user', createdAt: new Date().toISOString() };
  try {
    await db.users().insertOne(user);
  } catch (err) {
    if (err.code === 11000) throw new Error('That username already exists');
    throw err;
  }
  return pub(user);
}

const escapeRegex = v => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Removes the account and every login session it still holds. Sessions live in
// the "sessions" collection (connect-mongo), serialized as JSON in `session`.
// Returns true when a user was removed.
async function deleteUser(username) {
  const user = await findUser(username);
  if (!user || user.role === 'admin') return false;
  await db.users().deleteOne({ _id: user._id });
  await purgeSessions(user.username);
  return true;
}

async function purgeSessions(username) {
  const asString = new RegExp('"user":\\{"username":"' + escapeRegex(username) + '"', 'i');
  const r = await db.col('sessions').deleteMany({ $or: [{ 'session.user.username': username }, { session: asString }] });
  return r.deletedCount;
}

async function verifyUser(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) return null;
  const user = await findUser(username);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return null;
  return { username: user.username, role: user.role };
}

async function listUsers() {
  return (await db.users().find({ role: { $ne: 'admin' } }).sort({ createdAt: 1 }).toArray()).map(pub);
}

module.exports = { createUser, deleteUser, purgeSessions, verifyUser, listUsers, findUser, MAX_PASSWORD_LENGTH };
