const http = require('http'), fs = require('fs'), crypto = require('crypto');
const { Server } = require('socket.io');
const WORDS = require('./words.json');

const USER = process.env.ADMIN_USER || 'admin';
const PASS = process.env.ADMIN_PASS || crypto.randomBytes(4).toString('hex');
const app = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(__dirname + '/index.html'));
});
const io = new Server(app);

const players = new Map(), banned = new Set();
const set = { rounds: 3, time: 60, pass: 3, penalty: 1, next: 1 };
let phase = 'lobby', turn = null, score, turnNo, rot, timer, cardId = 0;

const team = t => [...players.values()].filter(p => p.team === t && p.on);
const ready = () => team('pink').length >= 2 && team('blue').length >= 2;

function draw() {
  if (set.next > WORDS.length) return null;
  const [word, list] = WORDS[set.next++ - 1].split('|');
  return { id: ++cardId, word, list: list.split(','), open: [] };
}
function prep() {
  clearTimeout(timer);
  if (turnNo >= set.rounds * 2) { phase = 'over'; turn = null; return; }
  const t = turnNo % 2 ? 'blue' : 'pink';
  const mine = team(t), other = team(t === 'pink' ? 'blue' : 'pink');
  phase = 'ready';
  turn = mine.length && other.length ? {
    team: t,
    narrator: mine[rot[t] % mine.length].token,
    watcher: other[crypto.randomInt(other.length)].token,
    pass: set.pass
  } : null;
}
function next() { if (turn) rot[turn.team]++; turnNo++; prep(); send(); }

function view(p) {
  const s = { phase, set, words: WORDS.length, score, turnNo, me: { team: p.team, host: p.host },
    players: [...players.values()].map(x => ({ id: x.id, name: x.name, team: x.team, host: x.host, on: x.on })) };
  if (turn) {
    const role = p.token === turn.narrator ? 'narrator' : p.token === turn.watcher ? 'watcher' : null;
    s.turn = { team: turn.team, role, pass: turn.pass,
      narrator: players.get(turn.narrator)?.name, watcher: players.get(turn.watcher)?.name,
      left: phase === 'turn' ? turn.end - Date.now() : set.time * 1000 };
    if (phase === 'turn') {
      const c = turn.card;
      // Gizlilik burada: yetkisiz oyuncuya kelime hiç gönderilmez
      s.card = role || p.team !== turn.team ? c : { id: c.id, open: c.open.map(i => c.list[i]) };
    }
  }
  return s;
}
function send() {
  for (const p of players.values()) if (p.on) io.to(p.sid).emit('state', view(p));
}
// Görevli takım değiştirir ya da atılırsa turu yeniden kur
function repair() {
  if (!turn) { if (phase === 'ready') prep(); return; }
  const n = players.get(turn.narrator), w = players.get(turn.watcher);
  if (!n || !w || n.team !== turn.team || w.team === turn.team) prep();
}

io.on('connection', socket => {
  let me;
  socket.on('join', (d, reply) => {
    if (typeof reply !== 'function' || !d) return;
    const token = String(d.token), old = players.get(token);
    const host = !!d.user && d.user === USER && d.pass === PASS;
    if (d.user && !host) return reply('Kullanıcı adı ya da şifre yanlış.');
    if (banned.has(token) && !host) return reply('Bu lobiden çıkarıldın.');
    const name = String(d.name || '').trim().slice(0, 16);
    if (!old && !name) return reply('Bir takma ad yaz.');
    const hasHost = [...players.values()].some(p => p.host);
    if (!old && !host && players.size >= (hasHost ? 30 : 29)) return reply('Lobi dolu.');
    me = old || { token, id: crypto.randomUUID(), name, host: false,
      team: team('pink').length <= team('blue').length ? 'pink' : 'blue' };
    Object.assign(me, { sid: socket.id, on: true, host: me.host || host });
    players.set(token, me);
    reply(null);
    if (phase === 'ready' && !turn) prep();
    send();
  });

  socket.on('act', (type, v) => {
    if (!me || players.get(me.token) !== me) return;
    if (type === 'team' && phase === 'lobby' && ['pink', 'blue'].includes(v)) me.team = v;

    if (me.host) {
      const target = [...players.values()].find(p => p.id === v);
      if (type === 'move' && target) { target.team = target.team === 'pink' ? 'blue' : 'pink'; repair(); }
      if (type === 'kick' && target && target !== me) {
        players.delete(target.token); banned.add(target.token);
        io.to(target.sid).emit('kicked'); repair();
      }
      if (type === 'set' && phase === 'lobby' && v) {
        const limits = { rounds: [1, 20], time: [20, 300], pass: [0, 20], penalty: [0, 5], next: [1, WORDS.length + 1] };
        for (const [k, [a, b]] of Object.entries(limits))
          if (Number.isInteger(v[k])) set[k] = Math.min(b, Math.max(a, v[k]));
      }
      if (type === 'begin' && phase === 'lobby' && ready() && set.next <= WORDS.length) {
        score = { pink: 0, blue: 0 }; rot = { pink: 0, blue: 0 }; turnNo = 0; prep();
      }
      if (type === 'skip' && (phase === 'ready' || phase === 'turn')) return next();
      if (type === 'reset') { clearTimeout(timer); phase = 'lobby'; turn = null; }
    }

    const narrator = turn && me.token === turn.narrator;
    const watcher = turn && me.token === turn.watcher;
    if (type === 'go' && phase === 'ready' && narrator) {
      phase = 'turn'; turn.card = draw(); turn.end = Date.now() + set.time * 1000;
      timer = setTimeout(next, set.time * 1000);
    }
    if (phase === 'turn' && v && v.card === turn.card.id && (narrator || watcher)) {
      if (type === 'correct') { score[turn.team]++; turn.card = draw(); }
      else if (type === 'taboo') { score[turn.team] -= set.penalty; turn.card = draw(); }
      else if (type === 'pass' && turn.pass > 0) { turn.pass--; turn.card = draw(); }
      else if (type === 'open' && narrator && turn.card.list[v.i] && !turn.card.open.includes(v.i))
        turn.card.open.push(v.i);
    }
    if (phase === 'turn' && !turn.card) { clearTimeout(timer); phase = 'over'; turn = null; }
    send();
  });

  socket.on('disconnect', () => {
    if (me && me.sid === socket.id) { me.on = false; send(); }
  });
});

app.listen(process.env.PORT || 3000, () => {
  console.log(`Oyun: http://localhost:${process.env.PORT || 3000}  |  Yönetici: /yonetici`);
  console.log(`Yönetici girişi: ${USER} / ${PASS}`);
});
