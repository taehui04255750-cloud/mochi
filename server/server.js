// 모찌 미니게임 서버 (Render용) — 외부 패키지 없이 Node만으로 돌아가요.
// 하는 일: 게임 파일 보내기 + 웹소켓으로 방/위치 공유 + 아이디·비밀번호 계정 + 게임 기록 순위
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const WELCOME_COINS = 300;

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
try { const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (d && d.users) DB = { users: d.users, rec: d.rec || {}, worlds: d.worlds || {}, stats: d.stats || {}, sys: d.sys || {} }; } catch (e) {}
DB.stats = DB.stats || {};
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
const GAMES = { bg: 1, castle: 1, tag: -1, jump: -1, rhythm: 1, race: -1, curl: 1, balloon: 1, push: 1, mugung: 1, wall: 1, draw: 1, tetris: 1, kart1: -1, kart2: -1, kart3: -1, kart4: -1, kart5: -1, kart6: -1, kart7: -1, kart8: -1, kart9: -1, kart10: -1, oneblock: 1, timestop: -1, duel: 1, hide: 1 };
// 상점 물건 값 (화면의 값과 같아야 해요)
const ITEMS = { basic: 0, tteok: 300, cotton: 500, thunder: 800, crystal: 1200, gold: 2000, chick: 200, cat: 400, penguin: 600, dragon: 1000, fairy: 1500,
  sk_strawberry: 300, sk_pineapple: 400, sk_tangerine: 250, sk_grape: 350, sk_watermelon: 450, sk_peach: 300, sk_blueberry: 350, sk_melon: 500, sk_choco: 600, sk_sakura: 800, sk_king: 1e12, sk_lemon: 300, sk_mint: 550, sk_cloud: 450, sk_panda: 700, sk_galaxy: 900, sk_fire: 1000, sk_rainbow: 1200, sk_photo: 1e12, sk_snow: 1e12, sk_aurora: 1e12, tr_snow: 1e12, tr_heart: 1e12, tr_star: 1e12, tr_rainbow: 1e12,
  // 액세서리 (스킨과 같이 쓸 수 있어요)
  ac_ribbon: 200, ac_glasses: 250, ac_flower: 200, ac_headset: 350, ac_wizard: 500, ac_cat: 400, ac_star: 300, ac_bowtie: 250, ac_halo: 600, ac_horn: 450,
  // 이모티콘 · 춤
  em_love: 100, em_cool: 120, em_cry: 100, em_party: 150, dn_wave: 200, dn_spin: 300, dn_jump: 250,
  // 카트 꾸미기
  kc_red: 150, kc_blue: 150, kc_green: 150, kc_pink: 200, kc_black: 250, kc_rainbow: 600, kw_gold: 300, kw_star: 350, kw_flame: 400, kf_heart: 150, kf_star: 150, kf_mochi: 200, kf_pirate: 250 };
// 내 집 꾸미기는 없어졌어요. 예전에 산 가구는 이 값으로 코인을 돌려줘요
const FURN_REFUND = { fu_bed: 200, fu_table: 120, fu_chair: 60, fu_sofa: 250, fu_lamp: 80, fu_plant: 50, fu_rug: 100, fu_shelf: 150, fu_tv: 300, fu_clock: 90, fu_piano: 500, fu_aquarium: 400, fu_window: 70, fu_bear: 120, fu_cake: 80, fu_tree: 350 };
const KART_IDS = ['basic', 'tteok', 'cotton', 'thunder', 'crystal', 'gold'];
// 없앤 게임 (컬링·타임 스톱·성벽 방어): 기록은 남겨두고, 새 보상·퀘스트·통계에서는 빼요
const GONE_GAMES = new Set(['curl', 'timestop', 'castle', 'draw', 'mugung', 'push', 'liar']);
const EARN_GAMES = ['bg', 'tag', 'jump', 'rhythm', 'balloon', 'wall', 'tetris', 'kart', 'duel', 'hide', 'word'];
function reward(g, place, n, v) {
  if (g === 'castle') return Math.min(60, Math.max(0, (v | 0) * 3));
  if (g === 'rhythm') return v ? 30 : 20;
  if (g === 'wall' && (n | 0) <= 1) return Math.min(50, 10 + (v | 0));
  if (g === 'tetris') return Math.min(40, 10 + (v | 0));
  place = place | 0; n = n | 0;
  if (n <= 1) return 20;
  if (place === 1) return 50;
  if (place === n) return 10;
  if (place === 2) return 30;
  if (place === 3) return 20;
  return 10;
}
const wallet = u => ({ coins: u.coins || 0, own: u.own || ['basic'], eq: Object.assign({ k: 'basic', p: '', s: '', a: '', kc: '', kw: '', kf: '', t: '' }, u.eq || {}), lucky: u.lucky || 0, ph: u.photo ? u.photo.k : '', sd: u.sd || 0, skx: u.skx || {}, skr: u.skRef ? 1 : 0, cs: (u.cs && u.cs.d === kstDay()) ? u.cs : { sd: 0, evo: 0, pxp: 0 }, ptt: u.ptt || [] });
const LUCKY_PRICE = 20;
function setRec(id, g, v, x) {
  const dir = GAMES[g]; v = Math.round(+v * 100) / 100;
  if (!dir || !isFinite(v) || v < 0 || v > 1e7) return false;
  const R = DB.rec[g] || (DB.rec[g] = {}), old = R[id];
  { const dl = DB.users[id] && DB.users[id].recDel && DB.users[id].recDel[g]; if (dl && Math.abs(dl.v - v) < .005) return false; }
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
// 원블록 월드가 커져서 압축해서 보관해요 (Z1: 압축 · 예전 것도 읽어요)
function ghEnc(obj) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ghKey, iv); const b = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 6 })), c.final()]); return 'Z1:' + Buffer.concat([iv, c.getAuthTag(), b]).toString('base64'); }
function ghDec(s) { s = String(s).trim(); if (s.startsWith('Z1:')) { const b = Buffer.from(s.slice(3), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', ghKey, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(b.subarray(28)), d.final()])).toString('utf8')); }
 const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', ghKey, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')); }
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
    // 1MB가 넘는 파일은 contents API가 내용을 안 줘요 → blob API로 받아요 (100MB까지)
    let content = r.d.content;
    if (!content || r.d.encoding !== 'base64') { const bl = await gh('GET', '/git/blobs/' + r.d.sha); if (!bl.ok || !bl.d || !bl.d.content) { console.log('GitHub 보관 blob 읽기 실패', bl.status); setTimeout(ghLoad, 60000); return; } content = bl.d.content; }
    const d = ghDec(Buffer.from(content, 'base64').toString('utf8'));
    for (const [id, u] of Object.entries(d.users || {})) if (!DB.users[id]) DB.users[id] = u;
    for (const [g, R] of Object.entries(d.rec || {})) for (const [id, x] of Object.entries(R)) { const cur = (DB.rec[g] || {})[id]; if (!cur) { (DB.rec[g] || (DB.rec[g] = {}))[id] = x; } else setRec(id, g, x.v, x.x); }
    for (const [c, w] of Object.entries(d.worlds || {})) if (!DB.worlds[c]) DB.worlds[c] = w;
    for (const [day, G2] of Object.entries(d.stats || {})) { const cur = DB.stats[day] || (DB.stats[day] = {}); for (const [g, v] of Object.entries(G2 || {})) { const c = cur[g] || (cur[g] = { n: 0, u: [] }); c.n += v.n | 0; for (const k of v.u || []) if (!c.u.includes(k) && c.u.length < 2000) c.u.push(k); } }
    for (const u of Object.values(DB.users)) gifts(u); resetAll();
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
const ALL_SKINS = ['sk_strawberry', 'sk_pineapple', 'sk_tangerine', 'sk_grape', 'sk_watermelon', 'sk_peach', 'sk_blueberry', 'sk_melon', 'sk_choco', 'sk_sakura', 'sk_king', 'sk_lemon', 'sk_mint', 'sk_cloud', 'sk_panda', 'sk_galaxy', 'sk_fire', 'sk_rainbow'];
const GIFTS = [{ nick: '이태희', coins: 10000, flag: 'g10000' }, { nick: '이태희(관리자)', coins: 10000, flag: 'g10000' },
  { nick: '이태희', items: ALL_SKINS, equip: 'sk_king', flag: 'gking' }, { nick: '이태희(관리자)', items: ALL_SKINS, equip: 'sk_king', flag: 'gking' }];
// 계정 초기화 (한 번만): 아이디·닉네임·비밀번호만 남기고 코인·물건·레벨·기록을 모두 지워요
const RESETS = [{ id: '정성윤', flag: 'rs1' }];
function furnRefund(u) { if (!u || u.fuRef) return; let c = 0; for (const [k, n] of Object.entries(u.furn || {})) c += (FURN_REFUND[k] || 0) * Math.max(0, n | 0);
  delete u.furn; delete u.home; delete u.homeWall; delete u.homeFloor; u.fuRef = 1;
  if (c > 0) { u.coins = Math.min(1e7, (u.coins || 0) + c); inbox(u, { f: '모찌 광장', k: 'coins', v: c, m: '내 집 꾸미기가 없어져서 가구 값을 돌려드려요' }); } markDirty(); }
function resetAcc(id, u) { furnRefund(u); skinRefund(id, u); if (u && isAdmin(id) && u.sd !== 99999) { u.sd = 99999; markDirty(); } for (const r of RESETS) if (u && id === r.id && u.rst !== r.flag) {
  const keep = { nick: u.nick, salt: u.salt, hash: u.hash, created: u.created, lastSeen: u.lastSeen };
  for (const k of Object.keys(u)) delete u[k]; Object.assign(u, keep, { coins: 0, own: ['basic'], rst: r.flag, gw: 1, g10000: 1, gking: 1 });
  for (const g of Object.keys(DB.rec || {})) { const b = DB.rec[g]; if (b && typeof b === 'object') for (const k of Object.keys(b)) if (k === id || (b[k] && b[k].id === id)) delete b[k]; }
  markDirty(); console.log('계정 초기화:', id); } }
function resetAll() { for (const [id, u] of Object.entries(DB.users)) resetAcc(id, u); }
function gifts(u) { for (const g of GIFTS) if (u && u.nick === g.nick && !u[g.flag]) {
  if (g.coins) u.coins = Math.min(1e7, (u.coins || 0) + g.coins);
  if (g.items) { u.own = u.own || ['basic']; for (const it of g.items) if (!u.own.includes(it)) u.own.push(it); }
  if (g.equip) u.eq = Object.assign({ k: 'basic', p: '', s: '' }, u.eq || {}, { s: g.equip });
  u[g.flag] = 1; markDirty(); console.log('선물 지급', g.nick, g.flag); } }
// ---------------- 레벨 · 일일 퀘스트 · 업적 · 선물 · 관리자 ----------------
// 관리자 아이디 (로그인 아이디 기준 · 비밀번호는 계정에 저장된 것으로 확인해요)
const ADMIN_IDS = ['이태희'];
const isAdmin = id => ADMIN_IDS.includes(id);
// 관리자는 코인이 무한이에요: 요청할 때마다 가득 채워요
const INF_COINS = 9999999;
function admFill(id, u) { if (u && isAdmin(id) && (u.coins || 0) < INF_COINS) { u.coins = INF_COINS; markDirty(); } }
DB.sys = DB.sys || {};
const kstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
function lvOf(xp) { xp = Math.max(0, xp | 0); let L = 1, need = 100; while (xp >= need && L < 99) { xp -= need; L++; need = 100 + (L - 1) * 40; } return { lv: L, cur: xp, need }; }
const ST = u => (u.st = u.st || { play: 0, win: 0, top3: 0, earned: 0, gift: 0, quest: 0, g: {} });
function addXp(u, n, out) { const before = lvOf(u.xp || 0).lv; u.xp = (u.xp || 0) + n; passAdd(u, n); const after = lvOf(u.xp).lv;
  for (let L = before + 1; L <= after; L++) { const c = L * 20; u.coins = Math.min(1e7, (u.coins || 0) + c); if (out) out.push({ k: 'lv', lv: L, c }); } lvBonus(u, out); }
// 5레벨마다 보너스 코인: Lv5 300 · Lv10 400 · Lv15 500 … (5레벨마다 100씩 늘어나요). 받은 단계는 u.lvR에 적어 둬서 두 번 받지 않아요
const lvBonusOf = L => 200 + (L / 5) * 100;
function lvBonus(u, out) { const L = lvOf(u.xp || 0).lv; let r = u.lvR | 0, got = 0;
  for (let m = r + 5 - (r % 5); m <= L; m += 5) { const c = lvBonusOf(m); u.coins = Math.min(1e7, (u.coins || 0) + c); r = m; got++; inbox(u, { f: '모찌 광장', k: 'coins', v: c, m: `레벨 ${m} 달성 보상` }); if (out) out.push({ k: 'lvb', lv: m, c }); }
  if (got) { u.lvR = r; markDirty(); } }
const PLAY_GAMES = ['comp', 'bg', 'race', 'tag', 'jump', 'balloon', 'wall', 'duel', 'hide', 'word', 'tetris', 'rhythm', 'oneblock'], PLAY_RL = new Map();
const PNAME = { comp: '경쟁전', bg: '모찌 서바이벌', race: '모찌 카트', tag: '술래잡기', jump: '점프 타워', curl: '모찌 컬링', balloon: '물풍선 전쟁', mugung: '무궁화 꽃이 피었습니다', wall: '모찌 벽 통과', timestop: '타임 스톱', duel: '모찌 결투', hide: '모찌 숨바꼭질', liar: '모찌 라이어', draw: '그림 맞히기', tetris: '모찌 테트리스', word: '모찌 단어 릴레이', rhythm: '리듬 게임', oneblock: '원블록', castle: '성벽 방어' };
const GNAME = { kart: '모찌 카트', jump: '점프 타워', timestop: '타임 스톱', balloon: '물풍선 전쟁', mugung: '무궁화 꽃이 피었습니다', wall: '모찌 벽 통과', curl: '모찌 컬링', rhythm: '리듬 게임', castle: '성벽 방어', tag: '술래잡기', draw: '그림 맞히기', duel: '모찌 결투', hide: '모찌 숨바꼭질', liar: '모찌 라이어' };
const QPOOL = [
  { k: 'play', n: 3, t: '아무 게임이나 3판 하기', c: 60 }, { k: 'play', n: 5, t: '아무 게임이나 5판 하기', c: 100 },
  ...Object.entries(GNAME).map(([g, nm]) => ({ k: 'g:' + g, n: 1, t: nm + ' 1판 하기', c: 60 })),
  { k: 'top3', n: 2, t: '여럿이 하는 게임에서 3등 안에 2번 들기', c: 90 }, { k: 'win', n: 1, t: '여럿이 하는 게임에서 1등 하기', c: 120 },
  { k: 'coin', n: 150, t: '게임으로 코인 150개 벌기', c: 80 }, { k: 'gift', n: 1, t: '친구에게 선물 1번 보내기', c: 70 }, { k: 'g:tetris', n: 1, t: '모찌 테트리스 1판 하기', c: 60 }, { k: 'g:word', n: 1, t: '모찌 단어 릴레이 1판 하기', c: 60 }];
function hashStr(s) { let h = 2166136261; for (const ch of s) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
const QV = 3; // 퀘스트 목록이 바뀌면 숫자를 올려서 오늘 퀘스트를 새로 뽑아요
const qGone = i => QPOOL[i] && QPOOL[i].k.startsWith('g:') && GONE_GAMES.has(QPOOL[i].k.slice(2));
function quests(id, u) { const d = kstDay(); if (!u.q || u.q.d !== d || u.q.v !== QV || u.q.i.some(i => !QPOOL[i]) || u.q.i.some((i, k) => qGone(i) && !u.q.c[k])) { let h = hashStr(id + d); const pick = [], used = new Set();
    while (pick.length < 3) { h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0; const i = h % QPOOL.length, q = QPOOL[i]; if (used.has(i) || qGone(i) || pick.some(j => QPOOL[j].k === q.k || (QPOOL[j].k.startsWith('g:') && q.k.startsWith('g:')))) continue; used.add(i); pick.push(i); }
    u.q = { d, v: QV, i: pick, p: [0, 0, 0], c: [0, 0, 0], all: 0 }; }
  return u.q; }
function qAdd(id, u, kind, n) { const q = quests(id, u); q.i.forEach((qi, k) => { if (QPOOL[qi].k === kind) q.p[k] = Math.min(QPOOL[qi].n, q.p[k] + n); }); }
const ACH = [
  { id: 'a_first', t: '새내기 모찌', d: '게임 1판 하기', c: 30, f: u => ST(u).play >= 1 },
  { id: 'a_play50', t: '부지런한 모찌', d: '게임 50판 하기', c: 300, f: u => ST(u).play >= 50 },
  { id: 'a_win1', t: '첫 우승', d: '여럿이 하는 게임에서 1등 1번', c: 100, f: u => ST(u).win >= 1 },
  { id: 'a_win20', t: '챔피언', d: '여럿이 하는 게임에서 1등 20번', c: 500, f: u => ST(u).win >= 20 },
  { id: 'a_kart', t: '카트 레이서', d: '모찌 카트 10판', c: 200, f: u => (ST(u).g.kart || 0) >= 10 },
  { id: 'a_jump', t: '점프 달인', d: '점프 타워 10판', c: 200, f: u => (ST(u).g.jump || 0) >= 10 },
  { id: 'a_time', gone: 1, t: '시간의 지배자', d: '타임 스톱 10판', c: 200, f: u => (ST(u).g.timestop || 0) >= 10 },
  { id: 'a_balloon', t: '물풍선 장인', d: '물풍선 전쟁 10판', c: 200, f: u => (ST(u).g.balloon || 0) >= 10 },
  { id: 'a_lv10', t: '모험가', d: '레벨 10 되기', c: 300, f: u => lvOf(u.xp).lv >= 10 },
  { id: 'a_lv30', t: '베테랑 모찌', d: '레벨 30 되기', c: 1000, f: u => lvOf(u.xp).lv >= 30 },
  { id: 'a_rich', t: '부자 모찌', d: '게임으로 코인 3000개 벌기', c: 300, f: u => ST(u).earned >= 3000 },
  { id: 'a_gift', t: '나눔 천사', d: '선물 5번 보내기', c: 200, f: u => ST(u).gift >= 5 },
  { id: 'a_quest', t: '퀘스트 마스터', d: '일일 퀘스트 20개 끝내기', c: 400, f: u => ST(u).quest >= 20 },
  { id: 'a_fashion', t: '패셔니스타', d: '스킨·액세서리 6개 모으기', c: 200, f: u => (u.own || []).filter(x => /^(sk|ac)_/.test(x)).length >= 6 },
  { id: 'a_dance', t: '댄스 스타', d: '춤 2개 모으기', c: 150, f: u => (u.own || []).filter(x => /^dn_/.test(x)).length >= 2 },
  { id: 'a_tag', t: '날쌘 도망자', d: '술래잡기 10판', c: 200, f: u => (ST(u).g.tag || 0) >= 10 },
  { id: 'a_rhythm', t: '리듬 천재', d: '리듬 모찌 10판', c: 200, f: u => (ST(u).g.rhythm || 0) >= 10 },
  { id: 'a_duel', t: '결투의 달인', d: '모찌 결투 10판', c: 200, f: u => (ST(u).g.duel || 0) >= 10 },
  { id: 'a_bg', t: '생존왕', d: '모찌 서바이벌 10판', c: 200, f: u => (ST(u).g.bg || 0) >= 10 },
  { id: 'a_photo', t: '나만의 모찌', d: '내 사진으로 스킨 만들기', c: 100, f: u => !!(u.photo && u.photo.k) },
  { id: 'a_comp1', t: '첫 승부', d: '경쟁전에서 1번 이기기', c: 100, f: u => (u.rank || {}).w >= 1 },
  { id: 'a_comp20', t: '승부사', d: '경쟁전에서 20번 이기기', c: 500, f: u => (u.rank || {}).w >= 20 },
  { id: 'a_silver', t: '실버 모찌', d: '경쟁전 실버 달성', c: 200, f: u => (u.rank || {}).best >= 1 },
  { id: 'a_gold', t: '골드 모찌', d: '경쟁전 골드 달성', c: 300, f: u => (u.rank || {}).best >= 2 },
  { id: 'a_dia', t: '다이아 모찌', d: '경쟁전 다이아몬드 달성', c: 500, f: u => (u.rank || {}).best >= 3 },
  { id: 'a_myth', t: '신화 속 모찌', d: '경쟁전 신화 달성', c: 800, f: u => (u.rank || {}).best >= 4 },
  { id: 'a_legend', t: '전설의 모찌', d: '경쟁전 전설 달성', c: 1200, f: u => (u.rank || {}).best >= 5 },
  { id: 'a_master', t: '마스터 모찌', d: '경쟁전 마스터 달성', c: 1600, f: u => (u.rank || {}).best >= 6 },
  { id: 'a_pro', t: '프로 모찌', d: '경쟁전 프로 달성', c: 2500, f: u => (u.rank || {}).best >= 7 }];
// ---------------- 경쟁전 · 랭크 ----------------
// need: 다음 랭크까지 포인트 · G: 한 게임을 잘 해냈을 때 기본 포인트 · L: 졌을 때 깎이는 비율
const TIERS = [{ n: '브론즈', need: 100, G: 17, L: .5 }, { n: '실버', need: 300, G: 30, L: .7 }, { n: '골드', need: 500, G: 36, L: 1 }, { n: '다이아몬드', need: 2000, G: 67, L: 1 },
  { n: '신화', need: 3000, G: 84, L: 1 }, { n: '전설', need: 4000, G: 80, L: 2.5 }, { n: '마스터', need: 5000, G: 84, L: 3 }, { n: '프로', need: 0, G: 90, L: 3.5 }]; // 전설부터 지면 많이 깎여요 (깎이는 게 받는 것보다 커요)
const COMP_GAMES = ['tag', 'jump', 'kart', 'balloon', 'wall', 'rhythm'], COMP_NAME = { tag: '술래잡기', jump: '점프 타워', kart: '모찌 카트', balloon: '물풍선 전쟁', mugung: '무궁화 꽃이 피었습니다', wall: '모찌 벽 통과', duel: '모찌 결투', rhythm: '리듬 모찌' };
const JUMP_LIM = [60, 50, 50, 40, 35, 30, 30, 30];
// 경쟁전 시즌 = 시즌 패스와 같아요. 시즌이 바뀌면 랭크가 처음(브론즈 0)부터 시작해요
const rankOf = u => { const s = seasonNo(); let r = u.rank || (u.rank = { t: 0, p: 0, w: 0, n: 0, best: 0, s });
  if (r.s == null) r.s = s; if (r.s !== s) { compSeasonTick(); r = u.rank = { t: 0, p: 0, w: 0, n: 0, best: r.best || 0, s, last: { s: r.s, t: r.t, p: r.p, pt7: r.pt7 || 0 } }; markDirty(); } return r; };
// ---- 히든 퀘스트: 왕좌를 지켜라 / 왕좌를 탈환해라 (프로에서 포인트가 제일 높은 사람이 왕좌) ----
function throneOf(id, u) { const r = rankOf(u); if (r.t !== 7) return null; const top = seasonTop(r.s), tu = top && DB.users[top]; return { role: top === id ? 'keep' : 'take', top: tu ? tu.nick : '', topP: tu ? tu.rank.p : 0, my: r.p, end: SEASON_E + r.s * SEASON_LEN, s: r.s }; }
// 시즌이 끝나면: 그 시즌 왕좌의 주인에게 「N번째 정점에 선 자」 칭호 (서버가 다시 켜져도 계정 기록으로 다시 계산해요)
function seasonTop(s) { let best = null, bp = -1, bt = Infinity; for (const [id, u] of Object.entries(DB.users)) { const r = u.rank; if (!r) continue; const x = r.s === s ? r : r.last && r.last.s === s ? r.last : null; if (!x || x.t !== 7) continue; const at = x.pt7 || 0; if (x.p > bp || (x.p === bp && at < bt)) { best = id; bp = x.p; bt = at; } } return best; }
function compSeasonTick() { if (GH.token && !GH.ready) return; const s = seasonNo(); DB.sys = DB.sys || {}; DB.sys.apexDone = DB.sys.apexDone || {};
  for (let prev = Math.max(1, s - 2); prev < s; prev++) { if (DB.sys.apexDone[prev]) continue; const k = 'apex' + prev;
    if (Object.values(DB.users).some(u => (u.ptt || []).includes(k))) { DB.sys.apexDone[prev] = 1; continue; }
    const top = seasonTop(prev); DB.sys.apexDone[prev] = 1;
    if (top) { const u = DB.users[top]; u.ptt = u.ptt || []; u.ptt.push(k); inbox(u, { f: '모찌 광장', k: 'msg', m: `왕좌를 끝까지 지켰어요! 칭호 「${ptName(k)}」을(를) 받았어요` }); }
    markDirty(); } }
// 한 게임 결과 → 포인트 ([포인트, 설명])
function compScore(T, g, r) {
  const { G, L } = TIERS[T], hi = T >= 3, pl = r.place | 0, R = Math.round, lose = f => -R(G * f * L);
  if (r.quit) return [lose(.6), '중간에 나감'];
  if (g === 'tag') return pl === 1 ? [G, '1등'] : pl === 2 ? [R(G * .6), '2등'] : [lose(pl === 3 ? .3 : .5), pl + '등'];
  if (g === 'mugung') { // 1~3등 +, 4등부터 − · 안 들키기 · 빠른 터치 가산점
    const n = Math.max(2, Math.min(6, r.n | 0 || 6)), c = Math.max(0, r.c | 0), ft = +r.ft || 0;
    if (pl === 1) { let p = G, why = '1등 · 술래 터치'; if (!c) { p += R(G * (hi ? .3 : .15)); why += ' · 한 번도 안 들킴'; } if (ft > 0 && ft < 25) { p += R(G * (hi ? .25 : .1)); why += ' · 25초 안에 터치'; } return [p, why]; }
    if (pl === 2) { let p = R(G * .5), why = '2등'; if (!c && ft > 0) { p += R(G * (hi ? .15 : .07)); why += ' · 한 번도 안 들킴'; } return [p, why]; }
    if (pl === 3 && n >= 4) return [R(G * .2), '3등'];
    return [lose(pl >= n ? .6 : pl === 5 ? .4 : .25), pl + '등']; }
  if (g === 'wall') { // 1분 버티기 · 남은 하트 · 무사 통과 · 아슬아슬
    const hp = Math.max(0, Math.min(3, r.hp | 0)), sc = Math.max(0, r.sc | 0), hits = Math.max(0, r.hits | 0), cl = Math.max(0, r.cl | 0);
    if (!r.ok || !hp) return [lose(sc >= 20 ? .3 : .6), `${sc}개 통과하고 납작`];
    let p = R(G * (.7 + .15 * hp)), why = `1분 버팀 · 하트 ${hp}개 남음`;
    if (!hits) { p += R(G * (hi ? .35 : .15)); why += ' · 한 번도 안 부딪침'; }
    if (cl >= 5) { p += R(G * (hi ? .15 : .05)); why += ` · 아슬아슬 ${cl}번`; }
    return [p, why]; }
  if (g === 'duel') return pl === 1 ? [G, '1등'] : pl === 2 ? [R(G * .4), '2등'] : [lose(pl === 3 ? .3 : .5), pl + '등'];
  if (g === 'jump') { const lim = JUMP_LIM[T], t = +r.t; if (!(t > 0) || t > lim) return [lose(.5), `${lim}초 안에 못 들어옴`];
    let p = G, why = `${t.toFixed(1)}초 (제한 ${lim}초)`;
    if (hi) { p += R(G * (lim - t) / lim); }
    const big = T === 3 || T === 4 ? [30, 1] : T === 5 ? [26, 1.5] : T === 6 || T === 7 ? [27, 1.5] : null;
    if (big && t <= big[0]) { p += R(G * big[1]); why += ` · ${big[0]}초 안! 큰 가산점`; } else if (hi) why += ' · 빠를수록 가산점';
    return [p, why]; }
  if (g === 'kart') { const tbl = [1, .75, .5, .25, 0, -.2, -.35, -.5], f = tbl[Math.max(0, Math.min(7, pl - 1))];
    let p = f >= 0 ? R(G * f) : lose(-f), why = pl + '등';
    if (hi && pl === 1 && +r.gap > 0) { const b = R(G * Math.min(1, r.gap / 8)); p += b; why += ` · 2등과 ${(+r.gap).toFixed(1)}초 차이 가산점`; }
    return [p, why]; }
  if (g === 'balloon') { if (pl !== 1) return pl === 2 ? [0, '2등'] : [lose(pl === 3 ? .3 : .5), pl + '등'];
    const h = Math.max(1, r.hp | 0); let p = G, why = `우승 · 하트 ${h}개 남음`; if (hi && h > 1) { p += R(G * .35 * (h - 1)); why += ' · 가산점'; } return [p, why]; }
  if (g === 'rhythm') { if (!r.ok) return [lose(.5), '생명을 다 잃음'];
    const sp = [1, 1.25, 1.5].includes(+r.spd) ? +r.spd : 1; let p = G, why = '끝까지 연주';
    if (sp > 1) { p += R(G * (sp === 1.5 ? (hi ? .8 : .2) : (hi ? .4 : .1))); why += ` · ${sp}배 빠르기 가산점`; }
    if (r.full) { p += R(G * (hi ? .3 : .1)); why += ' · 완곡 가산점'; }
    return [p, why]; }
  return [0, ''];
}
const compLoss = T => -Math.round(TIERS[T].G * .4 * TIERS[T].L);
setInterval(() => { try { compSeasonTick(); } catch (e) {} }, 60000);
// 경쟁전에서 세운 기록을 순위표에 넣어 줘요 (경쟁전 기록이 순위표에 안 들어가던 때의 기록)
const SEED_RECS = [{ nick: 'ㄱㅅㅇ', g: 'jump', v: 22.8, k: 'gso-jump-228' }];
function seedRecs() { if (GH.token && !GH.ready) return; DB.sys = DB.sys || {}; DB.sys.seed = DB.sys.seed || {};
  for (const r of SEED_RECS) { if (DB.sys.seed[r.k]) continue; const id = idOfNick(r.nick); if (!id) continue; setRec(id, r.g, r.v, ''); DB.sys.seed[r.k] = 1; markDirty(); console.log('기록 넣음', r.nick, r.g, r.v); } }
setInterval(() => { try { seedRecs(); } catch (e) {} }, 15000);
// 강등: 프로가 아닌 등급은 0 밑으로 내려가면 아래 등급으로 떨어져요 (골드 1 − 5 → 실버 296). 프로는 게임으로는 0에서 멈추고, 관리자 명령(force)으로만 마스터로 내려가요
function compApply(r, total, force) { r.p += total;
  if (r.t === 7 && r.p < 0 && !force) r.p = 0;
  while (r.p < 0 && r.t > 0) { r.t--; r.p += TIERS[r.t].need; }
  if (r.t < 7) delete r.pt7; if (r.p < 0) r.p = 0;
  while (r.t < 7 && r.p >= TIERS[r.t].need) { r.p -= TIERS[r.t].need; r.t++; if (r.t === 7) r.pt7 = Date.now(); } }
const rankPub = u => { const r = rankOf(u); return { t: r.t, p: r.p, need: TIERS[r.t].need, n: TIERS[r.t].n, w: r.w, games: r.n, best: r.best }; };

// ---------------- 스킨 등급 · 진화 · 도전 스킨 · 별가루 · 시즌 패스 ----------------
// 등급: 0 커먼 · 1 레어 · 2 에픽 · 3 전설. 스킨은 이제 상점에서 팔지 않아요 (시즌 패스 · 도전으로만 얻어요)
const SK_TIER = { sk_tangerine: 0, sk_strawberry: 0, sk_peach: 0, sk_lemon: 0, sk_blueberry: 0, sk_grape: 0, sk_pineapple: 1, sk_watermelon: 1, sk_melon: 1, sk_mint: 1, sk_cloud: 1,
  sk_choco: 2, sk_panda: 2, sk_sakura: 2, sk_galaxy: 2, sk_snow: 2, sk_fire: 3, sk_rainbow: 3, sk_aurora: 3, sk_king: 3 };
const SKX_STAGE = [400, 1200]; // 진화: 0 → 2단계 400 → 3단계 1200 (장착하고 게임하면 쌓여요)
const skStage = xp => xp >= SKX_STAGE[1] ? 3 : xp >= SKX_STAGE[0] ? 2 : 1;
const DUP_SD = [5, 10, 20, 40]; // 이미 가진 스킨을 또 받으면 별가루로 바꿔 줘요
// 도전 스킨: 상점에도 패스에도 없고, 도전을 깨야만 받아요
const CHAL = [
  { id: 'sk_fire', k: 'cb', n: 40, t: '점프 타워 한 판에서 콤보 40 만들기' },
  { id: 'sk_rainbow', k: 'rank', n: 3, t: '경쟁전 다이아몬드 달성하기' },
  { id: 'sk_galaxy', k: 'win', n: 30, t: '여럿이 하는 게임에서 1등 30번 하기' },
  { id: 'sk_panda', k: 'play', n: 150, t: '게임 150판 하기' },
  { id: 'sk_sakura', k: 'quest', n: 30, t: '일일 퀘스트 30개 끝내기' }];
function chalProg(u, c) { const st = ST(u); return c.k === 'cb' ? (u.cbMax | 0) : c.k === 'rank' ? Math.max(rankOf(u).best | 0, rankOf(u).t | 0) : c.k === 'win' ? st.win : c.k === 'play' ? st.play : st.quest; }
function chalCheck(u, out) { u.own = u.own || ['basic']; for (const c of CHAL) if (!u.own.includes(c.id) && chalProg(u, c) >= c.n) { u.own.push(c.id); inbox(u, { f: '모찌 광장', k: 'item', v: c.id, m: `도전 성공! "${c.t}"` }); if (out) out.push({ k: 'chal', id: c.id }); markDirty(); } }
// 별가루: 실력으로 모으는 재화 (게임에서 하루 최대 40개 · 패스 보상은 따로)
const SD_DAY = 40;
function sdAdd(u, n, capped) { n = Math.max(0, n | 0); if (!n) return 0; if (capped) { const d = kstDay(); u.sdD = u.sdD && u.sdD.d === d ? u.sdD : { d, n: 0 }; n = Math.min(n, SD_DAY - u.sdD.n); if (n <= 0) return 0; u.sdD.n += n; } u.sd = Math.min(99999, (u.sd || 0) + n); markDirty(); return n; }
function skxAdd(u, n) { const s = u.eq && u.eq.s; if (!s || !/^sk_/.test(s) || s === 'sk_photo' || !(u.own || []).includes(s)) return; u.skx = u.skx || {}; u.skx[s] = Math.min(99999, (u.skx[s] || 0) + n); markDirty(); }
// 시즌: 2026-12-16 0시(한국)부터 3주마다 새 시즌
const SEASON_E = Date.UTC(2026, 11, 15, 15), SEASON_LEN = 21 * 864e5, PASS_XP = 80, PASS_MAX = 30, PASS_PRICE = 200;
const seasonNo = () => Math.max(1, Math.floor((Date.now() - SEASON_E) / SEASON_LEN) + 1);
const SEASON_NAME = { 1: '눈꽃 시즌' };
const PT = { ps1: '눈꽃 여행자', ps1p: '오로라의 주인', gt1: '황금 손 모찌', gt2: '모찌 재벌', gt3: '백만 코인 클럽' };
// 코인 교환소: 코인 쓰는 곳 (하루 한도는 한국 날짜 기준)
const CSHOP = { sd: { c: 1500, day: 5 }, evo: { c: 1000, day: 5 }, pxp: { c: 800, day: 3 }, gt1: { c: 5000 }, gt2: { c: 30000 }, gt3: { c: 100000 } };
function csDay(u) { const d = kstDay(); if (!u.cs || u.cs.d !== d) u.cs = { d, sd: 0, evo: 0, pxp: 0 }; return u.cs; }
const ordKo = n => ['', '첫번째', '두번째', '세번째', '네번째', '다섯번째', '여섯번째', '일곱번째', '여덟번째', '아홉번째', '열번째'][n] || `${n}번째`;
const ptName = k => PT[k] || (/^apex\d+$/.test(k) ? `${ordKo(+k.slice(4))} 정점에 선 자` : '');
// 도감 칭호: 등급별로 모두 모으면 자동으로 생겨요
const COL = [{ id: 'col0', t: '과일 수집가', tier: 0 }, { id: 'col1', t: '레어 헌터', tier: 1 }, { id: 'col2', t: '에픽 컬렉터', tier: 2 }, { id: 'col3', t: '전설의 수집가', tier: 3 }, { id: 'colA', t: '모찌 도감 완성', tier: -1 }];
const BOOK = () => Object.keys(SK_TIER).filter(k => k !== 'sk_king');
const colDone = (u, c) => { const own = u.own || []; return BOOK().filter(k => c.tier < 0 || SK_TIER[k] === c.tier).every(k => own.includes(k)); };
// [무료, 프리미엄] 보상: c 코인 · sd 별가루 · sk 스킨 · tr 발자국 · tt 칭호 · ex 장착 스킨 진화 경험치
const PASS1 = [
  [{ c: 100 }, { sd: 5 }], [{ sk: 'sk_tangerine' }, { tr: 'tr_snow' }], [{ c: 150 }, { c: 300 }], [{ sd: 3 }, { sk: 'sk_peach' }], [{ sk: 'sk_strawberry' }, { ex: 200 }],
  [{ c: 200 }, { sd: 8 }], [{ sk: 'sk_lemon' }, { c: 400 }], [{ sd: 4 }, { ex: 250 }], [{ c: 250 }, { sk: 'sk_pineapple' }], [{ sk: 'sk_blueberry' }, { tr: 'tr_heart' }],
  [{ c: 300 }, { sd: 10 }], [{ ex: 150 }, { sk: 'sk_melon' }], [{ sd: 5 }, { c: 600 }], [{ sk: 'sk_grape' }, { ex: 300 }], [{ tt: 'ps1' }, { tr: 'tr_star' }],
  [{ c: 300 }, { sd: 12 }], [{ sd: 5 }, { sk: 'sk_watermelon' }], [{ ex: 200 }, { c: 800 }], [{ c: 350 }, { sd: 15 }], [{ sk: 'sk_cloud' }, { ex: 400 }],
  [{ sd: 6 }, { c: 1000 }], [{ c: 400 }, { sk: 'sk_choco' }], [{ ex: 250 }, { sd: 18 }], [{ sd: 8 }, { c: 1200 }], [{ sk: 'sk_mint' }, { tt: 'ps1p' }],
  [{ c: 450 }, { sd: 20 }], [{ sd: 8 }, { tr: 'tr_rainbow' }], [{ c: 500 }, { ex: 500 }], [{ sd: 10 }, { sd: 25 }], [{ sk: 'sk_snow' }, { sk: 'sk_aurora' }]];
// 다음 시즌 표가 아직 없으면 같은 틀에서 스킨 · 칭호 · 발자국을 별가루로 바꿔서 줘요 (한정품은 다시 안 나와요)
const passTable = n => n === 1 ? PASS1 : PASS1.map(r => r.map(o => (o.sk || o.tr || o.tt) ? { sd: o.sk ? 15 : 10 } : o));
function passOf(id, u) { const s = seasonNo(); if (!u.ps || u.ps.s !== s) { u.ps = { s, xp: 0, f: [], p: [], pr: 0 }; markDirty(); } if (isAdmin(id)) { u.ps.pr = 1; u.ps.xp = PASS_MAX * PASS_XP; u.sd = 99999; } return u.ps; }
const passLv = ps => Math.min(PASS_MAX, Math.floor(ps.xp / PASS_XP));
function passAdd(u, n) { const s = seasonNo(); if (!u.ps || u.ps.s !== s) u.ps = { s, xp: 0, f: [], p: [], pr: 0 }; u.ps.xp = Math.min(PASS_MAX * PASS_XP, u.ps.xp + n); }
function passPub(id, u) { const ps = passOf(id, u), s = ps.s; return { s, name: SEASON_NAME[s] || `시즌 ${s}`, end: SEASON_E + s * SEASON_LEN, xp: ps.xp, lv: passLv(ps), per: PASS_XP, max: PASS_MAX, prem: !!ps.pr, f: ps.f, p: ps.p, price: PASS_PRICE, table: passTable(s), sd: u.sd || 0, pt: PT,
  chal: CHAL.map(c => ({ id: c.id, t: c.t, n: c.n, v: Math.min(c.n, chalProg(u, c)), done: (u.own || []).includes(c.id) })) }; }
function giveRw(u, o, out) { u.own = u.own || ['basic'];
  if (o.c) { u.coins = Math.min(1e7, (u.coins || 0) + o.c); out.push({ k: 'coins', v: o.c }); }
  if (o.sd) { sdAdd(u, o.sd, false); out.push({ k: 'sd', v: o.sd }); }
  if (o.ex) { const s = u.eq && u.eq.s; if (s && /^sk_/.test(s) && s !== 'sk_photo') { skxAdd(u, o.ex); out.push({ k: 'ex', v: o.ex, sk: s }); } else { sdAdd(u, Math.round(o.ex / 20), false); out.push({ k: 'sd', v: Math.round(o.ex / 20), why: '장착한 스킨이 없어서 별가루로 바꿨어요' }); } }
  for (const key of ['sk', 'tr']) if (o[key]) { const it = o[key]; if (u.own.includes(it)) { const v = key === 'sk' ? DUP_SD[SK_TIER[it] | 0] : 10; sdAdd(u, v, false); out.push({ k: 'sd', v, why: '이미 가지고 있어서 별가루로 바꿨어요' }); } else { u.own.push(it); out.push({ k: key, v: it }); } }
  if (o.tt) { u.ptt = u.ptt || []; if (!u.ptt.includes(o.tt)) u.ptt.push(o.tt); out.push({ k: 'tt', v: o.tt, n: ptName(o.tt) }); }
  markDirty(); }
// 스킨 환불 (한 번만): 상점에서 산 스킨을 모두 코인으로 돌려줘요. 사진 모찌는 그대로
function skinRefund(id, u) { if (!u || u.skRef) return; u.skRef = 1; if (isAdmin(id)) { markDirty(); return; } let c = 0, n = 0; u.own = u.own || ['basic'];
  u.own = u.own.filter(it => { if (/^sk_/.test(it) && it !== 'sk_photo' && it !== 'sk_king') { if (ITEMS[it] > 0 && ITEMS[it] < 1e9) c += ITEMS[it]; n++; return false; } return true; });
  if (u.eq && u.eq.s && u.eq.s !== 'sk_photo' && !u.own.includes(u.eq.s)) u.eq.s = '';
  if (c > 0) { u.coins = Math.min(1e7, (u.coins || 0) + c); inbox(u, { f: '모찌 광장', k: 'coins', v: c, m: `스킨이 희귀 아이템으로 바뀌어서 산 스킨 ${n}개 값을 돌려드려요` }); }
  markDirty(); }
// 경쟁전 결과 계산 · 저장 (end와, 끝내지 않은 경쟁전 정리에 같이 써요)
function compSettle(x, cm, rs, id) { const quick = Date.now() - cm.t0 < 25000;
  const r = rankOf(x), T = cm.T, lines = cm.games.map((g, i) => { const o = rs[i] && typeof rs[i] === 'object' ? rs[i] : { quit: 1 }; let [pts, why] = compScore(T, g, o); if (quick && pts > 0) { pts = 0; why = '너무 빨리 끝났어요'; } if (pts < -70) { pts = -70; why += ' (한 게임 최대 −70)'; } return { g, n: COMP_NAME[g], pts, why }; });
  let total = lines.reduce((a, l) => a + l.pts, 0); const win = total > 0, t0 = r.t;
  // 경쟁전에서 지면(두 게임 합계가 0 이하) 패배 점수가 더 깎여요
  if (!win) { const lp = compLoss(T); lines.push({ g: 'lose', n: '경쟁전 패배', pts: lp, why: '두 게임 합계가 0 이하' }); total += lp; }
  // 경쟁전 한 판에서 깎이는 건 최대 70점까지
  if (total < -140) { lines.push({ g: 'cap', n: '최대 감점', pts: -140 - total, why: '한 판(두 게임)에 최대 140점까지만 깎여요' }); total = -140; }
  // 왕좌를 탈환해라: 프로인데 1등이 아니면 오르는 포인트가 50% 줄어요
  const th = throneOf(id, x); if (th && th.role === 'take' && total > 0) { const cut = Math.floor(total / 2); lines.push({ g: 'throne', n: '👑 왕좌를 탈환해라', pts: -cut, why: '오르는 포인트 50% 감소' }); total -= cut; }
  r.n++; if (win) r.w++;
  compApply(r, total);
  r.best = Math.max(r.best || 0, r.t); const coins = win ? 60 : 20; x.coins = Math.min(1e7, (x.coins || 0) + coins); const ev = []; addXp(x, win ? 40 : 15, ev); skxAdd(x, win ? 40 : 15); const sd = 0; // 경쟁전 승리 별가루는 없어요 chalCheck(x, ev); checkAch(x, ev); markDirty();
  return { lines, total, win, up: r.t > t0, down: r.t < t0, coins, sd, ev }; }
function checkAch(u, out) { u.ach = u.ach || []; for (const a of ACH) if (!u.ach.includes(a.id) && a.f(u)) { u.ach.push(a.id); u.coins = Math.min(1e7, (u.coins || 0) + a.c); if (out) out.push({ k: 'ach', t: a.t, c: a.c }); } }
function inbox(u, m) { u.inbox = (u.inbox || []).concat([{ ...m, t: Date.now() }]).slice(-20); }
function titles(id, u) { const list = ACH.filter(a => (u.ach || []).includes(a.id)).map(a => ({ id: a.id, t: a.t })).concat((u.ptt || []).filter(k => ptName(k)).map(k => ({ id: k, t: ptName(k) }))).concat(COL.filter(c => colDone(u, c)).map(c => ({ id: c.id, t: c.t }))); if (isAdmin(id)) list.unshift({ id: 'admin', t: '관리자' }); return list; }
function titleText(id, u) { const t = u.title; if (!t) return ''; if (t === 'admin') return isAdmin(id) ? '관리자' : ''; if (ptName(t)) return (u.ptt || []).includes(t) ? ptName(t) : ''; { const c = COL.find(x => x.id === t); if (c) return colDone(u, c) ? c.t : ''; } const a = ACH.find(x => x.id === t); return a && (u.ach || []).includes(t) ? a.t : ''; }
function profile(id, u, take) { if (isAdmin(id) && u.title === undefined) { u.title = 'admin'; markDirty(); } const L = lvOf(u.xp || 0), q = quests(id, u);
  const out = { lv: L.lv, cur: L.cur, need: L.need, xp: u.xp || 0, admin: isAdmin(id), tut: u.tut ? 1 : 0, pwTemp: u.pwTemp ? 1 : 0, rank: rankPub(u), throne: throneOf(id, u), title: u.title || '', tt: titleText(id, u), titles: titles(id, u),
    quests: q.i.map((qi, k) => ({ t: QPOOL[qi].t, n: QPOOL[qi].n, p: q.p[k], c: QPOOL[qi].c, done: !!q.c[k] })), qall: !!q.all,
    ach: ACH.filter(a => !a.gone || (u.ach || []).includes(a.id)).map(a => ({ id: a.id, t: a.t, d: a.d, c: a.c, done: (u.ach || []).includes(a.id) })), st: ST(u), wallet: wallet(u) };
  if (take) { out.inbox = u.inbox || []; if (u.inbox && u.inbox.length) { u.inbox = []; markDirty(); } }
  return out; }
// ---- 이벤트 (관리자가 시작) ----
const EV = { cur: null, taken: new Set(), picks: new Map() };
function sysAll(o) { for (const c of conns) send(c, { t: 'sys', ...o }); }
function sysState() { const now = Date.now(); if (EV.cur && now > EV.cur.end) endEvent(true); return { k: 'state', notice: DB.sys.notice || null, ev: EV.cur ? { ...EV.cur, taken: [...EV.taken] } : null, dbl: (DB.sys.dbl || 0) > now ? DB.sys.dbl : 0, jcfg: DB.sys.jcfg || null }; }
function endEvent(silent) { if (!EV.cur) return; const k = EV.cur.k; EV.cur = null; EV.taken = new Set(); EV.picks = new Map(); if (!silent) sysAll({ k: 'evend', ev: k }); }
setInterval(() => { if (EV.cur && Date.now() > EV.cur.end) { endEvent(false); } }, 2000);
const RAIN_COIN = 5, RAIN_CAP = 1e9, GOLD_COIN = 500; // 코인 비는 줍는 제한이 없어요
function adminCmd(id, u, d, res) {
  const cmd = String(d.cmd || ''), now = Date.now();
  if (cmd === 'notice') { const text = cleanStr(d.text, 120).trim(); if (!text) { json(res, 400, { error: '내용을 써 주세요' }); return; } DB.sys.notice = { text, t: now, by: u.nick }; markDirty(); sysAll({ k: 'notice', notice: DB.sys.notice }); json(res, 200, { ok: true, msg: '공지를 띄웠어요' }); return; }
  if (cmd === 'noticeoff') { DB.sys.notice = null; markDirty(); sysAll({ k: 'notice', notice: null }); json(res, 200, { ok: true, msg: '공지를 내렸어요' }); return; }
  if (cmd === 'rain') { const dur = Math.max(10, Math.min(180, +d.sec || 40)); endEvent(true); EV.cur = { k: 'rain', seed: (Math.random() * 1e9) | 0, st: now + 3000, end: now + 3000 + dur * 1000, n: Math.round(dur * 4), by: u.nick }; sysAll({ k: 'ev', ev: EV.cur }); json(res, 200, { ok: true, msg: `코인 비를 ${dur}초 동안 내려요` }); return; }
  if (cmd === 'gold') { endEvent(true); EV.cur = { k: 'gold', seed: (Math.random() * 1e9) | 0, st: now + 2000, end: now + 600000, by: u.nick }; sysAll({ k: 'ev', ev: EV.cur }); json(res, 200, { ok: true, msg: '황금 모찌 찾기를 시작했어요 (10분)' }); return; }
  if (cmd === 'double') { const min = Math.max(1, Math.min(240, +d.min || 30)); DB.sys.dbl = now + min * 60000; markDirty(); sysAll({ k: 'dbl', dbl: DB.sys.dbl }); json(res, 200, { ok: true, msg: `${min}분 동안 게임 코인 두 배!` }); return; }
  if (cmd === 'end') { const had = !!EV.cur || (DB.sys.dbl || 0) > now; endEvent(false); if ((DB.sys.dbl || 0) > now) { DB.sys.dbl = 0; markDirty(); sysAll({ k: 'dbl', dbl: 0 }); } json(res, 200, { ok: true, msg: had ? '이벤트를 끝냈어요' : '진행 중인 이벤트가 없어요' }); return; }
  if (cmd === 'cpoint') { const tid = idOfNick(cleanStr(d.nick, 20).trim()); if (!tid) { json(res, 404, { error: '그런 닉네임이 없어요' }); return; } const v = Math.round(+d.v || 0); if (!v || Math.abs(v) > 100000) { json(res, 400, { error: '포인트를 숫자로 써 주세요' }); return; }
    const tu = DB.users[tid], r = rankOf(tu), before = `${TIERS[r.t].n} ${r.p}`; compApply(r, v, true); markDirty();
    inbox(tu, { f: '모찌 광장', k: 'msg', m: `관리자가 경쟁전 포인트 ${v > 0 ? '+' : ''}${v}을(를) 줬어요` });
    json(res, 200, { ok: true, msg: `${tu.nick}님 경쟁전 포인트 ${v > 0 ? '+' : ''}${v} (${before} → ${TIERS[r.t].n} ${r.p})` }); return; }
  // 가입한 사람들 정보 (비밀번호 · 키는 절대 보내지 않아요)
  if (cmd === 'players') { const q = cleanStr(d.q, 20).trim().toLowerCase(), TN = TIERS.map(t => t.n);
    const all = Object.entries(DB.users).map(([uid, v]) => { const s = ST(v), r = v.rank || null;
      return { id: uid, nick: v.nick || '', lv: lvOf(v.xp || 0).lv, xp: v.xp || 0, coins: isAdmin(uid) ? -1 : (v.coins || 0), created: v.created || 0, seen: v.lastSeen || 0,
        play: s.play || 0, win: s.win || 0, top3: s.top3 || 0, earned: s.earned || 0, g: s.g || {}, rank: r && r.n ? { n: TN[r.t], t: r.t, p: r.p, games: r.n, w: r.w } : null,
        title: titleText(uid, v), pwTemp: !!v.pwTemp, skins: (v.own || []).filter(k => /^sk_/.test(k)).length, ach: (v.ach || []).length, photo: !!(v.photo && v.photo.k), admin: isAdmin(uid) }; })
      .filter(o => !q || o.nick.toLowerCase().includes(q) || o.id.toLowerCase().includes(q)).sort((a, b) => b.seen - a.seen);
    json(res, 200, { ok: true, total: Object.keys(DB.users).length, list: all.slice(0, 300) }); return; }
  // 비밀번호를 잊은 사람: 임시 비밀번호를 새로 만들어요 (원래 비밀번호는 저장돼 있지 않아서 볼 수 없어요)
  if (cmd === 'resetpw') { const tid = normId(d.uid), t = DB.users[tid]; if (!t) { json(res, 404, { error: '없는 사람이에요' }); return; }
    if (isAdmin(tid)) { json(res, 400, { error: '관리자 계정은 바꿀 수 없어요' }); return; }
    const pw = String(crypto.randomInt(100000, 1000000)), salt = crypto.randomBytes(16).toString('hex'); t.salt = salt; t.hash = hashPw(pw, salt); t.pwTemp = 1; markDirty();
    json(res, 200, { ok: true, id: tid, nick: t.nick, pw, msg: `${t.nick}의 임시 비밀번호를 만들었어요` }); return; }
  // 관리자가 친구의 비밀번호를 정해 줘요
  if (cmd === 'setpw') { const tid = normId(d.uid), t = DB.users[tid], pw = String(d.pw || ''); if (!t) { json(res, 404, { error: '없는 사람이에요' }); return; }
    if (isAdmin(tid)) { json(res, 400, { error: '관리자 계정은 바꿀 수 없어요' }); return; } if (pw.length < 4 || pw.length > 40) { json(res, 400, { error: '비밀번호는 4~40글자예요' }); return; }
    const salt = crypto.randomBytes(16).toString('hex'); t.salt = salt; t.hash = hashPw(pw, salt); t.pwTemp = 0; markDirty();
    json(res, 200, { ok: true, id: tid, nick: t.nick, pw, msg: `${t.nick}의 비밀번호를 바꿨어요` }); return; }
  // 관리자가 친구의 아이디를 바꿔 줘요 (기록 · 섬 주인도 같이 옮겨요)
  if (cmd === 'setid') { const tid = normId(d.uid), nid = normId(d.nid), t = DB.users[tid]; if (!t) { json(res, 404, { error: '없는 사람이에요' }); return; }
    if (isAdmin(tid) || isAdmin(nid)) { json(res, 400, { error: '관리자 아이디는 바꿀 수 없어요' }); return; }
    if (!okId(nid)) { json(res, 400, { error: '쓸 수 없는 아이디예요' }); return; } if (nid === tid) { json(res, 400, { error: '지금 아이디와 같아요' }); return; }
    if (DB.users[nid]) { json(res, 409, { error: '이미 있는 아이디예요' }); return; }
    DB.users[nid] = t; delete DB.users[tid];
    for (const v of Object.values(DB.users)) { if (v.fr) v.fr = v.fr.map(k => k === tid ? nid : k); if (v.frq) v.frq = v.frq.map(k => k === tid ? nid : k); }
    for (const g in DB.rec) { const R = DB.rec[g]; if (R && R[tid]) { R[nid] = R[tid]; delete R[tid]; } }
    for (const w of Object.values(DB.worlds)) if (w && w.o === tid) w.o = nid;
    (DB.sys.moved = DB.sys.moved || {})[tid] = nid; delete DB.sys.moved[nid]; markDirty();
    json(res, 200, { ok: true, id: nid, old: tid, nick: t.nick, msg: `${t.nick}의 아이디를 ${nid}(으)로 바꿨어요` }); return; }
  // 점프 타워 명령어 설정을 모두에게 (가로 · 층 · 고정 아이템 · 무한)
  if (cmd === 'jcfg') { const c = d.cfg && typeof d.cfg === 'object' ? d.cfg : {}, it = v => typeof v === 'string' && /^[a-z_]{2,20}$/.test(v) ? v : null;
    const o = { w: +c.w >= 200 && +c.w <= 1200 ? Math.round(+c.w) : null, f: +c.f >= 10 && +c.f <= 500 ? Math.round(+c.f) : null, fi: it(c.fi), inf: c.inf === '*' ? '*' : it(c.inf) };
    DB.sys.jcfg = (o.w || o.f || o.fi || o.inf) ? o : null; markDirty(); sysAll({ k: 'jcfg', jcfg: DB.sys.jcfg, msg: cleanStr(d.msg, 120) }); json(res, 200, { ok: true, jcfg: DB.sys.jcfg }); return; }
  if (cmd === 'give') { const nick = cleanStr(d.nick, 12).trim(), n = Math.floor(+d.n); const t = Object.entries(DB.users).find(([, v]) => v.nick === nick);
    if (!t) { json(res, 404, { error: `'${nick}' 닉네임을 찾지 못했어요` }); return; } if (!(n >= 1 && n <= 1000000)) { json(res, 400, { error: '코인은 1 ~ 1000000 사이로 써 주세요' }); return; }
    const v = t[1]; v.coins = Math.min(1e7, (v.coins || 0) + n); inbox(v, { f: '관리자', k: 'coins', v: n }); markDirty(); sysAll({ k: 'inbox', to: v.nick }); json(res, 200, { ok: true, msg: `${v.nick}님에게 ${n}코인을 보냈어요` }); return; }
  if (cmd === 'delrec') { const g = String(d.g || ''), nick = cleanStr(d.nick, 12).trim(), R = DB.rec[g];
    if (!GAMES[g] || !R) { json(res, 404, { error: '그 게임 기록이 없어요' }); return; }
    const uid = Object.keys(R).find(k => DB.users[k] && DB.users[k].nick === nick && (d.v == null || Math.abs(R[k].v - +d.v) < .005));
    if (!uid) { json(res, 404, { error: '그 기록을 찾지 못했어요 (이미 지워졌을 수 있어요)' }); return; }
    const v = DB.users[uid], old = R[uid]; delete R[uid]; v.recDel = v.recDel || {}; v.recDel[g] = { t: now, v: old.v };
    if (/^kart\d+$/.test(g) && v.gh) for (const k of Object.keys(v.gh)) if (k.startsWith(g + '_')) delete v.gh[k];
    inbox(v, { f: '관리자', k: 'msg', m: `명예의 전당 「${GNAME[g] || g}」 기록(${old.v})이 관리자에 의해 지워졌어요` });
    markDirty(); json(res, 200, { ok: true, msg: `${nick}님의 기록을 지웠어요` }); return; }
  if (cmd === 'stats') { const days = Math.max(1, Math.min(30, +d.days || 7)), keys = Object.keys(DB.stats).sort().slice(-days), rows = {};
    for (const g of PLAY_GAMES) rows[g] = { n: 0, u: new Set(), fin: 0, ppl: 0 };
    for (const k of keys) for (const [g, v] of Object.entries(DB.stats[k] || {})) if (rows[g]) { rows[g].n += v.n | 0; for (const w of v.u || []) rows[g].u.add(w); }
    const EG = { race: 'kart' }; for (const u of Object.values(DB.users)) { const st = u.st && u.st.g || {}; for (const g of PLAY_GAMES) { const n = st[EG[g] || g] | 0; if (n) { rows[g].fin += n; rows[g].ppl++; } } }
    for (const u of Object.values(DB.users)) if (u.worlds && u.worlds.length) rows.oneblock.ppl++;
    const list = PLAY_GAMES.map(g => ({ g, name: PNAME[g], n: rows[g].n, u: rows[g].u.size, fin: rows[g].fin, ppl: rows[g].ppl })).sort((a, b) => (a.u - b.u) || (a.fin - b.fin));
    json(res, 200, { ok: true, days, since: keys[0] || null, list, users: Object.keys(DB.users).length, msg: '게임 통계를 불러왔어요' }); return; }
  if (cmd === 'givexp') { const nick = cleanStr(d.nick, 12).trim(), n = Math.floor(+d.n), msg = cleanStr(d.msg, 40).trim(); const t = Object.entries(DB.users).find(([, v]) => v.nick === nick);
    if (!t) { json(res, 404, { error: `'${nick}' 닉네임을 찾지 못했어요` }); return; } if (!(n >= 1 && n <= 100000)) { json(res, 400, { error: '경험치는 1 ~ 100000 사이로 써 주세요' }); return; }
    const v = t[1], before = lvOf(v.xp || 0).lv; inbox(v, { f: '관리자', k: 'xp', v: n, m: msg }); addXp(v, n, null); checkAch(v, null); const after = lvOf(v.xp).lv; markDirty(); sysAll({ k: 'inbox', to: v.nick });
    json(res, 200, { ok: true, msg: `${v.nick}님에게 경험치 ${n}을(를) 보냈어요 (Lv.${before}${after > before ? ' → Lv.' + after : ''})` }); return; }
  json(res, 400, { error: '모르는 명령어예요' });
}
function auth(d) { const id = normId(d.id), u = DB.users[id]; if (u && eqHex(String(d.key || ''), u.hash)) { resetAcc(id, u); gifts(u); admFill(id, u); lvBonus(u, null); return [id, u]; } return null; }
function api(req, res, p, u) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (req.method === 'GET') {
    if (p === '/api/comp/top') { const cs = seasonNo(), L = Object.values(DB.users).filter(v => v.rank && v.rank.n > 0 && (v.rank.s == null || v.rank.s === cs)).map(v => ({ nick: v.nick, t: v.rank.t, p: v.rank.p, n: TIERS[v.rank.t].n })).sort((a, b) => b.t - a.t || b.p - a.p).slice(0, 10); json(res, 200, L); return; }
    if (p === '/api/photo') { const k = String(u.searchParams.get('k') || ''); const v = /^[0-9a-f]{10}$/.test(k) && Object.values(DB.users).find(v => v.photo && v.photo.k === k); if (!v) { json(res, 404, { error: 'none' }); return; } json(res, 200, { img: v.photo.img }); return; }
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
    if (p === '/api/sys') { json(res, 200, sysState()); return; }

    if (p === '/api/users') {
      const list = Object.values(DB.users).map(x => ({ nick: x.nick, lastSeen: x.lastSeen || 0, lv: lvOf(x.xp || 0).lv })).sort((a, b) => b.lastSeen - a.lastSeen);
      json(res, 200, list.slice(0, Math.min(50, +u.searchParams.get('limit') || 30))); return;
    }
    json(res, 404, { error: 'no' }); return;
  }
  if (req.method !== 'POST') { json(res, 405, { error: 'method' }); return; }
  readBody(req, res, d => {
    if (p.startsWith('/api/world/')) { worldApi(p, d, res); return; }
    if (p === '/api/play') { const g = String(d.g || ''); if (!PLAY_GAMES.includes(g)) { json(res, 400, { error: 'game' }); return; }
      const who = (d.id && DB.users[normId(d.id)] && eqHex(String(d.key || ''), DB.users[normId(d.id)].hash)) ? 'u:' + normId(d.id) : 'g:' + crypto.createHash('sha1').update(ip).digest('hex').slice(0, 10);
      const rk = who + g, nowT = Date.now(); if (nowT - (PLAY_RL.get(rk) || 0) < 15000) { json(res, 200, { ok: false }); return; } PLAY_RL.set(rk, nowT); if (PLAY_RL.size > 5000) PLAY_RL.clear();
      const day = kstDay(), D = DB.stats[day] || (DB.stats[day] = {}), c = D[g] || (D[g] = { n: 0, u: [] }); c.n++; if (!c.u.includes(who) && c.u.length < 2000) c.u.push(who);
      const days = Object.keys(DB.stats).sort(); while (days.length > 30) delete DB.stats[days.shift()]; markDirty(); json(res, 200, { ok: true }); return; }
    if (p === '/api/signup') {
      const id = normId(d.id), pw = String(d.pw || ''), nick = cleanStr(d.nick, 10).trim();
      if (!okId(id)) { json(res, 400, { error: 'id' }); return; }
      if (pw.length < 4 || pw.length > 40) { json(res, 400, { error: 'pw' }); return; }
      if (!okNick(nick)) { json(res, 400, { error: 'nick' }); return; }
      if (DB.users[id]) { json(res, 409, { error: 'idtaken' }); return; }
      if (nickTaken(nick, id)) { json(res, 409, { error: 'nicktaken' }); return; }
      if (Object.keys(DB.users).length > 20000) { json(res, 503, { error: 'full' }); return; }
      const salt = crypto.randomBytes(16).toString('hex');
      DB.users[id] = { nick, salt, hash: hashPw(pw, salt), created: Date.now(), lastSeen: Date.now(), coins: WELCOME_COINS, gw: 1, inbox: [{ f: '모찌 광장', k: 'coins', v: WELCOME_COINS, m: '처음 온 걸 환영해요! 환영 선물이에요', t: Date.now() }] }; markDirty();
      json(res, 200, pub(id, DB.users[id])); return;
    }
    if (p === '/api/login') {
      if (tooMany(ip)) { json(res, 429, { error: 'wait' }); return; }
      const id = normId(d.id), x = DB.users[id];
      if (!x) { addFail(ip); json(res, 401, { error: 'noid' }); return; }
      if (!eqHex(hashPw(d.pw, x.salt), x.hash)) { addFail(ip); json(res, 401, { error: 'badpw' }); return; }
      x.lastSeen = Date.now(); resetAcc(id, x); gifts(x); admFill(id, x); lvBonus(x, null); markDirty(); json(res, 200, pub(id, x)); return;
    }
    if (p === '/api/restore') { // 이 기기에 저장된 계정으로 다시 확인 (서버가 지워졌으면 되살려요)
      const id = normId(d.id), x = DB.users[id];
      if (x) { if (!eqHex(String(d.hash || ''), x.hash)) { json(res, 401, { error: 'bad' }); return; } x.lastSeen = Date.now(); markDirty(); json(res, 200, pub(id, x)); return; }
      if (DB.sys.moved && DB.sys.moved[id]) { json(res, 409, { error: 'moved', id: DB.sys.moved[id] }); return; }
      const nick = cleanStr(d.nick, 10).trim();
      if (!okId(id) || !okSalt(d.salt) || !okHash(d.hash) || !okNick(nick)) { json(res, 400, { error: 'bad' }); return; }
      DB.users[id] = { nick: nickTaken(nick, id) ? nick.slice(0, 8) + Math.floor(10 + Math.random() * 90) : nick, salt: d.salt, hash: d.hash, created: +d.created || Date.now(), lastSeen: Date.now() }; markDirty();
      if (d.rec && typeof d.rec === 'object') for (const g in GAMES) { const r = d.rec[g]; if (r && typeof r === 'object') setRec(id, g, r.v, r.x); }
      if (d.wallet && typeof d.wallet === 'object') { const w = d.wallet, u2 = DB.users[id]; u2.coins = Math.max(0, Math.min(100000, +w.coins | 0)); u2.own = Array.isArray(w.own) ? w.own.filter(x => x in ITEMS && x !== 'sk_king').slice(0, 40) : ['basic']; u2.skRef = w.skr ? 1 : 0; u2.sd = Math.max(0, Math.min(500, +w.sd | 0)); if (!u2.own.includes('basic')) u2.own.unshift('basic'); const eq = w.eq || {}; u2.eq = { k: u2.own.includes(eq.k) ? eq.k : 'basic', p: u2.own.includes(eq.p) ? eq.p : '', s: u2.own.includes(eq.s) && /^sk_/.test(eq.s) ? eq.s : '' }; u2.lucky = Math.max(0, Math.min(999, +w.lucky | 0)); }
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
      const dbl = (DB.sys.dbl || 0) > now, add = reward(g, d.place, d.n, d.v) * (dbl ? 2 : 1); x.earnT = now; x.coins = Math.min(1e7, (x.coins || 0) + add);
      const place = d.place | 0, n = d.n | 0, st = ST(x), ev = []; st.play++; st.g[g] = (st.g[g] || 0) + 1; st.earned += add;
      const multi = n >= 2 && place >= 1; if (multi && place === 1) st.win++; if (multi && place <= 3) st.top3++;
      qAdd(id, x, 'play', 1); qAdd(id, x, 'g:' + g, 1); qAdd(id, x, 'coin', add); if (multi && place === 1) qAdd(id, x, 'win', 1); if (multi && place <= 3) qAdd(id, x, 'top3', 1);
      const xp = 15 + (multi ? (place === 1 ? 20 : place <= 3 ? 10 : 3) : 5); addXp(x, xp, ev); skxAdd(x, xp);
      const cb = g === 'jump' ? Math.max(0, Math.min(300, d.cb | 0)) : 0; if (cb > (x.cbMax | 0)) x.cbMax = cb;
      const wsd = g === 'wall' ? Math.floor(Math.max(0, Math.min(d.wp | 0, (d.v | 0) * 100 + 300)) / 1000) : 0; // 벽 통과: 1000점마다 별가루 1개
      const sd = sdAdd(x, (multi ? (place === 1 ? 2 : place <= 3 ? 1 : 0) : 0) + Math.min(4, Math.floor(cb / 10)) + wsd, true); chalCheck(x, ev); checkAch(x, ev); markDirty();
      json(res, 200, { add, xp, dbl, sd, ev, wallet: wallet(x) }); return;
    }
    if (p === '/api/coinshop') { const k = String(d.k || ''), o = CSHOP[k]; if (!o) { json(res, 400, { error: 'item' }); return; }
      const adm = isAdmin(id), cs = csDay(x);
      if (o.day && cs[k] >= o.day) { json(res, 400, { error: 'daily', msg: `오늘은 더 못 바꿔요 (하루 ${o.day}번)` }); return; }
      if (/^gt/.test(k) && (x.ptt || []).includes(k)) { json(res, 400, { error: 'own', msg: '이미 가진 칭호예요' }); return; }
      if (k === 'evo') { const sk = x.eq && x.eq.s; if (!sk || !/^sk_/.test(sk) || sk === 'sk_photo' || !(x.own || []).includes(sk)) { json(res, 400, { error: 'skin', msg: '진화시킬 스킨을 먼저 장착해요' }); return; } }
      if (!adm && (x.coins || 0) < o.c) { json(res, 400, { error: 'coins', msg: `코인이 ${o.c - (x.coins || 0)}개 모자라요`, wallet: wallet(x) }); return; }
      if (!adm) x.coins -= o.c; if (o.day) cs[k]++;
      if (k === 'sd') sdAdd(x, 1); else if (k === 'evo') skxAdd(x, 150); else if (k === 'pxp') passAdd(x, PASS_XP); else { x.ptt = x.ptt || []; x.ptt.push(k); }
      markDirty(); json(res, 200, { wallet: wallet(x), me: profile(id, x) }); return; }
    if (p === '/api/buy' && d.item === 'lucky') {
      const n = Math.max(1, Math.min(10, d.n | 0 || 1)), cost = LUCKY_PRICE * n;
      if ((x.coins || 0) < cost) { json(res, 400, { error: 'coins', wallet: wallet(x) }); return; }
      x.coins -= cost; x.lucky = (x.lucky || 0) + n; markDirty(); json(res, 200, { wallet: wallet(x) }); return;
    }
    if (p === '/api/uselucky') { if ((x.lucky || 0) <= 0) { json(res, 400, { error: 'none', wallet: wallet(x) }); return; } x.lucky--; markDirty(); json(res, 200, { wallet: wallet(x) }); return; }
    if (p === '/api/buy') {
      const it = String(d.item); if (!(it in ITEMS)) { json(res, 400, { error: 'item' }); return; }
      if (ITEMS[it] >= 1e9 || /^(sk|tr)_/.test(it)) { json(res, 400, { error: 'item' }); return; }
      x.own = x.own || ['basic']; if (x.own.includes(it)) { json(res, 200, { wallet: wallet(x) }); return; }
      if ((x.coins || 0) < ITEMS[it]) { json(res, 400, { error: 'coins', wallet: wallet(x) }); return; }
      x.coins -= ITEMS[it]; x.own.push(it); const ev = []; checkAch(x, ev); markDirty(); json(res, 200, { wallet: wallet(x), ev }); return;
    }
    if (p === '/api/equip') {
      x.own = x.own || ['basic']; const eq = x.eq || { k: 'basic', p: '' };
      if (d.k != null) { if (!KART_IDS.includes(d.k) || !(x.own.includes(d.k) || d.k === 'basic')) { json(res, 400, { error: 'own' }); return; } eq.k = d.k; }
      if (d.p != null) { if (d.p !== '' && (KART_IDS.includes(d.p) || /^sk_/.test(d.p) || !x.own.includes(d.p))) { json(res, 400, { error: 'own' }); return; } eq.p = d.p; }
      for (const [slot, pre] of [['a', 'ac_'], ['t', 'tr_'], ['kc', 'kc_'], ['kw', 'kw_'], ['kf', 'kf_']]) if (d[slot] != null) { const v = String(d[slot]); if (v !== '' && (!v.startsWith(pre) || !x.own.includes(v))) { json(res, 400, { error: 'own' }); return; } eq[slot] = v; }
      if (d.s != null) { if (d.s !== '' && (!/^sk_/.test(String(d.s)) || !x.own.includes(d.s))) { json(res, 400, { error: 'own' }); return; } eq.s = d.s; }
      x.eq = eq; markDirty(); json(res, 200, { wallet: wallet(x) }); return;
    }
    if (p === '/api/pass') { json(res, 200, passPub(id, x)); return; }
    if (p === '/api/pass/buy') { const ps = passOf(id, x); if (ps.pr) { json(res, 200, { pass: passPub(id, x), wallet: wallet(x) }); return; }
      if ((x.sd || 0) < PASS_PRICE) { json(res, 400, { error: 'sd', msg: `별가루가 ${PASS_PRICE - (x.sd || 0)}개 모자라요` }); return; } if (!isAdmin(id)) x.sd -= PASS_PRICE; ps.pr = 1; markDirty(); json(res, 200, { pass: passPub(id, x), wallet: wallet(x) }); return; }
    if (p === '/api/pass/claim') { const ps = passOf(id, x), L = passLv(ps), T = passTable(ps.s), got = [];
      for (let lv = 1; lv <= L; lv++) { if (d.lv && (d.lv | 0) !== lv) continue;
        if (!ps.f.includes(lv)) { ps.f.push(lv); giveRw(x, T[lv - 1][0], got); }
        if (ps.pr && !ps.p.includes(lv)) { ps.p.push(lv); giveRw(x, T[lv - 1][1], got); } }
      const ev = []; checkAch(x, ev); markDirty(); json(res, 200, { got, ev, pass: passPub(id, x), wallet: wallet(x) }); return; }
    if (p === '/api/skin/boost') { const s = x.eq && x.eq.s; if (!s || !/^sk_/.test(s) || s === 'sk_photo') { json(res, 400, { error: 'skin', msg: '진화시킬 스킨을 먼저 장착해요' }); return; }
      if ((x.sd || 0) < 10) { json(res, 400, { error: 'sd', msg: '별가루가 10개 있어야 해요' }); return; } if (!isAdmin(id)) x.sd -= 10; skxAdd(x, 150); markDirty(); json(res, 200, { wallet: wallet(x) }); return; }
    // 관리자: 내 경쟁전 티어 · 포인트 바꾸기
    if (p === '/api/comp/setrank') { if (!isAdmin(id)) { json(res, 403, { error: 'admin' }); return; }
      const r = rankOf(x), t = Math.max(0, Math.min(7, d.t | 0)), mx = t >= 7 ? 99999 : TIERS[t].need - 1; r.t = t; r.p = Math.max(0, Math.min(mx, d.p | 0)); if (t === 7 && !r.pt7) r.pt7 = Date.now(); r.best = Math.max(r.best || 0, t); x.cm = null; markDirty();
      json(res, 200, { rank: rankPub(x), throne: throneOf(id, x) }); return; }
    if (p === '/api/comp/start') { const r = rankOf(x);
      // 버튼을 두 번 눌러도 경쟁전이 두 개 생기지 않게: 5초 안에 다시 오면 같은 경쟁전을 돌려줘요
      if (x.cm && Date.now() - x.cm.t0 < 5000) { json(res, 200, { mid: x.cm.mid, games: x.cm.games, T: x.cm.T, promo: x.cm.promo, rank: rankPub(x), lim: JUMP_LIM[x.cm.T] }); return; }
      // 끝내지 않은 경쟁전이 남아 있으면, 가지고 있던 결과로 마무리해요 (못 한 게임은 진 걸로)
      if (x.cm && !d.abandon && !(d.prev && d.prev.mid === x.cm.mid)) { json(res, 200, { mid: x.cm.mid, games: x.cm.games, T: x.cm.T, promo: x.cm.promo, rank: rankPub(x), lim: JUMP_LIM[x.cm.T], resume: true }); return; }
      let prev = null; if (x.cm) { const pr = d.prev && d.prev.mid === x.cm.mid && Array.isArray(d.prev.res) ? d.prev.res : []; prev = compSettle(x, x.cm, pr, id); x.cmLast = { mid: x.cm.mid, out: prev }; x.cm = null; }
      const r2 = rankOf(x), pool = [...COMP_GAMES], games = [];
      for (let i = 0; i < 2; i++) games.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
      // 승급전: 이번 판 두 게임을 다 잘하면 바로 다음 랭크로 올라가는 판 (봇이 매우 강해져요)
      const promo = r2.t < 7 && r2.p + 2 * TIERS[r2.t].G >= TIERS[r2.t].need;
      x.cm = { mid: crypto.randomBytes(6).toString('hex'), games, T: r2.t, t0: Date.now(), promo }; markDirty();
      json(res, 200, { mid: x.cm.mid, games, T: r2.t, promo, prev, rank: rankPub(x), lim: JUMP_LIM[r2.t] }); return; }
    if (p === '/api/comp/end') { const mid = String(d.mid || '');
      // 같은 결과를 다시 보내도 (응답이 끊겼을 때) 한 번만 저장하고 같은 결과를 돌려줘요
      if (x.cmLast && x.cmLast.mid === mid) { json(res, 200, { ...x.cmLast.out, again: 1, rank: rankPub(x), wallet: wallet(x) }); return; }
      const cm = x.cm; if (!cm || cm.mid !== mid) { json(res, 400, { error: 'match' }); return; }
      const out = compSettle(x, cm, Array.isArray(d.res) ? d.res : [], id); x.cmLast = { mid, out }; x.cm = null; markDirty();
      json(res, 200, { ...out, rank: rankPub(x), wallet: wallet(x) }); return; }
    if (p === '/api/photo/set') { const img = String(d.img || ''); if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 60000) { json(res, 400, { error: 'img' }); return; }
      const free = !x.photo; // 처음 만드는 사진은 무료
      if (!free && !isAdmin(id) && (x.coins || 0) < 1000) { json(res, 400, { error: 'coins', wallet: wallet(x) }); return; }
      if (!free && !isAdmin(id)) x.coins -= 1000; const k = crypto.randomBytes(5).toString('hex'); x.photo = { k, img }; x.own = x.own || ['basic']; if (!x.own.includes('sk_photo')) x.own.push('sk_photo');
      x.eq = Object.assign({ k: 'basic', p: '', s: '' }, x.eq || {}); x.eq.s = 'sk_photo'; const ev = []; checkAch(x, ev); markDirty(); json(res, 200, { wallet: wallet(x), ev }); return; }
    if (p === '/api/chpw') { json(res, 403, { error: 'admin' }); return; }
    if (p === '/api/chpw_old') { const pw = String(d.pw || ''); if (pw.length < 4 || pw.length > 40) { json(res, 400, { error: 'pw' }); return; }
      const salt = crypto.randomBytes(16).toString('hex'); x.salt = salt; x.hash = hashPw(pw, salt); x.pwTemp = 0; markDirty(); json(res, 200, pub(id, x)); return; }
    if (p === '/api/tut') { if (!x.tut) { x.tut = 1; markDirty(); } json(res, 200, { ok: 1 }); return; }
    if (p === '/api/me') { x.lastSeen = Date.now(); json(res, 200, profile(id, x, true)); return; }
    if (p === '/api/quest/claim') { const q = quests(id, x), k = d.k | 0, ev = [];
      if (d.all) { if (q.all || !q.c.every(Boolean)) { json(res, 400, { error: 'not' }); return; } q.all = 1; x.coins = Math.min(1e7, (x.coins || 0) + 100); addXp(x, 50, ev); sdAdd(x, 5, false); ev.push({ k: 'sd', v: 5 }); ev.unshift({ k: 'qall', c: 100 }); }
      else { if (k < 0 || k > 2 || q.c[k] || q.p[k] < QPOOL[q.i[k]].n) { json(res, 400, { error: 'not' }); return; } q.c[k] = 1; const c = QPOOL[q.i[k]].c; x.coins = Math.min(1e7, (x.coins || 0) + c); ST(x).quest++; addXp(x, 30, ev); ev.unshift({ k: 'quest', c }); }
      checkAch(x, ev); markDirty(); json(res, 200, { ev, me: profile(id, x) }); return; }
    if (p === '/api/title') { const t = String(d.t || ''); if (t && !titles(id, x).some(a => a.id === t)) { json(res, 400, { error: 'not' }); return; } x.title = t; markDirty(); json(res, 200, { me: profile(id, x) }); return; }
    // ---- 친구: 신청 · 수락 · 거절 · 삭제 · 목록 (음성 채팅은 친구끼리만) ----
    if (p === '/api/friend/list') { json(res, 200, frList(id, x)); return; }
    if (p === '/api/friend/req') { const nick = cleanStr(d.to, 12).trim(); const t = Object.entries(DB.users).find(([, v]) => v.nick === nick);
      if (!t) { json(res, 404, { error: 'nouser' }); return; } const [tid, v] = t; if (tid === id) { json(res, 400, { error: 'self' }); return; }
      x.fr = x.fr || []; x.frq = x.frq || []; v.fr = v.fr || []; v.frq = v.frq || [];
      if (x.fr.includes(tid)) { json(res, 400, { error: 'already' }); return; }
      if (x.fr.length >= FR_MAX || v.fr.length >= FR_MAX) { json(res, 400, { error: 'full' }); return; }
      if (x.frq.includes(tid)) { frLink(id, x, tid, v); markDirty(); frPing(tid); json(res, 200, { ok: true, linked: true, ...frList(id, x) }); return; } // 서로 신청하면 바로 친구
      if (!v.frq.includes(id)) { if (v.frq.length >= FR_MAX) { json(res, 400, { error: 'busy' }); return; } v.frq.push(id); markDirty(); frPing(tid); }
      json(res, 200, { ok: true, sent: true, ...frList(id, x) }); return; }
    if (p === '/api/friend/ok' || p === '/api/friend/no') { const fid = idOfNick(d.from), v = DB.users[fid]; x.frq = (x.frq || []).filter(k => k !== fid);
      if (p === '/api/friend/ok') { if (!v) { markDirty(); json(res, 404, { error: 'nouser' }); return; } v.fr = v.fr || []; x.fr = x.fr || []; if (x.fr.length >= FR_MAX || v.fr.length >= FR_MAX) { markDirty(); json(res, 400, { error: 'full' }); return; } frLink(id, x, fid, v); frPing(fid); }
      markDirty(); json(res, 200, { ok: true, ...frList(id, x) }); return; }
    if (p === '/api/friend/del') { const fid = idOfNick(d.nick), v = DB.users[fid]; x.fr = (x.fr || []).filter(k => k !== fid); if (v) { v.fr = (v.fr || []).filter(k => k !== id); frPing(fid); } markDirty(); json(res, 200, { ok: true, ...frList(id, x) }); return; }
    if (p === '/api/gift') { const nick = cleanStr(d.to, 12).trim(); const t = Object.entries(DB.users).find(([, v]) => v.nick === nick);
      if (!t) { json(res, 404, { error: 'nouser' }); return; } if (t[0] === id) { json(res, 400, { error: 'self' }); return; } const v = t[1], day = kstDay(); x.gd = x.gd && x.gd.d === day ? x.gd : { d: day, n: 0 };
      const msg = cleanStr(d.msg, 40).trim(); let ok = null;
      if (d.coins != null) { const n = Math.floor(+d.coins); if (!(n >= 10 && n <= 1000)) { json(res, 400, { error: 'amount' }); return; } if (x.gd.n + n > 3000) { json(res, 400, { error: 'daily' }); return; } if ((x.coins || 0) < n) { json(res, 400, { error: 'coins' }); return; }
        x.coins -= n; x.gd.n += n; v.coins = Math.min(1e7, (v.coins || 0) + n); ok = { k: 'coins', v: n }; }
      else { const it = String(d.item || ''); if (!(it in ITEMS) || ITEMS[it] <= 0 || ITEMS[it] >= 1e9 || /^(sk|tr)_/.test(it) || KART_IDS.includes(it) && it === 'basic') { json(res, 400, { error: 'item' }); return; }
        if ((v.own || []).includes(it)) { json(res, 400, { error: 'has' }); return; } if ((x.coins || 0) < ITEMS[it]) { json(res, 400, { error: 'coins' }); return; }
        x.coins -= ITEMS[it]; v.own = v.own || ['basic']; v.own.push(it); ok = { k: 'item', v: it }; }
      inbox(v, { f: x.nick, ...ok, m: msg }); const ev = []; ST(x).gift++; qAdd(id, x, 'gift', 1); checkAch(x, ev); checkAch(v, null); markDirty(); sysAll({ k: 'inbox', to: v.nick });
      json(res, 200, { ok: true, ev, wallet: wallet(x) }); return; }
    if (p === '/api/event/pick') { const e = EV.cur, now = Date.now(); if (!e || e.k !== 'rain' || now < e.st - 500 || now > e.end + 3000) { json(res, 400, { error: 'none' }); return; }
      const i = d.i | 0; if (i < 0 || i >= e.n || EV.taken.has(i)) { json(res, 409, { error: 'taken' }); return; } const got = EV.picks.get(id) || 0; if (got >= RAIN_CAP) { json(res, 400, { error: 'cap' }); return; }
      EV.taken.add(i); EV.picks.set(id, got + 1); const c = RAIN_COIN * ((DB.sys.dbl || 0) > now ? 2 : 1); x.coins = Math.min(1e7, (x.coins || 0) + c); markDirty(); sysAll({ k: 'take', i, nick: x.nick });
      json(res, 200, { ok: true, c, got: got + 1, cap: RAIN_CAP, wallet: wallet(x) }); return; }
    if (p === '/api/event/gold') { const e = EV.cur; if (!e || e.k !== 'gold' || Date.now() < e.st) { json(res, 400, { error: 'none' }); return; }
      endEvent(true); x.coins = Math.min(1e7, (x.coins || 0) + GOLD_COIN); markDirty(); sysAll({ k: 'gold', nick: x.nick, c: GOLD_COIN }); json(res, 200, { ok: true, c: GOLD_COIN, wallet: wallet(x) }); return; }
    if (p === '/api/admin') { if (!isAdmin(id)) { json(res, 403, { error: '관리자만 쓸 수 있어요' }); return; } adminCmd(id, x, d, res); return; }
    if (p === '/api/ghost/save') { const k = String(d.k || ''), t = +d.t, pts = d.p;
      if (!/^[a-z0-9_]{1,40}$/.test(k) || !(t > 3 && t < 3600) || !Array.isArray(pts) || pts.length < 6 || pts.length > 40000 || !pts.every(q => Array.isArray(q) && q.length === 3 && q.every(Number.isFinite))) { json(res, 400, { error: 'bad' }); return; }
      x.gh = x.gh || {}; const old = x.gh[k]; if (old && old.t <= t) { json(res, 200, { ok: false, t: old.t }); return; }
      x.gh[k] = { t: Math.round(t * 1000) / 1000, p: pts.map(q => q.map(v => Math.round(v))), kt: cleanStr(d.kt, 20), dc: (() => { try { const z = JSON.stringify(d.dc || null); return z.length <= 300 ? JSON.parse(z) : null; } catch (e) { return null; } })(), at: Date.now() };
      const ks = Object.keys(x.gh); if (ks.length > 30) { ks.sort((a, b) => x.gh[a].at - x.gh[b].at); for (const z of ks.slice(0, ks.length - 30)) delete x.gh[z]; }
      markDirty(); json(res, 200, { ok: true, t: x.gh[k].t }); return; }
    if (p === '/api/ghost/times') { const o = {}; for (const [k, v] of Object.entries(x.gh || {})) o[k] = v.t; json(res, 200, o); return; }
    if (p === '/api/ghost/top') { const k = String(d.k || ''); const L = []; for (const [uid, v] of Object.entries(DB.users)) { const g = v.gh && v.gh[k]; if (g) L.push({ nick: v.nick || '모찌', t: g.t, me: uid === id }); } L.sort((a, b) => a.t - b.t); json(res, 200, L.slice(0, 20)); return; }
    if (p === '/api/ghost/of') { const k = String(d.k || ''), nick = cleanStr(d.nick, 12).trim(); const t = Object.values(DB.users).find(v => v.nick === nick); if (!t) { json(res, 404, { error: 'nouser' }); return; } const g = t.gh && t.gh[k]; if (!g) { json(res, 404, { error: 'noghost' }); return; } json(res, 200, { nick: t.nick, t: g.t, p: g.p, k: g.kt, d: g.dc }); return; }
    if (p === '/api/ghost/get') { const g = (x.gh || {})[String(d.k || '')]; json(res, 200, g ? { t: g.t, p: g.p, k: g.kt, d: g.dc } : null); return; }
    if (p === '/api/my') { const out = {}; for (const g in GAMES) if ((DB.rec[g] || {})[id]) out[g] = DB.rec[g][id]; if (x.recDel) { out._del = {}; for (const [g, z] of Object.entries(x.recDel)) out._del[g] = z.t; } json(res, 200, out); return; }
    json(res, 404, { error: 'no' });
  }, p === '/api/world/save' ? 2000000 : p === '/api/ghost/save' ? 900000 : p === '/api/photo/set' ? 64000 : 4000);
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
    const data = String(d.data || ''); if (data.length > 1900000) { json(res, 413, { error: 'big' }); return; }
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

// 게임 파일을 한 번 압축해서 기억해 둬요 (처음 여는 속도가 빨라져요)
const FCACHE = new Map();
function loadFile(f) { const fp = path.join(ROOT, f); let st; try { st = fs.statSync(fp); } catch (e) { return null; }
  const c = FCACHE.get(f); if (c && c.mtime === st.mtimeMs) return c;
  const data = fs.readFileSync(fp), etag = '"' + crypto.createHash('sha1').update(data).digest('base64').slice(0, 20) + '"', text = /\.(html|js)$/.test(f);
  const e = { mtime: st.mtimeMs, data, etag, br: text ? zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }) : null, gz: text ? zlib.gzipSync(data, { level: 9 }) : null };
  FCACHE.set(f, e); return e; }
function sendFile(req, res, f) { const e = loadFile(f); if (!e) { res.writeHead(404); res.end('not found'); return; }
  cors(res); const h = { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': f.endsWith('.html') ? 'no-cache' : 'public, max-age=86400', ETag: e.etag, Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === e.etag) { res.writeHead(304, h); res.end(); return; }
  const ae = String(req.headers['accept-encoding'] || ''); let body = e.data;
  if (e.br && /\bbr\b/.test(ae)) { h['Content-Encoding'] = 'br'; body = e.br; } else if (e.gz && /\bgzip\b/.test(ae)) { h['Content-Encoding'] = 'gzip'; body = e.gz; }
  h['Content-Length'] = body.length; res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body); }
for (const f of FILES) setTimeout(() => { try { loadFile(f); } catch (e) {} }, 100);
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }
  if (p === '/health') { json(res, 200, { ok: true, rooms: rooms.size, conns: conns.size }); return; }
  if (p === '/api/ver') { const e = loadFile('index.html'), m = e && /window\.__build="(\w+)"/.exec(e.data.slice(0, 200000).toString()); res.setHeader('Cache-Control', 'no-store'); json(res, 200, { v: m ? m[1] : '' }); return; }
  if (p.startsWith('/api/')) { api(req, res, p, u); return; }
  // 게임 파일
  let f = p === '/' ? 'index.html' : p.slice(1);
  if (!f.includes('.') && /^[\w/-]{1,40}$/.test(f)) f = 'index.html'; // /1 같은 주소도 게임으로 열기
  if (!FILES.has(f)) { res.writeHead(404); res.end('not found'); return; }
  sendFile(req, res, f);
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

// ---- 친구 · 음성 채팅 (서버가 친구에게만 목소리를 전달해요: 와이파이가 달라도 돼요) ----
const FR_MAX = 30, UC = new Map(); // 아이디 → 로그인한 연결들
function frLink(a, x, b, v) { x.fr = x.fr || []; v.fr = v.fr || []; if (!x.fr.includes(b)) x.fr.push(b); if (!v.fr.includes(a)) v.fr.push(a); x.frq = (x.frq || []).filter(k => k !== b); v.frq = (v.frq || []).filter(k => k !== a); }
const ucOn = id => { const s = UC.get(id); return !!(s && s.size); }, ucVo = id => { const s = UC.get(id); return !!(s && [...s].some(c => c.von)); };
function frList(id, x) { const fr = (x.fr || []).filter(k => DB.users[k]).map(k => ({ n: DB.users[k].nick, on: ucOn(k), v: ucVo(k) }));
  const rq = (x.frq || []).filter(k => DB.users[k]).map(k => ({ n: DB.users[k].nick })); return { fr, rq }; }
const idOfNick = n => { n = cleanStr(n, 12).trim(); if (!n) return ''; const t = Object.entries(DB.users).find(([, v]) => v.nick === n); return t ? t[0] : ''; };
function frPing(id) { const s = UC.get(id); if (s) for (const c of s) send(c, { t: 'fr' }); }
function frNotify(id) { const u = DB.users[id]; if (u) for (const k of u.fr || []) frPing(k); }
function vOnMsg(c, m) {
  if (m.t === 'va') { const id = normId(m.id), u = DB.users[id]; if (!u || !eqHex(String(m.key || ''), u.hash)) { send(c, { t: 'va', ok: 0 }); return true; }
    if (c.uid && c.uid !== id) { const s = UC.get(c.uid); if (s) s.delete(c); } c.uid = id; if (!UC.has(id)) UC.set(id, new Set()); UC.get(id).add(c); send(c, { t: 'va', ok: 1 }); frNotify(id); return true; }
  if (!c.uid) return m.t === 'von' || m.t === 'vd' || m.t === 've';
  if (m.t === 'von') { c.von = !!m.on; frNotify(c.uid); return true; }
  if (m.t === 'vd' || m.t === 've') { const u = DB.users[c.uid]; if (!u || !c.von) return true;
    if (m.t === 'vd') { const d = typeof m.d === 'string' ? m.d : ''; if (!d || d.length > 6000 || !/^[A-Za-z0-9+/=]+$/.test(d)) return true;
      const now = Date.now(); c.vb = c.vb || { t: now, n: 0 }; if (now - c.vb.t > 1000) c.vb = { t: now, n: 0 }; c.vb.n += d.length; if (c.vb.n > 64000) return true; } // 1초에 너무 많이 보내면 버려요
    const out = { t: m.t, n: u.nick, q: m.q | 0 }; if (m.t === 'vd') out.d = m.d;
    const kick = m.t === 'vd' && (!c.vkT || Date.now() - c.vkT > 15000); if (kick) c.vkT = Date.now();
    for (const k of u.fr || []) { const v = DB.users[k]; if (!v || !(v.fr || []).includes(c.uid)) continue; const s = UC.get(k); if (s) for (const o of s) { if (o === c) continue; if (o.von) send(o, out); else if (kick) send(o, { t: 'vk', n: u.nick }); } }
    return true; }
  return false; }
function onMsg(c, txt) {
  if (txt.length > MAX_MSG) return;
  let m; try { m = JSON.parse(txt); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  if (typeof m.t === 'string' && m.t[0] === 'v' && vOnMsg(c, m)) return;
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
  setTimeout(() => send(c, { t: 'sys', ...sysState() }), 50);
  const close = () => {
    if (!c.alive) return; c.alive = false; conns.delete(c);
    for (const rid of [...c.rooms.keys()]) leaveRoom(c, rid);
    if (c.uid) { const s = UC.get(c.uid); if (s) { s.delete(c); if (!s.size) UC.delete(c.uid); } frNotify(c.uid); }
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
setTimeout(() => { try { resetAll(); } catch (e) {} }, 1500);
// Render 무료 서버는 15분 동안 아무도 안 오면 잠들어요. 10분마다 스스로 주소를 불러서 깨워 둬요.
// (끄려면 Render 환경 변수 KEEP_AWAKE=0)
const SELF_URL = process.env.RENDER_EXTERNAL_URL || '';
if (SELF_URL && process.env.KEEP_AWAKE !== '0' && typeof fetch === 'function') {
  setInterval(() => { fetch(SELF_URL.replace(/\/+$/, '') + '/health').catch(() => {}); }, 10 * 60 * 1000);
  console.log('깨워 두기 켜짐: ' + SELF_URL);
}
