// 모찌 미니게임 서버 (Render용) — 외부 패키지 없이 Node만으로 돌아가요.
// 하는 일: 게임 파일(index.html, plaza.webp) 보내기 + 웹소켓으로 방/위치 공유 + 간단한 계정 목록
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
const ACC_FILE = path.join(__dirname, 'accounts.json');

// ---------------- 계정 (닉네임 목록) ----------------
let accounts = {};
try { accounts = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')) || {}; } catch (e) {}
let accDirty = false;
setInterval(() => { if (!accDirty) return; accDirty = false; fs.writeFile(ACC_FILE, JSON.stringify(accounts), () => {}); }, 10000);
const cleanStr = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').slice(0, n);
const okId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{6,40}$/.test(s);

// ---------------- 파일 보내기 ----------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.js': 'text/javascript' };
const FILES = new Set(['index.html', 'plaza.webp', 'race.webp']);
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
  // 계정 API
  if (p.startsWith('/api/accounts')) {
    const id = p.slice('/api/accounts/'.length);
    if (req.method === 'GET' && p === '/api/accounts') {
      let list = Object.entries(accounts).map(([id, a]) => ({ id, ...a }));
      const nick = u.searchParams.get('nick');
      if (nick) list = list.filter(a => a.nick === nick);
      else list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      json(res, 200, list.slice(0, Math.min(50, +u.searchParams.get('limit') || 30)));
      return;
    }
    if (!okId(id)) { json(res, 400, { error: 'bad id' }); return; }
    if (req.method === 'GET') { json(res, 200, accounts[id] || null); return; }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
      req.on('end', () => {
        try {
          const d = JSON.parse(body || '{}');
          const nick = cleanStr(d.nick, 10).trim();
          if (nick.length < 1) { json(res, 400, { error: 'nick' }); return; }
          const taken = Object.entries(accounts).some(([k, a]) => k !== id && a.nick === nick);
          if (taken) { json(res, 409, { error: 'taken' }); return; }
          if (!accounts[id] && Object.keys(accounts).length > 20000) { json(res, 503, { error: 'full' }); return; }
          accounts[id] = { nick, created: +d.created || Date.now(), lastSeen: Date.now() };
          accDirty = true; json(res, 200, accounts[id]);
        } catch (e) { json(res, 400, { error: 'json' }); }
      });
      return;
    }
  }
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
