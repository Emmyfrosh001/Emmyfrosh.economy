'use strict';
// Shell game — browser side. The server hides the ball and decides every win;
// this file only draws the shuffle and the result (and sends the stake and your cup).
const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n || 0).toLocaleString();
const ERR = {
  not_logged_in: 'Please log in first.',
  bad_amount: 'Enter a valid stake.',
  bad_pick: 'Pick a cup first.',
  too_big: 'That stake is above the maximum.',
  insufficient: 'Not enough money in your wallet for that stake.',
  no_money: 'Your wallet is empty. You can play again when you have money.',
  no_wallet: 'Your wallet was not found yet. Use the bot once, then try again.',
  game_off: 'The shell game is closed right now.',
  rate_limited: 'Slow down a little and try again.',
  bad_request: 'Something went wrong. Refresh the page.'
};
let S = null, me = false, bal = 0, busy = false, pick = null, toastT, hist = [];
const cups = [...document.querySelectorAll('.cupw')];
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

function toast(msg, bad) {
  const t = $('toast'); t.textContent = msg; t.className = 's-toast' + (bad ? ' bad' : ''); t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 4500);
}
function parseAmt(s) {                          // 250, 1,500, 2.5k, 1m …
  const m = String(s).toLowerCase().replace(/[,\s_]/g, '').match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  return m ? Math.floor(parseFloat(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1)) : 0;
}
const stake = () => parseAmt($('amt').value);
function setBal(n) { bal = n; $('bal').textContent = fmt(n); }
function countTo(el, to, ms) {
  const from = Number(String(el.textContent).replace(/[^0-9]/g, '')) || 0, t0 = performance.now();
  const step = (t) => { const k = Math.min(1, (t - t0) / ms); el.textContent = fmt(Math.round(from + (to - from) * k)); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || 'failed');
  return j;
}

// ── drawing ─────────────────────────────────────────────────
const slotOf = [0, 1, 2];                        // which slot each cup stands on
function place() { cups.forEach((c, i) => c.style.setProperty('--s', slotOf[i])); }
function cupAtSlot(s) { return slotOf.indexOf(s); }
function reset() {
  cups.forEach((c, i) => { c.classList.remove('up', 'has', 'good', 'bad', 'sel'); slotOf[i] = i; });
  place();
}
function selectCup(i) {
  if (busy) return;
  pick = i;
  cups.forEach((c, k) => c.classList.toggle('sel', k === i));
  ui();
}
cups.forEach((c, i) => {
  c.onclick = () => selectCup(i);
  c.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectCup(i); } };
});

async function animate(res) {
  // The cup you tapped travels with the shuffle. Win: the ball is under YOUR cup. Loss: under one of the other two.
  const ballCup = res.won ? res.pick : (res.pick + 1 + Math.floor(Math.random() * 2)) % 3;
  res.cup = ballCup;
  const swaps = [], n = calm ? 4 : 9;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(Math.random() * 3); let b = Math.floor(Math.random() * 3);
    if (b === a) b = (a + 1 + Math.floor(Math.random() * 2)) % 3;
    swaps.push([a, b]);
  }
  reset(); cups[res.pick].classList.add('sel'); cups[ballCup].classList.add('has');
  // show the ball, hide it, shuffle
  cups[ballCup].classList.add('up'); await wait(calm ? 300 : 650);
  cups[ballCup].classList.remove('up'); await wait(calm ? 100 : 450);
  const step = calm ? 150 : 330;
  for (const [a, b] of swaps) {
    const ca = cupAtSlot(a), cb = cupAtSlot(b);
    slotOf[ca] = b; slotOf[cb] = a; place(); await wait(step + 30);
  }
  await wait(250);
  // reveal: your cup first, then the one with the ball
  cups[res.pick].classList.add('up', res.won ? 'good' : 'bad');
  await wait(calm ? 300 : 800);
  if (!res.won) { cups[ballCup].classList.add('up', 'good'); await wait(calm ? 300 : 700); }
}
function showResult(res, amount) {
  $('lastWin').textContent = fmt(res.win); $('lastWin').classList.toggle('won', res.win > 0);
  $('winTag').textContent = res.won ? 'FOUND IT' : 'NOT HERE'; $('winAmt').textContent = res.won ? '+' + fmt(res.win) : '-' + fmt(amount);
  $('winPop').hidden = false;
  $('hint').textContent = res.won ? 'You found the ball!' : 'The ball was under cup ' + (res.cup + 1) + '. Try again!';
  hist.unshift(res.won); hist.length = Math.min(hist.length, 12);
  const h = $('hist'); h.replaceChildren(); hist.forEach(w => { const i = document.createElement('i'); if (w) i.className = 'w'; h.append(i); });
}

// ── playing ─────────────────────────────────────────────────
function ui() {
  $('play').disabled = busy;
  $('playSub').textContent = busy ? 'Good luck…' : pick === null ? 'Pick a cup first' : 'Cup ' + (pick + 1) + ' · stake ' + fmt(stake() || 0);
  $('totBet').textContent = fmt(stake() || 0);
  $('stage').classList.toggle('busy', busy);
}
async function doPlay() {
  if (busy) return;
  if (!me) { toast('Please log in first.', true); return; }
  if (!S.enabled) { toast(ERR.game_off, true); return; }
  if (pick === null) { toast(ERR.bad_pick, true); return; }
  const amount = stake();
  if (!amount || amount < S.minBet) { toast('The minimum stake is ' + fmt(S.minBet) + '.', true); return; }
  if (S.maxBet && amount > S.maxBet) { toast('The maximum stake is ' + fmt(S.maxBet) + '.', true); return; }
  if (amount > bal) { toast(bal < 1 ? ERR.no_money : ERR.insufficient, true); return; }
  busy = true; ui(); $('winPop').hidden = true; $('lastWin').classList.remove('won'); $('hint').textContent = 'Watch the cups…';
  let res;
  try { res = await api('/shell/play', { amount, pick }); }
  catch (e) { busy = false; ui(); $('hint').textContent = 'Tap a cup to pick it'; toast(ERR[e.message] || 'No connection. Try again.', true); return; }
  setBal(bal - amount);                                               // the stake leaves the wallet now…
  await animate(res);
  showResult(res, amount);
  if (res.win > 0) { countTo($('bal'), res.balance, 600); bal = res.balance; } else setBal(res.balance);   // …and the win lands when the cups lift
  busy = false; gate(); ui();
  await wait(calm ? 400 : 1600);
  if (!busy) { reset(); pick = null; ui(); }                           // cups go back, pick again
}
function gate() {
  $('balChip').hidden = !me; $('hdLogin').hidden = me; $('hdSignup').hidden = me; $('loginNote').hidden = me;
  $('noMoney').hidden = !(me && S.hasWallet && bal < Math.max(1, S.minBet));
  $('closedNote').hidden = S.enabled;
}
$('play').onclick = doPlay;

// ── stake box ───────────────────────────────────────────────
const LADDER = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 500000, 1000000];
$('plus').onclick = () => { const c = stake(); $('amt').value = String(LADDER.find(x => x > c) || c); ui(); };
$('minus').onclick = () => { const c = stake(), l = LADDER.filter(x => x < c); $('amt').value = String(l.length ? l[l.length - 1] : (S ? S.minBet : 1)); ui(); };
document.querySelectorAll('.chips button').forEach(b => b.onclick = () => {
  const v = b.dataset.set; let n = v === 'max' ? Math.max(1, Math.min(bal, S.maxBet || bal)) : +v;
  $('amt').value = String(n); ui();
});
$('amt').oninput = ui;
$('amt').onblur = () => { const n = stake(); if (n) $('amt').value = String(n); ui(); };

// ── page data ───────────────────────────────────────────────
async function loadState() {
  try {
    const r = await fetch('/shell/state', { credentials: 'same-origin', cache: 'no-store' }), j = await r.json();
    if (!j.ok) return;
    S = j; me = j.loggedIn; if (!busy) setBal(j.balance || 0);
    const x = (Math.round(j.mult * 100) / 100) + 'x';
    $('payX').textContent = x; $('howX').textContent = x; $('rtp').textContent = 'Pays back ' + j.rtp + '% over time';
    gate(); ui();
  } catch {}
}
reset();
loadState().then(() => { if (S) { $('amt').value = String(Math.max(S.minBet, Math.min(100, S.maxBet || 100))); ui(); } });
setInterval(() => { if (!busy) loadState(); }, 15000);
