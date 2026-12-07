// 모찌 미니게임 서버 (Render용) — 외부 패키지 없이 Node만으로 돌아가요.
// 하는 일: 게임 파일 보내기 + 웹소켓으로 방/위치 공유 + 아이디·비밀번호 계정 + 게임 기록 순위
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const ROOT = path.join(__dirname, '..');
const MAX_PRES = 4096;          // 한 사람 상태 최대 크기
const MAX_MSG = 16384;          // 메시지 한 개 최대 크기
const MAX_ROOM = 40;            // 방 하나 최대 인원

// ---------------- 저장 데이터: 계정(아이디+비밀번호) · 게임 기록 ----------------
// 기본은 server/data.json 파일에 저장해요. Render 무료 서버는 쉬었다 깨어나면 파일이 지워지므로
// 환경 변수 GH_TOKEN(+GH_REPO)을 넣으면 GitHub 저장소의 data 브랜치에 암호화해서 함께 보관해요.
const DATA_FILE = path.join(__dirname, 'data.json');
let DB = { users: {}, rec: {}, worlds: {} };
try { const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (d && d.users) DB = { users: d.users, rec: d.rec || {}, worlds: d.worlds || {} }; } catch (e) {}
let dbDirty = false, ghDirty = false;
const markDirty = () => { dbDirty = true; ghDirty = true; };
setInterval(() => { if (!dbDirty) return; dbDirty = false; fs.writeFile(DATA_FILE, JSON.stringify(DB), () => {}); }, 5000);
const cleanStr = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').slice(0, n);
const okId = s => typeof s === 'string' && (/^[가-힣a-z0-9_]{2,10}$/.test(s) && /[가-힣]/.test(s) || /^[a-z0-9_]{4,16}$/.test(s));
const normId = s => String(s == null ? '' : s).normalize('NFC').trim().toLowerCase();
const okNick = s => s.length >= 2 && s.length <= 10;
const okHash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const okSalt = s => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const eqHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const nickTaken = (nick, id) => Object.entries(DB.users).some(([k, u]) => k !== id && u.nick === nick);
const pub = (id, u) => ({ id, nick: u.nick, created: u.created, salt: u.salt, hash: u.hash });
// 게임별 기록: 1 = 높을수록 좋음, -1 = 낮을수록 좋음
const GAMES = { castle: 1, tag: -1, jump: -1, rhythm: 1, race: -1, curl: 1, balloon: 1, draw: 1, kart1: -1, kart2: -1, kart3: -1, kart4: -1, kart5: -1, kart6: -1, kart7: -1, kart8: -1, kart9: -1, kart10: -1, oneblock: 1, timestop: -1 };
// 상점 물건 값 (화면의 값과 같아야 해요)
const ITEMS = { basic: 0, tteok: 300, cotton: 500, thunder: 800, crystal: 1200, gold: 2000, chick: 200, cat: 400, penguin: 600, dragon: 1000, fairy: 1500,
  sk_strawberry: 300, sk_pineapple: 400, sk_tangerine: 250, sk_grape: 350, sk_watermelon: 450, sk_peach: 300, sk_blueberry: 350, sk_melon: 500, sk_choco: 600, sk_sakura: 800, sk_king: 1e12 };
const KART_IDS = ['basic', 'tteok', 'cotton', 'thunder', 'crystal', 'gold'];
const EARN_GAMES = ['castle', 'tag', 'jump', 'rhythm', 'curl', 'balloon', 'draw', 'kart', 'timestop'];
function reward(g, place, n, v) {
  if (g === 'castle') return Math.min(60, Math.max(0, (v | 0) * 3));
  if (g === 'rhythm') return v ? 30 : 20;
  place = place | 0; n = n | 0;
  if (n <= 1) return 20;
  if (place === 1) return 50;
  if (place === n) return 10;
  if (place === 2) return 30;
  if (place === 3) return 20;
  return 10;
}
const wallet = u => ({ coins: u.coins || 0, own: u.own || ['basic'], eq: Object.assign({ k: 'basic', p: '', s: '' }, u.eq || {}), lucky: u.lucky || 0 });
const LUCKY_PRICE = 20;
function setRec(id, g, v, x) {
  const dir = GAMES[g]; v = Math.round(+v * 100) / 100;
  if (!dir || !isFinite(v) || v < 0 || v > 1e7) return false;
  const R = DB.rec[g] || (DB.rec[g] = {}), old = R[id];
  if (old && (dir > 0 ? v <= old.v : v >= old.v)) return false;
  R[id] = { v, x: cleanStr(x, 30), t: Date.now() }; markDirty(); return true;
}
function top(g, n) {
  const dir = GAMES[g], R = DB.rec[g] || {};
  return Object.entries(R).filter(([id]) => DB.users[id]).map(([id, r]) => ({ nick: DB.users[id].nick, v: r.v, x: r.x, t: r.t }))
    .sort((a, b) => dir > 0 ? b.v - a.v || a.t - b.t : a.v - b.v || a.t - b.t).slice(0, n);
}
// 로그인 실패가 너무 많으면 잠깐 막기
const fails = new Map();
const tooMany = ip => { const f = fails.get(ip); return f && f.n >= 15 && Date.now() - f.t < 600000; };
const addFail = ip => { const f = fails.get(ip); if (!f || Date.now() - f.t > 600000) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; };

// ---- GitHub 보관 (선택) ----
const GH = { token: process.env.GH_TOKEN || '', repo: process.env.GH_REPO || 'taehui04255750-cloud/mochi', branch: process.env.GH_BRANCH || 'data', sha: null, ready: false };
const ghKey = crypto.createHash('sha256').update('mochi-data:' + (process.env.DATA_KEY || GH.token)).digest();
function ghEnc(obj) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ghKey, iv); const b = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]).toString('base64'); }
function ghDec(s) { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', ghKey, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')); }
async function gh(method, url, body) {
  const r = await fetch('https://api.github.com/repos/' + GH.repo + url, { method, headers: { Authorization: 'Bearer ' + GH.token, Accept: 'application/vnd.github+json', 'User-Agent': 'mochi-server', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let d = null; try { d = await r.json(); } catch (e) {} return { ok: r.ok, status: r.status, d };
}
async function ghLoad() {
  if (!GH.token) return;
  try {
    let r = await gh('GET', '/contents/data.enc?ref=' + GH.branch);
    if (r.status === 404) { // 브랜치나 파일이 없으면 만들어요
      const b = await gh('GET', '/git/ref/heads/' + GH.branch);
      if (!b.ok) { const repo = await gh('GET', ''); const main = await gh('GET', '/git/ref/heads/' + ((repo.d && repo.d.default_branch) || 'main')); if (main.ok) await gh('POST', '/git/refs', { ref: 'refs/heads/' + GH.branch, sha: main.d.object.sha }); }
      GH.ready = true; ghDirty = true; console.log('GitHub 보관: 새로 시작'); return;
    }
    if (!r.ok) { console.log('GitHub 보관 읽기 실패', r.status); setTimeout(ghLoad, 60000); return; }
    GH.sha = r.d.sha;
    const d = ghDec(Buffer.from(r.d.content, 'base64').toString('utf8'));
    for (const [id, u] of Object.entries(d.users || {})) if (!DB.users[id]) DB.users[id] = u;
    for (const [g, R] of Object.entries(d.rec || {})) for (const [id, x] of Object.entries(R)) { const cur = (DB.rec[g] || {})[id]; if (!cur) { (DB.rec[g] || (DB.rec[g] = {}))[id] = x; } else setRec(id, g, x.v, x.x); }
    for (const [c, w] of Object.entries(d.worlds || {})) if (!DB.worlds[c]) DB.worlds[c] = w;
    for (const u of Object.values(DB.users)) gifts(u);
    GH.ready = true; dbDirty = true; console.log('GitHub 보관: 계정 ' + Object.keys(DB.users).length + '개 불러옴');
  } catch (e) { console.log('GitHub 보관 오류', e.message); setTimeout(ghLoad, 60000); }
}
async function ghSave() {
  if (!GH.token || !GH.ready || !ghDirty) return; ghDirty = false;
  try {
    const r = await gh('PUT', '/contents/data.enc', { message: 'mochi data', branch: GH.branch, content: Buffer.from(ghEnc(DB)).toString('base64'), sha: GH.sha || undefined });
    if (r.ok) GH.sha = r.d.content.sha;
    else { ghDirty = true; if (r.status === 409 || r.status === 422) { const g = await gh('GET', '/contents/data.enc?ref=' + GH.branch); if (g.ok) GH.sha = g.d.sha; } }
  } catch (e) { ghDirty = true; }
}
ghLoad(); setInterval(ghSave, 20000);
process.on('SIGTERM', async () => { try { await ghSave(); } catch (e) {} fs.writeFileSync(DATA_FILE, JSON.stringify(DB)); process.exit(0); });

function readBody(req, res, cb, max) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > (max || 4000)) req.destroy(); });
  req.on('end', () => { let d; try { d = JSON.parse(body || '{}'); } catch (e) { json(res, 400, { error: 'json' }); return; } if (!d || typeof d !== 'object') d = {}; cb(d); });
}
// 한 번만 주는 선물 (계정에 표시를 남겨서 두 번 주지 않아요)
const ALL_SKINS = ['sk_strawberry', 'sk_pineapple', 'sk_tangerine', 'sk_grape', 'sk_watermelon', 'sk_peach', 'sk_blueberry', 'sk_melon', 'sk_choco', 'sk_sakura', 'sk_king'];
const GIFTS = [{ nick: '이태희', coins: 10000, flag: 'g10000' }, { nick: '이태희(관리자)', coins: 10000, flag: 'g10000' },
  { nick: '이태희', items: ALL_SKINS, equip: 'sk_king', flag: 'gking' }, { nick: '이태희(관리자)', items: ALL_SKINS, equip: 'sk_king', flag: 'gking' }];
function gifts(u) { for (const g of GIFTS) if (u && u.nick === g.nick && !u[g.flag]) {
  if (g.coins) u.coins = Math.min(1e7, (u.coins || 0) + g.coins);
  if (g.items) { u.own = u.own || ['basic']; for (const it of g.items) if (!u.own.includes(it)) u.own.push(it); }
  if (g.equip) u.eq = Object.assign({ k: 'basic', p: '', s: '' }, u.eq || {}, { s: g.equip });
  u[g.flag] = 1; markDirty(); console.log('선물 지급', g.nick, g.flag); } }
function auth(d) { const id = normId(d.id), u = DB.users[id]; if (u && eqHex(String(d.key || ''), u.hash)) { gifts(u); return [id, u]; } return null; }
function api(req, res, p, u) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (req.method === 'GET') {
    if (p === '/api/rank') {
      const g = u.searchParams.get('g');
      if (g && GAMES[g]) { json(res, 200, top(g, 10)); return; }
      const all = {}; for (const k in GAMES) all[k] = top(k, 10); json(res, 200, all); return;
    }
    if (p === '/api/world/load') {
      const [wc, w] = findWorld(u.searchParams.get('code'));
      if (!w) { json(res, 404, { error: 'none' }); return; }
      json(res, 200, { code: wc, s: shortCode(wc), name: w.name, data: w.data, o: w.o, on: (DB.users[w.o] || {}).nick || '모찌', t: w.t }); return;
    }
    if (p === '/api/users') {
      const list = Object.values(DB.users).map(x => ({ nick: x.nick, lastSeen: x.lastSeen || 0 })).sort((a, b) => b.lastSeen - a.lastSeen);
      json(res, 200, list.slice(0, Math.min(50, +u.searchParams.get('limit') || 30))); return;
    }
    json(res, 404, { error: 'no' }); return;
  }
  if (req.method !== 'POST') { json(res, 405, { error: 'method' }); return; }
  readBody(req, res, d => {
    if (p.startsWith('/api/world/')) { worldApi(p, d, res); return; }
    if (p === '/api/signup') {
      const id = normId(d.id), pw = String(d.pw || ''), nick = cleanStr(d.nick, 10).trim();
      if (!okId(id)) { json(res, 400, { error: 'id' }); return; }
      if (pw.length < 4 || pw.length > 40) { json(res, 400, { error: 'pw' }); return; }
      if (!okNick(nick)) { json(res, 400, { error: 'nick' }); return; }
      if (DB.users[id]) { json(res, 409, { error: 'idtaken' }); return; }
      if (nickTaken(nick, id)) { json(res, 409, { error: 'nicktaken' }); return; }
      if (Object.keys(DB.users).length > 20000) { json(res, 503, { error: 'full' }); return; }
      const salt = crypto.randomBytes(16).toString('hex');
      DB.users[id] = { nick, salt, hash: hashPw(pw, salt), created: Date.now(), lastSeen: Date.now() }; markDirty();
      json(res, 200, pub(id, DB.users[id])); return;
    }
    if (p === '/api/login') {
      if (tooMany(ip)) { json(res, 429, { error: 'wait' }); return; }
      const id = normId(d.id), x = DB.users[id];
      if (!x) { addFail(ip); json(res, 401, { error: 'noid' }); return; }
      if (!eqHex(hashPw(d.pw, x.salt), x.hash)) { addFail(ip); json(res, 401, { error: 'badpw' }); return; }
      x.lastSeen = Date.now(); gifts(x); markDirty(); json(res, 200, pub(id, x)); return;
    }
    if (p === '/api/restore') { // 이 기기에 저장된 계정으로 다시 확인 (서버가 지워졌으면 되살려요)
      const id = normId(d.id), x = DB.users[id];
      if (x) { if (!eqHex(String(d.hash || ''), x.hash)) { json(res, 401, { error: 'bad' }); return; } x.lastSeen = Date.now(); markDirty(); json(res, 200, pub(id, x)); return; }
      const nick = cleanStr(d.nick, 10).trim();
      if (!okId(id) || !okSalt(d.salt) || !okHash(d.hash) || !okNick(nick)) { json(res, 400, { error: 'bad' }); return; }
      DB.users[id] = { nick: nickTaken(nick, id) ? nick.slice(0, 8) + Math.floor(10 + Math.random() * 90) : nick, salt: d.salt, hash: d.hash, created: +d.created || Date.now(), lastSeen: Date.now() }; markDirty();
      if (d.rec && typeof d.rec === 'object') for (const g in GAMES) { const r = d.rec[g]; if (r && typeof r === 'object') setRec(id, g, r.v, r.x); }
      if (d.wallet && typeof d.wallet === 'object') { const w = d.wallet, u2 = DB.users[id]; u2.coins = Math.max(0, Math.min(100000, +w.coins | 0)); u2.own = Array.isArray(w.own) ? w.own.filter(x => x in ITEMS && x !== 'sk_king').slice(0, 40) : ['basic']; if (!u2.own.includes('basic')) u2.own.unshift('basic'); const eq = w.eq || {}; u2.eq = { k: u2.own.includes(eq.k) ? eq.k : 'basic', p: u2.own.includes(eq.p) ? eq.p : '', s: u2.own.includes(eq.s) && /^sk_/.test(eq.s) ? eq.s : '' }; u2.lucky = Math.max(0, Math.min(999, +w.lucky | 0)); }
      json(res, 200, pub(id, DB.users[id])); return;
    }
    const a = auth(d);
    if (!a) { json(res, 401, { error: 'auth' }); return; }
    const [id, x] = a;
    if (p === '/api/nick') {
      const nick = cleanStr(d.nick, 10).trim();
      if (!okNick(nick)) { json(res, 400, { error: 'nick' }); return; }
      if (nickTaken(nick, id)) { json(res, 409, { error: 'nicktaken' }); return; }
      x.nick = nick; markDirty(); json(res, 200, { nick }); return;
    }
    if (p === '/api/rec') { const ok = setRec(id, String(d.g), d.v, d.x); x.lastSeen = Date.now(); json(res, 200, { ok, mine: (DB.rec[d.g] || {})[id] || null }); return; }
    if (p === '/api/wallet') { json(res, 200, wallet(x)); return; }
    if (p === '/api/earn') {
      const g = String(d.g); if (!EARN_GAMES.includes(g)) { json(res, 400, { error: 'game' }); return; }
      const now = Date.now(); if (now - (x.earnT || 0) < 20000) { json(res, 429, { error: 'wait', wallet: wallet(x) }); return; }
      const add = reward(g, d.place, d.n, d.v); x.earnT = now; x.coins = Math.min(1e7, (x.coins || 0) + add); markDirty();
      json(res, 200, { add, wallet: wallet(x) }); return;
    }
    if (p === '/api/buy' && d.item === 'lucky') {
      const n = Math.max(1, Math.min(10, d.n | 0 || 1)), cost = LUCKY_PRICE * n;
      if ((x.coins || 0) < cost) { json(res, 400, { error: 'coins', wallet: wallet(x) }); return; }
      x.coins -= cost; x.lucky = (x.lucky || 0) + n; markDirty(); json(res, 200, { wallet: wallet(x) }); return;
    }
    if (p === '/api/uselucky') { if ((x.lucky || 0) <= 0) { json(res, 400, { error: 'none', wallet: wallet(x) }); return; } x.lucky--; markDirty(); json(res, 200, { wallet: wallet(x) }); return; }
    if (p === '/api/buy') {
      const it = String(d.item); if (!(it in ITEMS)) { json(res, 400, { error: 'item' }); return; }
      x.own = x.own || ['basic']; if (x.own.includes(it)) { json(res, 200, { wallet: wallet(x) }); return; }
      if ((x.coins || 0) < ITEMS[it]) { json(res, 400, { error: 'coins', wallet: wallet(x) }); return; }
      x.coins -= ITEMS[it]; x.own.push(it); markDirty(); json(res, 200, { wallet: wallet(x) }); return;
    }
    if (p === '/api/equip') {
      x.own = x.own || ['basic']; const eq = x.eq || { k: 'basic', p: '' };
      if (d.k != null) { if (!KART_IDS.includes(d.k) || !(x.own.includes(d.k) || d.k === 'basic')) { json(res, 400, { error: 'own' }); return; } eq.k = d.k; }
      if (d.p != null) { if (d.p !== '' && (KART_IDS.includes(d.p) || /^sk_/.test(d.p) || !x.own.includes(d.p))) { json(res, 400, { error: 'own' }); return; } eq.p = d.p; }
      if (d.s != null) { if (d.s !== '' && (!/^sk_/.test(String(d.s)) || !x.own.includes(d.s))) { json(res, 400, { error: 'own' }); return; } eq.s = d.s; }
      x.eq = eq; markDirty(); json(res, 200, { wallet: wallet(x) }); return;
    }
    if (p === '/api/my') { const out = {}; for (const g in GAMES) if ((DB.rec[g] || {})[id]) out[g] = DB.rec[g][id]; json(res, 200, out); return; }
    json(res, 404, { error: 'no' });
  }, p === '/api/world/save' ? 600000 : 4000);
}
// 친구에게 알려 주기 쉬운 숫자 4자리 서버 코드
function shortCode(code) { const w = DB.worlds[code]; if (!w) return ''; if (w.s) return w.s;
  const used = new Set(Object.values(DB.worlds).map(x => x.s).filter(Boolean));
  for (let i = 0; i < 200; i++) { const n = String(1000 + Math.floor(Math.random() * (i < 150 ? 9000 : 90000))); if (!used.has(n)) { w.s = n; markDirty(); return n; } }
  return code; }
const findWorld = c => { c = String(c || '').trim(); if (DB.worlds[c]) return [c, DB.worlds[c]]; if (/^\d{4,6}$/.test(c)) for (const [k, w] of Object.entries(DB.worlds)) if (w.s === c) return [k, w]; return [null, null]; };
function worldApi(p, d, res) {
  const a = auth(d); if (!a) { json(res, 401, { error: 'auth' }); return; }
  const [id, x] = a; x.worlds = (x.worlds || []).filter(c => DB.worlds[c]);
  if (p === '/api/world/list') { json(res, 200, x.worlds.map(c => { const w = DB.worlds[c]; return { code: c, s: shortCode(c), name: w.name, t: w.t, day: w.day || 1 }; })); return; }
  if (p === '/api/world/save') {
    const data = String(d.data || ''); if (data.length > 550000) { json(res, 413, { error: 'big' }); return; }
    let code = String(d.code || '');
    if (!code) { if (x.worlds.length >= 3) { json(res, 400, { error: 'max' }); return; } do { code = crypto.randomBytes(4).toString('hex'); } while (DB.worlds[code]); x.worlds.push(code); }
    const w = DB.worlds[code]; if (w && w.o !== id) { json(res, 403, { error: 'owner' }); return; } if (!w && !x.worlds.includes(code)) { json(res, 403, { error: 'owner' }); return; }
    DB.worlds[code] = { o: id, name: cleanStr(d.name, 12) || '모찌의 섬', data, day: Math.max(1, +d.day | 0), t: Date.now(), s: w && w.s }; markDirty(); json(res, 200, { code, s: shortCode(code) }); return;
  }
  if (p === '/api/world/delete') { const c = String(d.code || ''); const w = DB.worlds[c]; if (!w || w.o !== id) { json(res, 403, { error: 'owner' }); return; } delete DB.worlds[c]; x.worlds = x.worlds.filter(k => k !== c); markDirty(); json(res, 200, { ok: true }); return; }
  json(res, 404, { error: 'no' });
}

// ---------------- 파일 보내기 ----------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.js': 'text/javascript' };
const FILES = new Set(['index.html', 'plaza.webp', 'race.webp', 'cave.webp']);
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function json(res, code, obj) { cors(res); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }
  if (p === '/health') { json(res, 200, { ok: true, rooms: rooms.size, conns: conns.size }); return; }
  if (p.startsWith('/api/')) { api(req, res, p, u); return; }
  // 게임 파일
  let f = p === '/' ? 'index.html' : p.slice(1);
  if (!f.includes('.') && /^[\w/-]{1,40}$/.test(f)) f = 'index.html'; // /1 같은 주소도 게임으로 열기
  if (!FILES.has(f)) { res.writeHead(404); res.end('not found'); return; }
  fs.readFile(path.join(ROOT, f), (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    cors(res);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': f.endsWith('.html') ? 'no-cache' : 'max-age=3600' });
    res.end(data);
  });
});

// ---------------- 웹소켓 (직접 구현) ----------------
const conns = new Set();
const rooms = new Map(); // 방 이름 -> Map(peer -> {c, rid, by, pres})

function frame(str) {
  const data = Buffer.from(str);
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x81, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
}
function send(c, obj) { if (c.alive && !c.sock.destroyed) { try { c.sock.write(frame(JSON.stringify(obj))); } catch (e) {} } }

function leaveRoom(c, rid) {
  const name = c.rooms.get(rid);
  if (name == null) return;
  c.rooms.delete(rid);
  const r = rooms.get(name);
  if (!r) return;
  for (const [peer, m] of r) {
    if (m.c === c && m.rid === rid) {
      r.delete(peer);
      for (const o of r.values()) send(o.c, { t: 'x', r: o.rid, peer });
    }
  }
  if (!r.size) rooms.delete(name);
}

function onMsg(c, txt) {
  if (txt.length > MAX_MSG) return;
  let m; try { m = JSON.parse(txt); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  const rid = m.r | 0;
  if (m.t === 'j') { // 방 들어가기
    const name = cleanStr(m.n, 60);
    const peer = cleanStr(m.peer, 40), by = cleanStr(m.by, 40);
    if (!name || !peer || c.rooms.size > 8) return;
    if (c.rooms.has(rid)) leaveRoom(c, rid);
    let r = rooms.get(name);
    if (!r) { r = new Map(); rooms.set(name, r); }
    if (r.size >= MAX_ROOM && !r.has(peer)) { send(c, { t: 'full', r: rid }); return; }
    const old = r.get(peer); // 같은 사람이 다시 연결한 경우
    if (old && old.c !== c) { old.c.rooms.delete(old.rid); }
    const pres = (m.pres && typeof m.pres === 'object' && JSON.stringify(m.pres).length <= MAX_PRES) ? m.pres : {};
    r.set(peer, { c, rid, by, pres });
    c.rooms.set(rid, name);
    send(c, { t: 's', r: rid, peers: [...r].filter(([k]) => k !== peer).map(([k, o]) => ({ peer: k, by: o.by, pres: o.pres })) });
    for (const [k, o] of r) if (k !== peer) send(o.c, { t: 'p', r: o.rid, peer, by, pres });
    return;
  }
  const name = c.rooms.get(rid);
  if (name == null) return;
  const r = rooms.get(name);
  if (!r) return;
  if (m.t === 'p') { // 상태 바꾸기
    if (!m.pres || typeof m.pres !== 'object' || JSON.stringify(m.pres).length > MAX_PRES) return;
    for (const [peer, me] of r) {
      if (me.c !== c || me.rid !== rid) continue;
      me.pres = m.pres;
      for (const [k, o] of r) if (k !== peer) send(o.c, { t: 'p', r: o.rid, peer, by: me.by, pres: me.pres });
    }
  } else if (m.t === 'l') leaveRoom(c, rid);
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { sock, alive: true, rooms: new Map(), buf: Buffer.alloc(0), frag: [], pong: Date.now() };
  conns.add(c);
  const close = () => {
    if (!c.alive) return; c.alive = false; conns.delete(c);
    for (const rid of [...c.rooms.keys()]) leaveRoom(c, rid);
    try { sock.destroy(); } catch (e) {}
  };
  sock.on('data', chunk => {
    c.buf = Buffer.concat([c.buf, chunk]);
    if (c.buf.length > MAX_MSG * 4) { close(); return; }
    while (c.buf.length >= 2) {
      const b0 = c.buf[0], b1 = c.buf[1];
      const fin = b0 & 0x80, op = b0 & 0x0f, masked = b1 & 0x80;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (c.buf.length < 10) return; len = Number(c.buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_MSG) { close(); return; }
      const need = off + (masked ? 4 : 0) + len;
      if (c.buf.length < need) return;
      let data = c.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) { const mk = c.buf.subarray(off, off + 4); data = Buffer.from(data); for (let i = 0; i < data.length; i++) data[i] ^= mk[i & 3]; }
      c.buf = c.buf.subarray(need);
      c.pong = Date.now();
      if (op === 0x8) { close(); return; }
      if (op === 0x9) { try { sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); } catch (e) {} continue; }
      if (op === 0xa) continue;
      if (op === 0x1 || op === 0x0) {
        c.frag.push(data);
        if (fin) { const txt = Buffer.concat(c.frag).toString('utf8'); c.frag = []; onMsg(c, txt); }
      }
    }
  });
  sock.on('close', close);
  sock.on('error', close);
});

// 연결 확인 (끊긴 사람 정리)
setInterval(() => {
  const now = Date.now();
  for (const c of conns) {
    if (now - c.pong > 70000) { c.alive && c.sock.destroy(); continue; }
    try { c.sock.write(Buffer.from([0x89, 0])); } catch (e) {}
  }
}, 25000);

server.listen(PORT, () => console.log('모찌 서버 시작: ' + PORT));
