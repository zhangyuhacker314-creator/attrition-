/* ============================================================
   ATTRITION — game server + shared leaderboard
   ============================================================

   What this file does, in plain English:

     1. It serves your game. Anything inside the "public" folder
        gets sent to the browser, so public/index.html IS the game.

     2. It remembers everyone's scores in one shared place, so every
        player sees the same leaderboard.

   The two doors ("routes") the game knocks on:

     POST /api/score        "Here is my score, please save it."
     GET  /api/leaderboard  "Who are the best pilots right now?"
                            (?class=plane, tank, ship or pvp for one board)

     3. It runs PvP. Two to six players join a room with a code and
        keep a live line open (a "WebSocket") at  /pvp . This file is
        the referee: it decides who got hit, who is down and who won.

   Scores live in a file called scores.json. Simple and no database
   needed. See README.md for how to keep that file safe on Render.
   ============================================================ */

const express = require('express');
const fs      = require('fs');
const path    = require('path');
const http    = require('http');

/* PvP needs the "ws" add-on from package.json. If it is missing, the rest
   of the game still works. */
let WebSocketServer = null;
try { ({ WebSocketServer } = require('ws')); }
catch (e) { console.warn('PvP is off: add "ws" to package.json and run npm install.'); }

const app  = express();
const PORT = process.env.PORT || 3000;

/* Where to keep scores.json.
   On Render you can attach a Persistent Disk and set DATA_DIR to its
   mount path (e.g. /var/data) so scores survive redeploys. */
const DATA_DIR   = process.env.DATA_DIR || __dirname;
const SCORE_FILE = path.join(DATA_DIR, 'scores.json');

/* How many pilots the leaderboard shows at most. */
const TOP_N = 50;

/* ============================================================
   READING AND WRITING THE SCORE FILE
   ============================================================ */

/* scores lives in memory while the server runs. The file on disk is
   just the backup copy so nothing is lost when the server restarts. */
let scores = {};

function loadScores() {
  try {
    const raw = fs.readFileSync(SCORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      scores = parsed;
      console.log(`Loaded ${Object.keys(scores).length} pilot record(s).`);
      return;
    }
  } catch (err) {
    // No file yet (first ever run), or it got corrupted. Start fresh.
    if (err.code !== 'ENOENT') console.warn('Could not read scores.json:', err.message);
  }
  scores = {};
}

/* Writing to disk on EVERY single score would be slow, so we wait a
   moment and batch the writes together. */
let saveTimer = null;
let saving    = false;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveScores(); }, 800);
}

function saveScores() {
  if (saving) { scheduleSave(); return; }
  saving = true;

  /* Write to a temporary file first, then rename it over the real one.
     Renaming is instant, so the real file is never left half-written
     if the server dies mid-save. */
  const tmp = SCORE_FILE + '.tmp';
  const data = JSON.stringify(scores, null, 2);

  fs.writeFile(tmp, data, 'utf8', (err) => {
    if (err) { saving = false; console.error('Save failed:', err.message); return; }
    fs.rename(tmp, SCORE_FILE, (err2) => {
      saving = false;
      if (err2) console.error('Save rename failed:', err2.message);
    });
  });
}

loadScores();

/* Last-chance save if Render shuts the server down. */
function shutdown() {
  try { fs.writeFileSync(SCORE_FILE, JSON.stringify(scores, null, 2), 'utf8'); } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT',  shutdown);

/* ============================================================
   MIDDLEWARE (stuff that runs on every request)
   ============================================================ */

/* Understand JSON that the game sends us. The limit stops anyone
   trying to flood us with a giant message. */
app.use(express.json({ limit: '8kb' }));

/* CORS: lets the game talk to this server even when the page itself is
   opened from somewhere else (like a Render Static Site, or a file on
   your own computer while you are testing). */
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* A very simple rate limit so one person cannot spam a thousand scores
   a second. Each IP address gets 30 writes per minute. */
const hits = new Map();
function rateLimit(req, res, next) {
  const ip  = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip || 'unknown';
  const now = Date.now();
  const rec = hits.get(ip);

  if (!rec || now > rec.reset) {
    hits.set(ip, { count: 1, reset: now + 60_000 });
    return next();
  }
  if (rec.count >= 30) {
    return res.status(429).json({ error: 'Slow down a moment — too many requests.' });
  }
  rec.count++;
  next();
}

/* Throw away old rate-limit records now and then so memory stays small. */
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of hits) if (now > rec.reset) hits.delete(ip);
}, 120_000).unref();

/* ============================================================
   CHECKING WHAT THE GAME SENDS US
   Never trust data from a browser — anyone can edit it.
   ============================================================ */

function cleanName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 24) return null;
  /* Letters, numbers, spaces, dash, underscore and dot only.
     This blocks anyone putting HTML or weird characters in. */
  if (!/^[A-Za-z0-9 ._-]+$/.test(trimmed)) return null;
  return trimmed;
}

function cleanNumber(value, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

/* The three branches, and the biggest number we believe for each field. */
const CLASSES = ['plane', 'tank', 'ship'];
const LIMITS  = { best: 100000, totalKills: 10000000, sorties: 1000000, wave: 100000 };

function readNumbers(from) {
  const src = from && typeof from === 'object' ? from : {};
  const out = {};
  for (const f in LIMITS) out[f] = cleanNumber(src[f], LIMITS[f]);
  return out;
}

/* One branch of a saved record. Records from before tanks and ships have no
   "classes" part: everything in them was scored in planes. */
function classRecord(rec, c) {
  if (!rec) return {};
  if (rec.classes) return rec.classes[c] || {};
  return c === 'plane' ? rec : {};
}

/* ============================================================
   ROUTE 1 — SAVE A SCORE
   The game calls this after every sortie.
   ============================================================ */
app.post('/api/score', rateLimit, (req, res) => {
  const body = req.body || {};

  const name = cleanName(body.username);
  if (!name) {
    return res.status(400).json({ error: 'Callsign must be 2-24 letters, numbers, spaces, . _ or -' });
  }

  const key      = name.toLowerCase();
  const existing = scores[key];

  /* Planes, tanks and ships each keep their own numbers. A game page from
     before tanks and ships existed sends only one set, which is planes. */
  const sent    = body.classes && typeof body.classes === 'object' ? body.classes : { plane: body };
  const classes = {};
  for (const c of CLASSES) {
    const was = classRecord(existing, c);
    const now = readNumbers(sent[c]);
    /* Only ever move the numbers UP. That way an old save or a weaker run
       can never wipe out a pilot's real best score. */
    classes[c] = {};
    for (const f in LIMITS) classes[c][f] = Math.max(was[f] || 0, now[f]);
  }

  /* The overall row: best sortie in any of the three, and all kills added up. */
  const all = Object.values(classes);
  const old = existing || {};
  scores[key] = {
    username:   name,
    best:       Math.max(old.best       || 0, ...all.map(r => r.best)),
    totalKills: Math.max(old.totalKills || 0, all.reduce((n, r) => n + r.totalKills, 0)),
    sorties:    Math.max(old.sorties    || 0, all.reduce((n, r) => n + r.sorties, 0)),
    wave:       Math.max(old.wave       || 0, ...all.map(r => r.wave)),
    classes,
    pf:         old.pf,              // PvP wins, written only by the referee below
    updated:    Date.now(),
  };

  scheduleSave();

  /* Tell the game what rank that pilot now sits at. */
  const board = rankedBoard();
  const rank  = board.findIndex(e => e.username.toLowerCase() === key) + 1;

  res.json({ ok: true, rank, total: board.length, entry: scores[key] });
});

/* ============================================================
   ROUTE 2 — READ THE LEADERBOARD
   ============================================================ */

/* which = 'plane', 'tank' or 'ship' for one board, anything else for overall */
function rankedBoard(which) {
  let list = Object.values(scores);
  /* PvP board: most wins first. best = wins, wave = fights, totalKills = knock-outs */
  if (which === 'pvp') {
    return list.filter(e => e.pf && e.pf.fights > 0)
      .map(e => ({ username: e.username, updated: e.updated, best: e.pf.wins, wave: e.pf.fights, totalKills: e.pf.kos }))
      .sort((a, b) => b.best - a.best || a.wave - b.wave || b.totalKills - a.totalKills);
  }
  if (CLASSES.includes(which)) {
    list = list
      .map(e => ({ ...classRecord(e, which), username: e.username, updated: e.updated }))
      .filter(e => (e.sorties || 0) > 0 || (e.totalKills || 0) > 0);
  }
  return list.sort((a, b) =>
    (b.best       || 0) - (a.best       || 0) ||   // best single sortie first
    (b.wave       || 0) - (a.wave       || 0) ||   // then furthest sortie reached
    (b.totalKills || 0) - (a.totalKills || 0) ||   // then career kills
    (a.updated    || 0) - (b.updated    || 0)      // ties: whoever got there first
  );
}

app.get('/api/leaderboard', (req, res) => {
  const limit = Math.max(1, Math.min(TOP_N, Number(req.query.limit) || 20));
  const which = (CLASSES.includes(req.query.class) || req.query.class === 'pvp') ? req.query.class : 'all';
  const board = rankedBoard(which);

  const top = board.slice(0, limit).map((e, i) => ({
    rank:       i + 1,
    username:   e.username,
    best:       e.best       || 0,
    wave:       e.wave       || 0,
    totalKills: e.totalKills || 0,
    sorties:    e.sorties    || 0,
  }));

  /* If the game tells us who is asking, include their row too —
     handy when they are ranked below the cut-off. */
  const me = cleanName(req.query.me);
  let you = null;
  if (me) {
    const key = me.toLowerCase();
    const idx = board.findIndex(e => e.username.toLowerCase() === key);
    if (idx >= 0) {
      you = {
        rank:       idx + 1,
        username:   board[idx].username,
        best:       board[idx].best       || 0,
        wave:       board[idx].wave       || 0,
        totalKills: board[idx].totalKills || 0,
        sorties:    board[idx].sorties    || 0,
      };
    }
  }

  res.json({ ok: true, class: which, total: board.length, top, you });
});

/* A tiny "are you awake?" endpoint. The game pings this first so it can
   warn you while a sleeping free Render server wakes up. */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, pilots: Object.keys(scores).length, pvp: !!WebSocketServer, uptime: Math.round(process.uptime()) });
});

/* ============================================================
   SERVE THE GAME ITSELF
   ============================================================ */
/* The game page itself is never cached, so a new deploy shows up straight
   away instead of the browser keeping the old one for an hour. Everything
   else (pictures, icons) can still be cached. */
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

/* Anything we do not recognise just gets the game page. */
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = http.createServer(app);

/* ============================================================
   PvP — PLAYER FIGHTS
   PFmain : 1 against 1, your own vehicle and weapons
   PFteam : 1 to 3 on each side
   PFwar  : 1 against 1, both are flagships and call in AI units

   Each player's own computer moves their vehicle. This server passes
   those positions on, and keeps the numbers that matter (health,
   score, war points) so nobody can just say "I won".
   ============================================================ */
const MODES = {
  main: { side: 1, first: 3, hpMul: 1 },
  team: { side: 3, first: 5, hpMul: 1 },
  war:  { side: 1, first: 1, hpMul: 3 },
};
const FIRSTS       = [1, 3, 5, 10];
const RESPAWN_MS   = 4000;
const SHIELD_MS    = 3000;         // nobody can hurt you just after you come back
const FIGHT_MS     = 12 * 60000;   // a fight never lasts longer than this
const WAR_POINTS   = { start: 120, perSec: 5, max: 240 };
const WAR_UNITS    = { plane: { cost: 40, hp: 120 }, tank: { cost: 55, hp: 260 }, ship: { cost: 80, hp: 420 } };
const WAR_UNIT_MAX = 8;
const MAX_ROOMS    = 200;

/* Where fights happen: [x, z] on the map, picked to suit who is playing. */
const FIELDS = {
  air:   [[-600, 400], [2400, 1600], [-1500, -2600], [600, -2200]],
  land:  [[4000, 1800], [-1850, -950], [250, -50], [1300, 1000]],
  sea:   [[-2600, 4000], [-3600, 3600], [-1800, 4600]],
  coast: [[-1700, 2950], [-3800, 2350], [-200, 4600]],
};

const rooms = new Map();
const pick  = list => list[Math.floor(Math.random() * list.length)];
const num   = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo; };
const word  = v => (typeof v === 'string' && /^[a-z0-9_]{1,14}$/i.test(v) ? v : null);
const send  = (p, msg) => { if (p.ws.readyState === 1) p.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); };
const toAll = (room, msg, except) => { const text = JSON.stringify(msg); for (const p of room.players) if (p !== except) send(p, text); };

/* Codes skip letters that look alike (I, L, O, 0, 1) and vowels, so they
   are easy to read out and never spell a word. */
function newCode() {
  const abc = 'BCDFGHJKMNPQRSTVWXZ23456789';
  for (let t = 0; t < 50; t++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += abc[Math.floor(Math.random() * abc.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

/* What a player brings: vehicle, health and weapon names. */
function readKit(k) {
  k = k && typeof k === 'object' ? k : {};
  return {
    cls: CLASSES.includes(k.cls) ? k.cls : 'plane',
    veh: word(k.veh) || 'kestrel',
    hp:  Math.round(num(k.hp, 60, 3500)),
    wp:  (Array.isArray(k.wp) ? k.wp : []).map(word).filter(Boolean).slice(0, 10),
  };
}

const roomView = room => ({
  t: 'room', code: room.code, mode: room.mode, first: room.first, state: room.state, host: room.host.id,
  players: room.players.map(p => ({ id: p.id, name: p.name, team: p.team, ready: p.ready, ...p.kit })),
});
const teamCount = (room, t) => room.players.filter(p => p.team === t).length;

function leaveRoom(p, why) {
  const room = p.room;
  if (!room) return;
  p.room = null;
  room.players = room.players.filter(q => q !== p);
  if (!room.players.length) { endTimers(room); rooms.delete(room.code); return; }
  if (room.host === p) room.host = room.players[0];
  if (room.state === 'fight') {
    for (const [id, u] of room.units) if (u.owner === p.id) room.units.delete(id);
    toAll(room, { t: 'gone', id: p.id, name: p.name });
    const left = [0, 1].filter(t => teamCount(room, t) > 0);
    if (left.length < 2) finish(room, left[0], why || 'left');
  }
  toAll(room, roomView(room));
}

function joinRoom(p, room) {
  leaveRoom(p);
  p.room  = room;
  p.ready = false;
  p.team  = teamCount(room, 0) <= teamCount(room, 1) ? 0 : 1;
  room.players.push(p);
  toAll(room, roomView(room));
}

function endTimers(room) { clearTimeout(room.clock); for (const t of room.waits) clearTimeout(t); room.waits = []; }

function startFight(room) {
  const M = MODES[room.mode], kinds = new Set(room.players.map(p => p.kit.cls));
  const field = room.mode === 'war' || (kinds.has('ship') && kinds.size > 1) ? 'coast'
              : kinds.has('ship') ? 'sea' : kinds.has('tank') ? 'land' : 'air';
  room.state = 'fight';
  room.decided = false;
  room.score = [0, 0];
  room.units = new Map();
  room.nextUnit = 1e9;              // far above any player's number
  room.began = Date.now();
  room.waits = [];
  for (const p of room.players) {
    p.hpMax = Math.round(p.kit.hp * M.hpMul);
    p.hp    = p.hpMax;
    p.down  = false;
    p.safeTill = Date.now() + 6000;
    p.kos = 0; p.downs = 0; p.dealt = 0;
    p.points = WAR_POINTS.start; p.pointsAt = Date.now() + 4000;
    p.budget = 4000; p.budgetAt = Date.now();
  }
  toAll(room, {
    t: 'start', mode: room.mode, first: room.first, home: pick(FIELDS[field]), field, spin: Math.random() * 6.283,
    players: room.players.map(p => ({ id: p.id, name: p.name, team: p.team, hpMax: p.hpMax, ...p.kit })),
  });
  room.clock = setTimeout(() => {
    const [a, b] = room.score;
    finish(room, a === b ? -1 : a > b ? 0 : 1, 'time');
  }, FIGHT_MS);
}

function finish(room, winner, why) {
  if (room.state !== 'fight') return;
  room.state = 'lobby';
  endTimers(room);
  const secs = Math.round((Date.now() - room.began) / 1000);
  for (const p of room.players) {
    p.ready = false;
    /* A fight only counts on the Ace Board if something really happened. */
    if (winner !== undefined && (secs > 20 || p.kos || p.downs)) {
      const key = p.name.toLowerCase();
      const rec = scores[key] || (scores[key] = { username: p.name, best: 0, totalKills: 0, sorties: 0, wave: 0, updated: Date.now() });
      rec.pf = rec.pf || { wins: 0, fights: 0, kos: 0 };
      rec.pf.fights++;
      rec.pf.kos += p.kos;
      if (p.team === winner) rec.pf.wins++;
      scheduleSave();
    }
  }
  toAll(room, {
    t: 'over', winner: winner === undefined ? -1 : winner, why, secs, score: room.score,
    players: room.players.map(p => ({ id: p.id, name: p.name, team: p.team, kos: p.kos, downs: p.downs, dealt: Math.round(p.dealt) })),
  });
  toAll(room, roomView(room));
}

/* Somebody ran out of health, or flew into a hill (by = null). */
function knockOut(room, p, by, why) {
  if (p.down || room.state !== 'fight' || room.decided) return;
  p.down = true; p.hp = 0; p.downs++;
  if (by && by !== p) by.kos++;
  const other = 1 - p.team;
  room.score[other]++;
  toAll(room, { t: 'down', id: p.id, by: by ? by.id : 0, why: word(why) || 'shot', score: room.score });
  if (room.score[other] >= room.first) {
    room.decided = true;               // nothing after the winning knock-out counts
    room.waits.push(setTimeout(() => finish(room, other, 'score'), 2600));
    return;
  }
  room.waits.push(setTimeout(() => {
    if (room.state !== 'fight' || p.room !== room) return;
    p.down = false; p.hp = p.hpMax; p.safeTill = Date.now() + SHIELD_MS;
    toAll(room, { t: 'up', id: p.id, hp: p.hp, safe: SHIELD_MS });
  }, RESPAWN_MS));
}

/* A shooter says "I hit them for this much". We check it is possible. */
function takeHits(room, p, hits) {
  if (!Array.isArray(hits) || room.decided) return;
  const now = Date.now();
  p.budget   = Math.min(6000, p.budget + (now - p.budgetAt) * 2.5);    // the most damage anyone could do over time
  p.budgetAt = now;
  for (const h of hits.slice(0, 24)) {
    if (!Array.isArray(h)) continue;
    const dmg = num(h[1], 0, 3000);
    if (dmg <= 0 || dmg > p.budget) continue;
    const id = Number(h[0]), foe = room.players.find(q => q.id === id);
    if (foe) {
      if (foe.team === p.team || foe.down || now < foe.safeTill) continue;
      p.budget -= dmg; p.dealt += Math.min(dmg, foe.hp);
      foe.hp = Math.max(0, foe.hp - dmg);
      toAll(room, { t: 'hp', id, hp: Math.round(foe.hp), by: p.id });
      if (foe.hp <= 0) knockOut(room, foe, p, 'shot');
    } else {
      const u = room.units.get(id);
      if (!u || u.team === p.team) continue;
      p.budget -= dmg;
      u.hp = Math.max(0, u.hp - dmg);
      if (u.hp <= 0) { room.units.delete(id); p.points = Math.min(WAR_POINTS.max, warPoints(p) + 10); toAll(room, { t: 'udown', id, by: p.id }); send(p, { t: 'pts', n: p.points }); }
      else toAll(room, { t: 'hp', id, hp: Math.round(u.hp), by: p.id });
    }
  }
}
function warPoints(p) {
  const now = Date.now();
  if (now > p.pointsAt) { p.points = Math.min(WAR_POINTS.max, p.points + (now - p.pointsAt) / 1000 * WAR_POINTS.perSec); p.pointsAt = now; }
  return p.points;
}

/* Only plain numbers get passed on to other players. */
const numbers = (list, max) => Array.isArray(list) && list.length <= max && list.every(v => typeof v === 'number' && Number.isFinite(v));

const HANDLERS = {
  make(p, m) {
    if (!MODES[m.mode]) return;
    if (rooms.size >= MAX_ROOMS) return send(p, { t: 'err', m: 'All rooms are full right now. Try again in a bit.' });
    const code = newCode();
    if (!code) return;
    const room = { code, mode: m.mode, first: MODES[m.mode].first, state: 'lobby', players: [], host: p, units: new Map(), waits: [], score: [0, 0] };
    p.kit = readKit(m.kit);
    rooms.set(code, room);
    joinRoom(p, room);
  },
  join(p, m) {
    const now = Date.now();
    p.tries = (p.tries || []).filter(t => now - t < 60000);
    if (p.tries.length >= 15) return send(p, { t: 'err', m: 'Too many tries. Wait a minute.' });
    p.tries.push(now);
    const room = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!room) return send(p, { t: 'err', m: 'No room has that code. Check it with your friend.' });
    if (room === p.room) return;
    if (room.state !== 'lobby') return send(p, { t: 'err', m: 'That fight has already started. Join when it ends.' });
    if (room.players.length >= MODES[room.mode].side * 2) return send(p, { t: 'err', m: 'That room is full.' });
    p.kit = readKit(m.kit);
    joinRoom(p, room);
  },
  kit(p, m)   { if (p.room && p.room.state === 'lobby') { p.kit = readKit(m.kit); toAll(p.room, roomView(p.room)); } },
  ready(p, m) { if (p.room && p.room.state === 'lobby') { p.ready = !!m.on; toAll(p.room, roomView(p.room)); } },
  leave(p)    { leaveRoom(p); send(p, { t: 'left' }); },
  /* players pick their own side; whoever made the room can move anyone */
  team(p, m) {
    const room = p.room;
    if (!room || room.state !== 'lobby') return;
    const who = m.id && room.host === p ? room.players.find(q => q.id === m.id) : p;
    const to = m.team ? 1 : 0;
    if (!who || who.team === to) return;
    if (teamCount(room, to) >= MODES[room.mode].side) {
      if (MODES[room.mode].side > 1) return send(p, { t: 'err', m: 'That side is full. The most on one side is 3.' });
      for (const q of room.players) if (q.team === to) q.team = 1 - to;         // 1 against 1: swap
    }
    who.team = to;
    toAll(room, roomView(room));
  },
  first(p, m) { const r = p.room; if (r && r.host === p && r.state === 'lobby' && r.mode !== 'war' && FIRSTS.includes(m.n)) { r.first = m.n; toAll(r, roomView(r)); } },
  kick(p, m)  { const r = p.room; if (r && r.host === p && r.state === 'lobby') { const q = r.players.find(x => x.id === m.id); if (q && q !== p) { leaveRoom(q); send(q, { t: 'left', m: 'You were removed from the room.' }); } } },
  go(p) {
    const r = p.room;
    if (!r || r.host !== p || r.state !== 'lobby') return;
    if (!teamCount(r, 0) || !teamCount(r, 1)) return send(p, { t: 'err', m: 'Each side needs at least one player.' });
    if (r.players.some(q => q !== p && !q.ready)) return send(p, { t: 'err', m: 'Wait until everyone is ready.' });
    startFight(r);
  },
  /* the live part, many times a second */
  s(p, m) {
    const r = p.room;
    if (!r || r.state !== 'fight') return;
    p.seen = Date.now();
    if (m.h) takeHits(r, p, m.h);
    const out = { t: 's', i: p.id, c: num(m.c, 0, 1e12) };
    if (numbers(m.p, 14) && !p.down) out.p = m.p;
    if (Array.isArray(m.u)) out.u = m.u.slice(0, WAR_UNIT_MAX).filter(u => numbers(u, 14) && r.units.has(u[0]) && r.units.get(u[0]).owner === p.id);
    if (Array.isArray(m.b)) out.b = m.b.slice(0, 48).filter(b => Array.isArray(b) && b.length === 9 && word(b[0]) && numbers(b.slice(1), 8));
    toAll(r, out, p);
  },
  crash(p, m) { if (p.room && p.room.state === 'fight' && Date.now() > p.room.began + 1500) knockOut(p.room, p, null, m.why); },
  say(p, m)   { const now = Date.now(); if (p.room && now - (p.saidAt || 0) > 1200) { p.saidAt = now; toAll(p.room, { t: 'say', id: p.id, name: p.name, n: num(m.n, 0, 5) | 0 }); } },
  /* PFwar: call in an AI plane, tank or ship */
  call(p, m) {
    const r = p.room, W = WAR_UNITS[m.k];
    if (!r || r.state !== 'fight' || r.mode !== 'war' || !W || p.down) return;
    const mine = [...r.units.values()].filter(u => u.owner === p.id).length, pts = warPoints(p);
    if (mine >= WAR_UNIT_MAX) return send(p, { t: 'err', m: 'You can have 8 units out at once.' });
    if (pts < W.cost) return send(p, { t: 'err', m: 'Not enough war points yet.' });
    p.points = pts - W.cost;
    const id = r.nextUnit++;
    r.units.set(id, { owner: p.id, team: p.team, hp: W.hp });
    toAll(r, { t: 'unit', id, owner: p.id, team: p.team, k: m.k, veh: word(m.veh) || '', hp: W.hp });
    send(p, { t: 'pts', n: p.points });
  },
  ucrash(p, m) { const r = p.room; if (!r) return; const u = r.units.get(m.id); if (u && u.owner === p.id) { r.units.delete(m.id); toAll(r, { t: 'udown', id: m.id, by: 0 }); } },
};

if (WebSocketServer) {
  const wss = new WebSocketServer({ server, path: '/pvp', maxPayload: 16 * 1024 });
  let nextId = 1;
  wss.on('connection', ws => {
    if (wss.clients.size > MAX_ROOMS * 4) { ws.close(); return; }
    const p = { ws, id: 0, name: null, room: null, kit: readKit(), ready: false, seen: Date.now() };
    let count = 0, tick = Date.now();
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => leaveRoom(p));
    ws.on('message', raw => {
      const now = Date.now();
      if (now - tick > 1000) { tick = now; count = 0; }
      if (++count > 90) return;                       // far more than the game ever sends
      let m;
      try { m = JSON.parse(raw); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'ping') return send(p, { t: 'pong', c: num(m.c, 0, 1e13) });
      if (m.t === 'hello') {
        if (p.name) return;
        p.name = cleanName(m.name);
        if (!p.name) return send(p, { t: 'err', m: 'That callsign will not work here.' });
        p.id = nextId++;
        return send(p, { t: 'hi', id: p.id });
      }
      if (p.name && Object.prototype.hasOwnProperty.call(HANDLERS, m.t)) HANDLERS[m.t](p, m);
    });
  });
  /* drop players whose connection died without saying goodbye */
  setInterval(() => {
    for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
    for (const r of rooms.values()) if (r.state === 'fight') for (const p of [...r.players]) if (Date.now() - p.seen > 25000 && Date.now() - r.began > 25000) { leaveRoom(p, 'left'); send(p, { t: 'left', m: 'You were away too long, so you left the fight.' }); }
  }, 10_000).unref();
}

server.listen(PORT, () => {
  console.log(`ATTRITION server flying on port ${PORT}`);
  console.log(`Scores file: ${SCORE_FILE}`);
  console.log(`PvP: ${WebSocketServer ? 'on' : 'off'}`);
});
