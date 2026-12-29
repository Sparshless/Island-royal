// Island Royale server: serves index.html and runs private rooms (2 to 8 players)
const crypto = require('crypto');
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const page = path.join(__dirname, 'index.html');

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const extra = { '/manifest.json': 'application/manifest+json', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png' };
  if (Object.hasOwn(extra, url)) {
    res.writeHead(200, { 'Content-Type': extra[url] });
    return fs.createReadStream(path.join(__dirname, url.slice(1))).pipe(res);
  }
  if (url === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return fs.createReadStream(path.join(__dirname, 'sw.js')).pipe(res);
  }
  if (url !== '/' && url !== '/index.html') { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(page).pipe(res);
});

const wss = new WebSocketServer({ server, maxPayload: 1024 });
const rooms = new Map();
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const clean = n => String(n || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 12) || 'Player';

function update(room) {
  const players = room.players.map((p, i) => ({ name: p.name, skin: p.skin, ready: p.ready, host: i === 0 }));
  room.players.forEach((p, i) => send(p, { t: 'room', code: room.code, players, you: i }));
}
// map geometry, copied from the game
const houses=[[18,-14],[-28,-30],[34,30],[-22,26],[2,-52],[-55,14],[62,-66,2],[80,-66],[62,-42],[80,-42,2],[-105,30],[20,80,2],[-30,-95]];
const places=[[-35,70,'BASE'],[72,58,'FARM'],[128,20,'DOCKS'],[71,-54,'TOWN']];
function height(x,z){
  let h=Math.sin(x*.045)*2.2+Math.cos(z*.06)*1.8+Math.sin((x+z)*.11)*.6;
  for(const[a,b]of houses){const d=Math.hypot(x-a,z-b);if(d<14){const t=Math.min(1,(14-d)/7);h*=1-t}}
  for(const[a,b]of[places[0],places[1]]){const d=Math.hypot(x-a,z-b);if(d<23)h*=1-Math.min(1,(23-d)/7)}
  if(x>108&&Math.abs(z-20)<30){const t=Math.min(1,(x-108)/14)*Math.min(1,(30-Math.abs(z-20))/8);h=h*(1-t)-5.5*t}
  const rv=Math.abs(x+75);if(rv<14)h*=Math.max(0,(rv-8)/6);if(rv<8)h=-6*Math.min(1,(8-rv)/3);
  const r=Math.hypot(x,z);if(r>130)h-=(r-130)*.35;
  return h}
const HOUSES = houses.map(([x, z, n = 1]) => {
  const y = height(x, z), boxes = [];
  for (let f = 0; f < n; f++) {
    const u = y + f * 3.2, t = u + 3.2;
    boxes.push([x-4.5, x+4.5, u, t, z-4.15, z-3.85], [x-4.65, x-4.35, u, t, z-4, z+4], [x+4.35, x+4.65, u, t, z-4, z+4],
      [x-4.5, x-1.2, u, t, z+3.85, z+4.15], [x+1.2, x+4.5, u, t, z+3.85, z+4.15]);
  }
  const top = y + (n - 1) * 3.2;
  boxes.push([x-4.9, x+4.9, top+3.16, top+3.34, z-4.4, z+4.4], [x-1.2, x+1.2, y+2.5, y+3.2, z+3.85, z+4.15]);
  if (n === 2) boxes.push([x-2.7, x+4.4, y+3.1, y+3.3, z-3.9, z+3.9]);
  return { boxes, door: [x-1.2, x+1.2, y, y+2.5, z+3.85, z+4.15] };
});
function crosses(a, b, [x1, x2, y1, y2, z1, z2]) {
  let lo = 0, hi = 1;
  for (const [o, e, min, max] of [[a[0], b[0], x1, x2], [a[1], b[1], y1, y2], [a[2], b[2], z1, z2]]) {
    const d = e - o;
    if (Math.abs(d) < 1e-9) { if (o < min || o > max) return false; continue; }
    let p = (min - o) / d, q = (max - o) / d;
    if (p > q) [p, q] = [q, p];
    lo = Math.max(lo, p); hi = Math.min(hi, q);
    if (lo > hi) return false;
  }
  return true;
}
const clear = (room, a, b) => !HOUSES.some((h, i) => h.boxes.some(x => crosses(a, b, x)) || (!room.open.has(i) && crosses(a, b, h.door)));
// can the shooter's gun see the head, chest or legs?
function canHit(room, s, v) {
  const gun = [s.d[0], s.d[1] + (s.d[5] & 2 ? .4 : s.d[5] & 1 ? 1.05 : 1.4), s.d[2]];
  const top = v.d[5] & 2 || v.down ? .4 : v.d[5] & 1 ? 1.1 : 1.7;
  return [top, top * .72, top * .4].some(h => clear(room, gun, [v.d[0], v.d[1] + h, v.d[2]]));
}

// guns in the game's order: [seconds between shots, damage, pellets, full-damage distance, range]
const GUNS = [[.1,25,1,50,160],[.25,34,1,18,60],[.9,15,8,10,30],[1.3,80,1,120,300],[.07,19,1,16,55],[.35,48,1,80,220]];
const all = (room, msg) => room.players.forEach(p => send(p, msg));
const alive = room => room.all.filter(p => p.hp > 0);
const onGround = p => p.hp > 0 && p.d && p.d[4] === 3;
const dist = (a, x, y, z) => Math.hypot(a.d[0] - x, a.d[1] - y, a.d[2] - z);
function checkWin(room) {
  const left = alive(room), teams = new Set(left.map(p => p.team));
  if (!room.started || teams.size > 1) return;
  room.started = false;
  if (left[0]) all(room, { t: 'win', team: left[0].team, name: left.map(p => p.name).join(', ') });
  room.players.forEach(p => (p.ready = false));
}
function damage(room, victim, by, amount, head) {
  victim.hp = Math.max(0, victim.hp - Math.round(amount));
  if (!victim.hp && !victim.down && room.all.some(p => p !== victim && p.team === victim.team && standing(p))) knock(room, victim, true);
  send(victim, { t: 'hp', hp: victim.hp, x: by.d[0], z: by.d[2] });
  if (by !== victim) send(by, { t: 'hit', id: victim.id, hp: victim.hp, dmg: Math.round(amount), head });
  if (!victim.hp) die(room, victim, by.name, by.id);
}
const standing = p => p.hp > 0 && !p.down;
function knock(room, p, on) {
  p.down = on; p.hp = on ? 100 : 30; p.reviver = null; p.progress = 0;
  all(room, { t: 'down', id: p.id, on, hp: p.hp });
  if (on && room.driver === p.id) { room.driver = -1; all(room, { t: 'driver', id: -1 }); }
}
function die(room, v, by, byId) {
  v.hp = 0; v.down = false;
  all(room, { t: 'kill', id: v.id, victim: v.name, by, byId, rank: alive(room).length + 1, alive: alive(room).length });
  // a team with nobody standing is out
  const team = room.all.filter(p => p.team === v.team);
  if (!team.some(standing)) team.filter(p => p.hp > 0).forEach(p => { send(p, { t: 'hp', hp: 0 }); die(room, p, by, byId); });
  checkWin(room);
}
function reviveTick() {
  rooms.forEach(room => room.started && room.all.forEach(p => {
    if (!room.started || !p.down || !(p.hp > 0)) return;
    const r = p.reviver;
    if (r && standing(r) && room.all.includes(r) && r.d && p.d && dist(r, p.d[0], p.d[1], p.d[2]) < 3.2) {
      p.progress += .5;
      if (p.progress >= 5) return knock(room, p, false);
    } else {
      p.reviver = null; p.progress = 0;
      p.hp = Math.max(0, p.hp - 1.5);
    }
    send(p, { t: 'hp', hp: p.hp });
    if (!p.hp) die(room, p, 'Bleeding', -1);
  }));
}
setInterval(reviveTick, 500);
function combat(ws, m) {
  const room = ws.room, now = Date.now();
  if (!room || !room.started || !standing(ws) || !ws.d) return;
  if (m.t === 'shot') {
    const g = GUNS[m.g];
    if (!g || !onGround(ws) || !Array.isArray(m.hits) || now - ws.lastShot < g[0] * 800) return;
    ws.lastShot = now;
    for (const h of m.hits.slice(0, g[2])) {
      const v = room.all.find(p => p.id === (h && h.id));
      if (!v || v === ws || v.team === ws.team || !onGround(v) || !canHit(room, ws, v)) continue;
      const far = dist(ws, v.d[0], v.d[1], v.d[2]);
      const off = Math.atan2(ws.d[0] - v.d[0], ws.d[2] - v.d[2]) - ws.d[3];
      if (far > g[4] + 3 || (far > 3 && Math.abs(Math.atan2(Math.sin(off), Math.cos(off))) > .7)) continue;
      const drop = far <= g[3] ? 1 : Math.max(.3, 1 - (far - g[3]) / (g[4] - g[3]) * .7);
      damage(room, v, ws, g[1] * (h.head ? 2 : 1) * drop, !!h.head);
    }
  } else if (m.t === 'nade') {
    const at = m.at;
    if (ws.nades <= 0 || !Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite) || dist(ws, ...at) > 45) return;
    ws.nades--;
    room.players.forEach(p => p !== ws && send(p, { t: 'boom', at }));
    // the thrower is hurt last, so their own grenade can still count against others
    [...room.all].sort(p => (p === ws ? 1 : -1)).forEach(v => {
      if (!room.started || !v.d || !(v.hp > 0) || (v !== ws && v.team === ws.team)) return;
      const far = dist(v, ...at);
      if (far < 7 && clear(room, [at[0], at[1] + .3, at[2]], [v.d[0], v.d[1] + 1.1, v.d[2]])) damage(room, v, ws, 90 * (1 - far / 8), false);
    });
  } else if (m.t === 'heal' && ws.meds > 0 && ws.hp < 100 && now - ws.lastHeal > 2500) {
    ws.meds--; ws.lastHeal = now;
    ws.hp = Math.min(100, ws.hp + 60);
    send(ws, { t: 'hp', hp: ws.hp });
  }
}

// shared world: loot, doors, one jeep and the safe zone
function world(ws, m) {
  const room = ws.room;
  if (!room || !room.started || !standing(ws)) return;
  if (m.t === 'take' && Number.isInteger(m.id) && m.id >= 0 && m.id < 500 && !room.taken.has(m.id)) {
    room.taken.add(m.id);
    all(room, { t: 'took', id: m.id, by: ws.id });
  } else if (m.t === 'door' && Number.isInteger(m.i) && m.i >= 0 && m.i < 40) {
    if (m.open) room.open.add(m.i); else room.open.delete(m.i);
    room.players.forEach(p => p !== ws && send(p, { t: 'door', i: m.i, open: !!m.open }));
  } else if (m.t === 'jeep') {
    if (m.on && room.driver === -1) room.driver = ws.id;
    else if (!m.on && room.driver === ws.id) room.driver = -1;
    all(room, { t: 'driver', id: room.driver });
  }
}
function newZone() { return { x: 0, z: 0, r: 190, stage: 0, time: 45, shrinking: false, from: null, to: null }; }
const SIZES = [110, 60, 30, 12, 2];
function zoneTick(room) {
  const q = room.zone;
  if (q.stage < SIZES.length) {
    q.time--;
    if (q.shrinking) {
      const k = 1 - Math.max(0, q.time) / 30;
      for (const a of ['x', 'z', 'r']) q[a] = q.from[a] + (q.to[a] - q.from[a]) * k;
    }
    if (q.time <= 0) {
      if (q.shrinking) { q.shrinking = false; q.stage++; q.time = 25; }
      else {
        const r = SIZES[q.stage], a = Math.random() * 6.283, d = Math.random() * Math.max(0, Math.min(q.r, 110) - r);
        q.from = { x: q.x, z: q.z, r: q.r };
        q.to = { x: q.x + Math.cos(a) * d, z: q.z + Math.sin(a) * d, r };
        q.shrinking = true; q.time = 30;
      }
    }
  }
  all(room, { t: 'zone', x: q.x, z: q.z, r: q.r, stage: q.stage, time: q.time, shrinking: q.shrinking });
  for (const v of room.all) {
    if (!room.started) return;
    if (!onGround(v) || Math.hypot(v.d[0] - q.x, v.d[2] - q.z) <= q.r) continue;
    v.hp = Math.max(0, Math.round(v.hp - 2 - q.stage * 2.5));
    if (!v.hp && !v.down && room.all.some(p => p !== v && p.team === v.team && standing(p))) knock(room, v, true);
    send(v, { t: 'hp', hp: v.hp });
    if (!v.hp) die(room, v, 'Zone', -1);
  }
}
setInterval(() => rooms.forEach(room => room.started && zoneTick(room)), 1000);

// a dropped player keeps their place for 20 seconds
function drop(ws) {
  const room = ws.room;
  if (!room || !room.started || !(ws.hp > 0)) return leave(ws);
  ws.gone = setTimeout(() => leave(ws), 20000);
  all(room, { t: 'away', name: ws.name });
  passBots(room, ws);
}
function passBots(room, from) {
  if (room.botHost !== from) return;
  const next = room.players.find(p => p !== from && p.readyState === 1);
  if (next) { room.botHost = next; send(next, { t: 'botHost' }); }
}
function rejoin(ws, m) {
  const room = rooms.get(String(m.code));
  const old = room && room.started && room.players.find(p => p !== ws && p.token === m.token);
  if (!old) return send(ws, { t: 'error', msg: 'Could not rejoin', fatal: true });
  clearTimeout(old.gone);
  for (const k of ['room', 'name', 'skin', 'ready', 'id', 'team', 'down', 'reviver', 'progress', 'hp', 'nades', 'meds', 'd', 'lastShot', 'lastHeal', 'lastMove', 'token']) ws[k] = old[k];
  old.room = null;
  old.terminate();
  const swap = p => (p === old ? ws : p);
  room.players = room.players.map(swap);
  room.all = room.all.map(swap);
  room.all.forEach(p => (p.reviver = swap(p.reviver)));
  if (room.botHost === old) { room.botHost = ws; send(ws, { t: 'botHost' }); }
  send(ws, { t: 'rejoined', hp: ws.hp, down: ws.down });
}
function leave(ws) {
  const room = ws.room;
  if (!room) return;
  clearTimeout(ws.gone);
  ws.room = null;
  if (room.all) room.all = room.all.filter(p => p !== ws);
  if (room.started && room.bots.length) passBots(room, ws);
  if (room.driver === ws.id) { room.driver = -1; room.players.forEach(p => p !== ws && send(p, { t: 'driver', id: -1 })); }
  if (room.started) room.players.forEach(p => p !== ws && send(p, { t: 'gone', id: ws.id }));
  room.players = room.players.filter(p => p !== ws);
  if (!room.players.length) rooms.delete(room.code); else { checkWin(room); update(room); }
}
function enter(ws, room, m) {
  Object.assign(ws, { room, name: clean(m.name), skin: (m.skin | 0) % 10, ready: false });
  room.players.push(ws);
  update(room);
}

wss.on('connection', ws => {
  ws.alive = true; ws.count = 0;
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {});
  ws.on('close', () => drop(ws));
  ws.on('message', data => {
    if (++ws.count > 60) return ws.terminate(); // spam guard
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping') return send(ws, { t: 'pong', n: +m.n || 0 });
    if (m.t === 'rejoin') return rejoin(ws, m);
    if (m.t === 's') { // movement: relay to the others in a started match
      const d = m.d;
      if (ws.room && ws.room.started && Array.isArray(d) && d.length === 8 && d.every(Number.isFinite))
      {
        // ignore impossible positions and speeds (the plane, falls and the jeep fit inside these)
        const now = Date.now(), old = ws.d;
        if (Math.abs(d[0]) > 200 || Math.abs(d[2]) > 200 || d[1] < -12 || d[1] > 90) return;
        if (old && Math.hypot(d[0] - old[0], d[2] - old[2]) > 45 * (now - ws.lastMove) / 1000 + 8) return;
        ws.d = d; ws.lastMove = now;
        ws.room.players.forEach(p => p !== ws && send(p, { t: 's', id: ws.id, d }));
      }
      return;
    }
    if (m.t === 'shot' || m.t === 'nade' || m.t === 'heal') return combat(ws, m);
    if (m.t === 'take' || m.t === 'door' || m.t === 'jeep') return world(ws, m);
    if (m.t === 'revive' || m.t === 'chat') {
      const room = ws.room;
      if (!room || !room.started || !(ws.hp > 0)) return;
      if (m.t === 'revive') {
        const p = room.all.find(q => q.id === m.id);
        if (p && p !== ws && p.down && p.team === ws.team && standing(ws) && p.reviver !== ws) { p.reviver = ws; p.progress = 0; }
      } else if (Number.isInteger(m.i) && m.i >= 0 && m.i < 6 && Date.now() - (ws.lastChat || 0) > 1500) {
        ws.lastChat = Date.now();
        room.players.forEach(p => (room.size === 1 || p.team === ws.team) && send(p, { t: 'chat', name: ws.name, i: m.i }));
      }
      return;
    }
    if (m.t === 'bs' || m.t === 'bshot') { // only the host drives the bots
      const room = ws.room;
      if (!room || !room.started || room.botHost !== ws) return;
      const bot = id => room.bots.find(b => b.id === id && b.hp > 0);
      if (m.t === 'bs' && Array.isArray(m.list)) {
        for (const e of m.list.slice(0, 8)) {
          if (!Array.isArray(e) || e.length !== 9 || !e.every(Number.isFinite) || !bot(e[0])) continue;
          const b = bot(e[0]), d = e.slice(1);
          b.d = d;
          room.players.forEach(p => p !== ws && send(p, { t: 's', id: b.id, d }));
        }
      } else if (m.t === 'bshot') {
        const b = bot(m.id), v = room.all.find(p => p.id === m.v), now = Date.now();
        if (!b || !v || v.team === b.team || !standing(b) || !onGround(b) || !onGround(v) || now - b.lastShot < 600) return;
        const far = dist(b, v.d[0], v.d[1], v.d[2]);
        if (far > 40 || !canHit(room, b, v)) return;
        b.lastShot = now;
        all(room, { t: 'bfire', id: b.id, v: v.id });
        if (Math.random() < Math.max(.08, .6 - far * .012)) damage(room, v, b, 7 + Math.random() * 7, false);
      }
      return;
    }
    if (m.t === 'create') {
      leave(ws);
      if (rooms.size >= 200) return send(ws, { t: 'error', msg: 'Server is full' });
      let code;
      do code = Array.from({ length: 5 }, () => CHARS[Math.random() * CHARS.length | 0]).join('');
      while (rooms.has(code));
      const room = { code, players: [], started: false };
      rooms.set(code, room);
      enter(ws, room, m);
    } else if (m.t === 'join') {
      const room = rooms.get(String(m.code).toUpperCase());
      if (!room) {
        if ((ws.misses = (ws.misses || 0) + 1) > 8) return ws.terminate(); // stops code guessing
        return send(ws, { t: 'error', msg: 'Room not found' });
      }
      if (room === ws.room) return;
      if (room.started) return send(ws, { t: 'error', msg: 'Match already started' });
      if (room.players.length >= 8) return send(ws, { t: 'error', msg: 'Room is full' });
      leave(ws);
      enter(ws, room, m);
    } else if (m.t === 'ready' && ws.room) {
      ws.ready = !ws.ready;
      update(ws.room);
    } else if (m.t === 'start' && ws.room) {
      const room = ws.room;
      if (room.players[0] !== ws) return send(ws, { t: 'error', msg: 'Only the host can start' });
      const fill = !!m.bots;
      if ((!fill && room.players.length < 2) || !room.players.every(p => p.ready))
        return send(ws, { t: 'error', msg: 'Need 2+ players, all ready' });
      const size = [1, 2, 4].includes(m.size) ? m.size : 1;
      if (!fill && room.players.length <= size) return send(ws, { t: 'error', msg: 'Not enough players for two teams' });
      Object.assign(room, { size, started: true, taken: new Set(), open: new Set(), driver: -1, zone: newZone() });
      room.players.forEach((p, i) => Object.assign(p, { id: i, team: Math.floor(i / size), down: false, reviver: null, hp: 100, nades: 3, meds: 3, d: null, lastShot: 0, lastHeal: 0 }));
      room.bots = [];
      for (let i = room.players.length; fill && i < 8; i++)
        room.bots.push({ bot: true, readyState: 0, id: i, name: 'Bot ' + i, skin: Math.random() * 10 | 0, team: Math.floor(i / size), down: false, reviver: null, hp: 100, nades: 0, meds: 0, d: null, lastShot: 0 });
      room.all = [...room.players, ...room.bots];
      room.botHost = ws;
      room.players.forEach(p => (p.token = crypto.randomUUID()));
      const lane = Math.random() * 60 - 30;
      const players = room.all.map(p => ({ id: p.id, name: p.name, skin: p.skin, team: p.team, bot: !!p.bot }));
      room.players.forEach(p => send(p, { t: 'start', you: p.id, lane, players, token: p.token, code: room.code }));
    } else if (m.t === 'leave') leave(ws);
  });
});

setInterval(() => wss.clients.forEach(ws => (ws.count = 0)), 1000);
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 10000);

server.listen(process.env.PORT || 3000, () => console.log('Island Royale server running'));
