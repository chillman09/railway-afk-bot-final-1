// Small in-memory sliding-window rate limiter. Entries are pruned on a timer,
// so the Map cannot grow without bound however many distinct keys show up.
const DEFAULTS = { max: 8, windowMs: 15 * 60 * 1000 };
const PRUNE_EVERY_MS = 60 * 1000;

const buckets = new Map(); // key -> { times: number[], windowMs }

function recent(entry, now) {
  return entry.times.filter(ts => now - ts < entry.windowMs);
}

function prune() {
  const now = Date.now();
  for (const [key, entry] of buckets) {
    entry.times = recent(entry, now);
    if (entry.times.length === 0) buckets.delete(key);
  }
}
setInterval(prune, PRUNE_EVERY_MS).unref();

// True when `key` has already used up its allowance inside the window.
function isRateLimited(key, { max = DEFAULTS.max, windowMs = DEFAULTS.windowMs } = {}) {
  const entry = buckets.get(key);
  if (!entry) return false;
  entry.windowMs = windowMs;
  entry.times = recent(entry, Date.now());
  if (entry.times.length === 0) { buckets.delete(key); return false; }
  return entry.times.length >= max;
}

function recordAttempt(key, { windowMs = DEFAULTS.windowMs } = {}) {
  const entry = buckets.get(key) || { times: [], windowMs };
  entry.windowMs = windowMs;
  entry.times.push(Date.now());
  buckets.set(key, entry);
}

// Check-and-count in one step: returns true (and does NOT count) when the
// caller is over the limit, otherwise counts this hit and returns false.
function hit(key, opts = {}) {
  if (isRateLimited(key, opts)) return true;
  recordAttempt(key, opts);
  return false;
}

function clearAttempts(key) {
  buckets.delete(key);
}

module.exports = { isRateLimited, recordAttempt, clearAttempts, hit };
