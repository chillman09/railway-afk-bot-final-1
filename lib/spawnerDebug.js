// Spawner click debugger. Runs the "open the spawner" step with full packet capture and reports
// exactly what the bot sent, what the server answered, and which of several click methods (if any)
// makes the menu open. Nothing is mined/broken and no pathfinding happens.
const fs = require('fs');
const path = require('path');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const WAIT_MS = 3000;
// Server->client packets worth showing; everything else is only counted.
const INTERESTING_S2C = /window|screen|container|set_slot|inventory|block_change|multi_block|block_entity|tile|chat|message|title|actionbar|action_bar|overlay|kick|disconnect|open_|close_|sign|abilities|game_state|click|transaction|cooldown|position|sound|dialog|cursor/i;
const NOISE = /keep_alive|update_time|entity_|rel_entity|map_chunk|chunk_|update_light|unload|spawn_entity|player_info|playerlist|bundle|ping|update_view|world_particles|update_attributes|tags|tick/i;

function short(value, max = 170) {
  let s;
  try {
    s = JSON.stringify(value, (k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v && v.type === 'Buffer') return '<buf>';
      if (Buffer.isBuffer(v)) return '<buf>';
      return v;
    });
  } catch { s = String(value); }
  return s && s.length > max ? s.slice(0, max) + '…' : s;
}

function itemName(item) { return item ? `${item.name}x${item.count}` : 'empty'; }

async function runSpawnerDebug(session) {
  const bot = session.bot;
  if (!bot?.entity) return { ok: false, error: 'Bot is not connected' };
  if (session._spawnerBusy) return { ok: false, error: 'A spawner cycle is already running' };
  session._spawnerBusy = true;
  const runId = ++session._spawnerRun;

  const lines = [];
  const out = s => lines.push(s);
  const t0 = Date.now();
  const rel = () => `+${String(Date.now() - t0).padStart(5)}ms`;
  const findings = [];
  const client = bot._client;
  let origWrite = null;
  let cap = null; // current capture bucket

  const newBucket = () => ({ c2s: [], s2c: [], other: {}, msgs: [], windows: [] });
  const onPacket = (data, meta) => {
    if (!cap || !meta) return;
    const name = meta.name;
    if (INTERESTING_S2C.test(name) && !NOISE.test(name)) cap.s2c.push(`${rel()} S2C ${name} ${short(data)}`);
    else cap.other[name] = (cap.other[name] || 0) + 1;
  };
  const onMsg = (m, position) => { if (cap) cap.msgs.push(`${rel()} [${position}] ${String(m).trim().slice(0, 160)}`); };
  const onWin = w => { if (cap) cap.windows.push(`${rel()} windowOpen id=${w.id} type=${w.type} title=${short(w.title, 100)} slots=${w.slots?.length}`); };

  try {
    session.stopMovement();
    bot.clearControlStates?.();
    await sleep(600);

    // ---------- environment ----------
    let mfVer = '?';
    try { mfVer = require('mineflayer/package.json').version; } catch { /* ignore */ }
    const p = bot.entity.position;
    out('===== SPAWNER DEBUG REPORT =====');
    out(`time: ${new Date().toISOString()}`);
    out(`mineflayer ${mfVer} | server version ${bot.version} | protocol ${bot.protocolVersion ?? '?'} | node ${process.version}`);
    out(`bot: ${bot.username} pos=${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)} onGround=${bot.entity.onGround} yaw=${bot.entity.yaw.toFixed(2)} pitch=${bot.entity.pitch.toFixed(2)}`);
    out(`gameMode=${bot.game?.gameMode} dimension=${bot.game?.dimension} health=${bot.health} food=${bot.food} sneak=${bot.controlState?.sneak} sleeping=${bot.isSleeping} vehicle=${Boolean(bot.entity.vehicle)}`);
    out(`held item: ${itemName(bot.heldItem)} (hotbar slot ${bot.quickBarSlot}) | open window: ${bot.currentWindow ? bot.currentWindow.title : 'none'}`);
    const standing = bot.blockAt(p.offset(0, -0.5, 0));
    out(`standing on: ${standing?.name}`);

    const block = bot.findBlock({ matching: b => b.name === 'spawner', maxDistance: 5 });
    if (!block) {
      out('RESULT: no spawner block within 5 blocks of the bot.');
      findings.push('No spawner within 5 blocks: the bot is not next to the spawner.');
      return finish(false);
    }
    const bp = block.position;
    const Vec3 = bp.constructor;
    const eye = p.offset(0, bot.entity.height || 1.62, 0);
    const center = bp.offset(0.5, 0.5, 0.5);
    out(`spawner: ${bp.x},${bp.y},${bp.z} stateId=${block.stateId} boundingBox=${block.boundingBox} eye->center dist=${eye.distanceTo(center).toFixed(2)}`);
    const dirs = { up: [0, 1, 0], down: [0, -1, 0], east: [1, 0, 0], west: [-1, 0, 0], south: [0, 0, 1], north: [0, 0, -1] };
    out('neighbours: ' + Object.entries(dirs).map(([n, d]) => `${n}=${bot.blockAt(bp.offset(...d))?.name}`).join(' '));
    if (Math.floor(p.x) === bp.x && Math.floor(p.z) === bp.z && Math.floor(p.y) === bp.y + 1) {
      findings.push('The bot is standing DIRECTLY ON TOP of the spawner and has to click straight down. Anti-cheat/claim plugins often reject this. Test with the bot standing on the ground NEXT to the spawner.');
    }

    // ---------- packet hooks ----------
    client.on('packet', onPacket);
    bot.on('messagestr', onMsg);
    bot.on('windowOpen', onWin);
    origWrite = client.write;
    client.write = function (name, params) {
      if (cap && !/keep_alive|^position|^look|flying|^pong|settings|tick_end|ping_request/.test(name)) cap.c2s.push(`${rel()} C2S ${name} ${short(params)}`);
      else if (cap && /^position|^look|flying/.test(name)) {
        cap.other['(c2s) ' + name] = (cap.other['(c2s) ' + name] || 0) + 1;
        if (cap.pos && params && typeof params.y === 'number' && cap.pos.length < 400) cap.pos.push({ y: params.y, g: params.onGround ?? params.flags?.onGround });
      }
      return origWrite.apply(this, arguments);
    };

    // ---------- strategies ----------
    const aim = async (point) => { await bot.lookAt(point, true); if (bot.waitForTicks) await bot.waitForTicks(3); };
    const strategies = [
      { name: 'A: bot.activateBlock(block) - mineflayer default (top face)', run: async () => { await aim(center); await bot.activateBlock(block); } },
      { name: 'B: raycast face + exact hit point', run: async () => {
          await aim(center);
          const hit = bot.blockAtCursor(5);
          out(`   raycast: ${hit ? `${hit.name}@${hit.position} face=${hit.face} intersect=${short(hit.intersect)}` : 'null'}`);
          if (hit && hit.position.equals(bp) && hit.intersect) {
            const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];
            await bot.activateBlock(block, FACES[hit.face], hit.intersect.minus(bp));
          } else await bot.activateBlock(block);
        } },
      { name: 'C: sneak (shift) + right click', run: async () => {
          bot.setControlState('sneak', true); await sleep(300);
          try { await aim(center); await bot.activateBlock(block); } finally { bot.setControlState('sneak', false); }
        } },
      { name: 'D: double right click 250ms apart', run: async () => { await aim(center); await bot.activateBlock(block); await sleep(250); await bot.activateBlock(block); } },
      { name: 'E: right click with empty main hand (select empty hotbar slot first)', run: async () => {
          const empty = [0, 1, 2, 3, 4, 5, 6, 7, 8].find(i => !bot.inventory.slots[36 + i]);
          if (empty === undefined) { out('   no empty hotbar slot, skipping'); return; }
          bot.setQuickBarSlot(empty); await sleep(300); await aim(center); await bot.activateBlock(block);
        } }
    ];

    const F = { name: 'F: raycast click synced right AFTER a server position reset (anti rubber-band)', run: async () => {
          await aim(center);
          const hit = bot.blockAtCursor(5);
          await new Promise(r => { const t = setTimeout(r, 1500); bot.once('forcedMove', () => { clearTimeout(t); r(); }); });
          await sleep(40);
          if (hit && hit.position.equals(bp) && hit.intersect) {
            const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];
            await bot.activateBlock(block, FACES[hit.face], hit.intersect.minus(bp));
          } else await bot.activateBlock(block);
        } };
    strategies.push(F);
    // ---------- physics test: does the reset loop come from our own client physics, or does the server pin the bot? ----------
    const measure = async (label, ms) => {
      cap = newBucket(); cap.pos = [];
      await sleep(ms);
      const b = cap; cap = null;
      const resets = b.s2c.filter(l => /S2C position /.test(l)).length;
      const ys = b.pos.map(x => x.y);
      const g = b.pos.reduce((a, x) => { a[x.g ? 't' : 'f'] += 1; return a; }, { t: 0, f: 0 });
      out(`   ${label}: server resets=${resets} in ${ms}ms | client sent ${b.pos.length} position packets, y ${ys.length ? Math.min(...ys).toFixed(3) + ' .. ' + Math.max(...ys).toFixed(3) : 'n/a'}, onGround true=${g.t} false=${g.f}`);
      return resets;
    };
    out('');
    out('--- PHYSICS TEST (no clicks) ---');
    const resetsOn = await measure('client physics ON    ', 2000);
    bot.physicsEnabled = false; bot.entity.onGround = true; bot.entity.velocity?.set?.(0, 0, 0);
    await sleep(300);
    const resetsOff = await measure('client physics FROZEN', 2000);
    if (resetsOn >= 3 && resetsOff <= Math.floor(resetsOn / 3)) {
      findings.unshift(`CLIENT PHYSICS CAUSES THE RESET LOOP: ${resetsOn} resets/2s with physics on, ${resetsOff} with physics frozen. The farming cycle freezes physics automatically.`);
      out('   => resets (nearly) stop when physics is frozen: the bot\'s own movement packets were disagreeing with the server');
    } else if (resetsOn >= 3) {
      findings.unshift(`THE SERVER PINS THE BOT: ${resetsOn} resets/2s with physics on and still ${resetsOff} with physics frozen. The bot sends a constant position and the server teleports it back anyway, so a plugin/anti-cheat is holding it (freeze/lock/AFK/claim logic). Find out which plugin does this, or move the bot to another spot.`);
      out('   => resets continue even when the client sends a constant position: server-side lock');
    } else out('   => no reset loop right now');
    const keepFrozen = resetsOn >= 3 && resetsOff <= Math.floor(resetsOn / 3);
    if (!keepFrozen) bot.physicsEnabled = true;

    let winner = null;
    let warnedSetback = false;
    for (const s of strategies) {
      if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow); } catch { /* ignore */ } await sleep(300); }
      cap = newBucket();
      out('');
      out(`--- ${s.name} ---`);
      let err = '';
      let opened = null;
      const handler = w => { opened = w; };
      bot.on('windowOpen', handler);
      try { await s.run(); } catch (e) { err = e?.message || String(e); }
      const started = Date.now();
      while (!opened && !bot.currentWindow && Date.now() - started < WAIT_MS) await sleep(100);
      bot.removeListener('windowOpen', handler);
      opened = opened || bot.currentWindow;
      const b = cap; cap = null;
      if (err) out(`   threw: ${err}`);
      b.c2s.forEach(l => out('   ' + l));
      b.s2c.forEach(l => out('   ' + l));
      b.msgs.forEach(l => out('   MSG ' + l));
      b.windows.forEach(l => out('   ' + l));
      const others = Object.entries(b.other).map(([n, c]) => `${n}x${c}`).join(', ');
      if (others) out(`   (other packets: ${others})`);
      const resets = b.s2c.filter(l => /S2C position /.test(l)).length;
      if (resets >= 3 && !warnedSetback) {
        warnedSetback = true;
        findings.push(`RUBBER-BANDING: the server reset the bot's position ${resets} times in ${WAIT_MS / 1000}s (S2C position + teleport_confirm loop). Clicks sent just before a reset are silently dropped, which makes the menu open only sometimes. Move the bot onto normal solid ground next to the spawner (not on top of it) so the server stops resetting it.`);
      }
      const sentInteract = b.c2s.some(l => /block_place|use_item|use_entity/.test(l));
      const resync = b.s2c.some(l => /block_change|multi_block/.test(l));
      const gotOpen = b.s2c.some(l => /open_window|open_screen/.test(l));
      if (opened) {
        out(`   >>> WINDOW OPENED: "${short(opened.title, 80)}" type=${opened.type}`);
        winner = s.name;
        break;
      }
      out('   >>> no window');
      if (!sentInteract) findings.push(`${s.name}: the bot did NOT send a block_place packet (client-side problem).`);
      else if (gotOpen) findings.push(`${s.name}: the server sent open_window but mineflayer did not fire windowOpen (parsing problem).`);
      else if (resync) findings.push(`${s.name}: the server answered with a block_change at the clicked block: it REJECTED/resynced the interaction (anti-cheat or protection plugin cancelled it).`);
      else if (b.msgs.length) findings.push(`${s.name}: the server sent a message instead of a menu: ${b.msgs[0].replace(/^\+\s*\d+ms /, '')}`);
      else findings.push(`${s.name}: packet sent, server stayed completely silent (interaction cancelled by a plugin/claim without feedback, or it needs a different click).`);
    }

    out('');
    if (winner) {
      out(`RESULT: menu opened with strategy "${winner}"`);
      findings.unshift(`WORKING METHOD: ${winner}. Tell the developer to use this click method.`);
    } else {
      out('RESULT: no strategy opened the menu.');
    }
    return finish(Boolean(winner));
  } catch (e) {
    out(`DEBUG CRASHED: ${e.stack || e.message}`);
    return finish(false);
  } finally {
    cap = null;
    try { if (origWrite) client.write = origWrite; } catch { /* ignore */ }
    try { client.removeListener('packet', onPacket); } catch { /* ignore */ }
    bot.removeListener('messagestr', onMsg);
    bot.removeListener('windowOpen', onWin);
    try { bot.physicsEnabled = true; bot.setControlState('sneak', false); if (bot.currentWindow) bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
    if (session._spawnerRun === runId) session._spawnerBusy = false;
  }

  function finish(success) {
    out('');
    out('FINDINGS:');
    if (!findings.length) out(' - none');
    findings.forEach(f => out(' - ' + f));
    out('===== END REPORT =====');
    const text = lines.join('\n');
    try { fs.writeFileSync(path.join(__dirname, '..', 'spawner-debug.txt'), text); } catch { /* read-only fs is fine */ }
    lines.forEach(l => session.addLog(`[DEBUG] ${l}`, 'system'));
    session.lastSpawnerDebug = text;
    return { ok: success, report: text };
  }
}

module.exports = { runSpawnerDebug };
