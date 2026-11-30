const MIN_GAP_MS = 4000;

const lastAttempt = new Map();
const queues = new Map();
const pending = new Map(); // hostKey -> number of attempts queued or waiting

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Serializes connection attempts to the same host:port across every bot
// session in this process, enforcing a minimum gap between them. Different
// hosts are unaffected — this only throttles bots hitting the SAME server.
//
// `onWait` (optional) is called at most once, with an approximate delay in ms,
// when this attempt actually has to wait, so the caller can show a queued state.
async function waitForSlot(hostKey, onWait) {
  const previous = queues.get(hostKey) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  queues.set(hostKey, previous.then(() => current));

  const ahead = pending.get(hostKey) || 0;
  pending.set(hostKey, ahead + 1);
  let notified = false;
  const notify = ms => { if (!notified && onWait) { notified = true; try { onWait(ms); } catch { /* cosmetic only */ } } };

  try {
    if (ahead > 0) notify((ahead + 1) * MIN_GAP_MS);
    await previous;
    const elapsed = Date.now() - (lastAttempt.get(hostKey) || 0);
    if (elapsed < MIN_GAP_MS) {
      notify(MIN_GAP_MS - elapsed);
      await wait(MIN_GAP_MS - elapsed);
    }
    lastAttempt.set(hostKey, Date.now());
  } finally {
    release();
    const left = (pending.get(hostKey) || 1) - 1;
    if (left <= 0) pending.delete(hostKey); else pending.set(hostKey, left);
  }
}

module.exports = { waitForSlot };
