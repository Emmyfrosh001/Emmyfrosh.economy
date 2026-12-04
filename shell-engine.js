'use strict';
// ================================================================
// Shell game engine (zero dependencies) – 3 cups, 1 ball. The player picks a cup.
//   • The SERVER hides the ball (crypto random). The browser only draws the result.
//   • One round is settled instantly, so there is nothing to "hold": the stake leaves the wallet
//     and the win is added in the same moment. Money goes to the bot exactly like slots do it
//     (small ledger -> ONE net add/remove at a time -> the bot applies it).
//   • Difficulty = the share of all stakes the house keeps in the long run.
//     Chance to win = 1 in 3, so the pay is  (return rate) x 3  times the stake.
//   • Admin settings (on/off, difficulty, min/max stake) live in data/shell.json.
// ================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIFFICULTY = {
  easy:   { label: 'Easy',   rtp: 0.97 },
  normal: { label: 'Normal', rtp: 0.94 },
  hard:   { label: 'Hard',   rtp: 0.88 }
};
const DEFAULTS = { enabled: true, difficulty: 'normal', minBet: 1, maxBet: 0 };     // maxBet 0 = no limit
const MAX_STAKE = 1e12;
const CUPS = 3;
const round2 = (x) => Math.round(x * 100) / 100;
const multOf = (rtp) => round2(rtp * CUPS);          // what a found ball pays, as a multiple of the stake

function cleanSettings(s) {
  s = s || {};
  const int = (v, def) => { v = Math.floor(Number(v)); return Number.isFinite(v) && v >= 0 ? Math.min(v, MAX_STAKE) : def; };
  const minBet = Math.max(1, int(s.minBet, DEFAULTS.minBet));
  let maxBet = int(s.maxBet, DEFAULTS.maxBet);
  if (maxBet && maxBet < minBet) maxBet = minBet;
  return { enabled: s.enabled !== false, difficulty: DIFFICULTY[s.difficulty] ? s.difficulty : DEFAULTS.difficulty, minBet, maxBet };
}

module.exports = function createShell(opts) {
  const { dataDir, send, readBody, getAcc, getWallet, queueAdj, getAdj, save, hit } = opts;
  const FILE = path.join(dataDir, 'shell.json');
  let store = { ledger: {}, settings: {}, stats: { plays: 0, staked: 0, paid: 0, since: Date.now() } };
  try { store = Object.assign(store, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
  if (!store.ledger || typeof store.ledger !== 'object') store.ledger = {};
  if (!store.stats || typeof store.stats !== 'object') store.stats = { plays: 0, staked: 0, paid: 0, since: Date.now() };
  store.settings = cleanSettings(store.settings);

  const ledger = (number, jid, name) => {
    let l = store.ledger[number];
    if (!l) l = store.ledger[number] = { jid, name, pending: 0, inflight: 0, adjId: null, retryAt: 0, fails: 0 };
    if (jid) l.jid = jid; if (name) l.name = name;
    return l;
  };
  const net = (number) => { const l = store.ledger[number]; return l ? l.pending + l.inflight : 0; };

  let dirty = false, saving = false;
  function flush() {
    if (!dirty || saving) return;
    saving = true; dirty = false;
    const tmp = FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(store), (e) => {
      if (!e) fs.rename(tmp, FILE, () => { saving = false; if (dirty) flush(); });
      else { saving = false; dirty = true; }
    });
  }
  const touch = () => { dirty = true; };
  setInterval(flush, 1500).unref();
  const flushSync = () => { try { fs.writeFileSync(FILE, JSON.stringify(store)); } catch {} };
  process.on('SIGTERM', () => { flushSync(); process.exit(0); });
  process.on('SIGINT', () => { flushSync(); process.exit(0); });
  touch();

  function walletOf(acc) {
    const w = getWallet(acc);
    if (!w) return null;
    return { jid: w.jid, name: w.name, have: Math.max(0, Math.floor(w.balance + net(acc.number))) };
  }
  function check(l) {
    if (!l.adjId) return false;
    const a = getAdj(l.adjId), st = a && a.status;
    if (st === 'done') { l.inflight = 0; l.adjId = null; l.fails = 0; touch(); return true; }
    if (!a || st === 'failed' || st === 'cancelled') {
      l.pending += l.inflight; l.inflight = 0; l.adjId = null; l.fails++;
      l.retryAt = Date.now() + Math.min(300000, 20000 * l.fails);
      touch(); return true;
    }
    return false;
  }
  function onAck(id) { for (const l of Object.values(store.ledger)) if (l.adjId === id) check(l); }
  function settleTick() {
    const now = Date.now();
    for (const [n, l] of Object.entries(store.ledger)) {
      if (l.adjId) { check(l); continue; }
      if (!l.pending) { if (!l.inflight) { delete store.ledger[n]; touch(); } continue; }
      if (now < l.retryAt || !l.jid) continue;
      const a = queueAdj(l.jid, l.name, l.pending > 0 ? 'add' : 'remove', Math.abs(l.pending));
      l.adjId = a.id; l.inflight = l.pending; l.pending = 0; touch(); save();
    }
  }
  setInterval(settleTick, 1000).unref();

  function play(acc, body) {
    const st = store.settings;
    if (!st.enabled) return { status: 400, error: 'game_off' };
    const stake = Math.floor(Number(String(body && body.amount !== undefined ? body.amount : '').replace(/[,\s]/g, '')));
    if (!Number.isFinite(stake) || stake < st.minBet) return { status: 400, error: 'bad_amount' };
    if (stake > MAX_STAKE || (st.maxBet && stake > st.maxBet)) return { status: 400, error: 'too_big' };
    const pick = Number(body && body.pick);
    if (!Number.isInteger(pick) || pick < 0 || pick >= CUPS) return { status: 400, error: 'bad_pick' };
    const w = walletOf(acc);
    if (!w) return { status: 400, error: 'no_wallet' };
    if (w.have < 1) return { status: 400, error: 'no_money' };
    if (w.have < stake) return { status: 400, error: 'insufficient' };
    const mult = multOf(DIFFICULTY[st.difficulty].rtp);
    const ball = crypto.randomInt(CUPS);                         // the hidden ball: 0, 1 or 2
    const won = ball === pick;
    const win = won ? Math.min(MAX_STAKE * 10, Math.floor(stake * mult + 1e-9)) : 0;
    const l = ledger(acc.number, w.jid, w.name);
    l.pending += win - stake;
    store.stats.plays++; store.stats.staked += stake; store.stats.paid += win;
    touch();
    return { status: 200, ball, pick, won, win };
  }

  function info() {
    const st = store.settings, rtp = DIFFICULTY[st.difficulty].rtp;
    return { enabled: st.enabled, minBet: st.minBet, maxBet: st.maxBet, cups: CUPS, mult: multOf(rtp), rtp: round2(rtp * 100) };
  }
  function setSettings(patch) {
    const next = Object.assign({}, store.settings, patch || {});
    if (patch && patch.difficulty !== undefined && !DIFFICULTY[patch.difficulty]) return { error: 'bad_difficulty' };
    const clean = cleanSettings(next);
    if (clean.maxBet !== next.maxBet && Number(next.maxBet) > 0) return { error: 'bad_limits' };
    store.settings = clean; touch();
    return { settings: clean };
  }
  function adminInfo() {
    const s = store.stats;
    return { settings: store.settings, difficulties: Object.fromEntries(Object.entries(DIFFICULTY).map(([k, v]) => [k, { label: v.label, rtp: v.rtp, mult: multOf(v.rtp) }])), stats: { plays: s.plays, staked: s.staked, paid: s.paid, houseNet: s.staked - s.paid, since: s.since } };
  }
  function resetStats() { store.stats = { plays: 0, staked: 0, paid: 0, since: Date.now() }; touch(); }

  async function handle(req, res, p) {
    const acc = getAcc(req);
    if (p === '/shell/state' && req.method === 'GET') {
      const w = acc ? walletOf(acc) : null;
      return send(res, 200, Object.assign({ ok: true, loggedIn: !!acc, balance: w ? w.have : null, hasWallet: !!w }, info()));
    }
    if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not_found' });
    if (req.headers['x-requested-with'] !== 'XMLHttpRequest') return send(res, 403, { ok: false, error: 'bad_request' });
    if (!acc) return send(res, 401, { ok: false, error: 'not_logged_in' });
    if (hit('shell', acc.number, 150, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    if (p !== '/shell/play') return send(res, 404, { ok: false, error: 'not_found' });
    const r = play(acc, await readBody(req));
    if (r.status !== 200) return send(res, r.status, { ok: false, error: r.error });
    const w = walletOf(acc);
    return send(res, 200, { ok: true, ball: r.ball, pick: r.pick, won: r.won, win: r.win, balance: w ? w.have : 0 });
  }

  return {
    handle, onAck, setSettings, adminInfo, resetStats,
    hold: (number) => Math.max(0, -net(number)),
    _test: { multOf, DIFFICULTY }
  };
};
