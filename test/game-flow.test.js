'use strict';

// Test d'intégration : vrai serveur, 4 vrais clients Socket.io, une partie jouée jusqu'au bout.
// Vérifie le contrat API, qu'aucun camp ni ordre de câbles ne fuite, et le classement.
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/server');
const { createLogger } = require('../src/observability');

const logs = [];
const logger = createLogger({ level: 'info', out: { write: (line) => logs.push(JSON.parse(line)) } });

function seeded(seed) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function client(url) {
  const c = connect(url, { transports: ['websocket'], forceNew: true });
  c.states = [];
  c.on('state', (s) => c.states.push(s));
  return c;
}
const call = (c, event, data = {}) => new Promise((resolve) => c.emit(event, data, resolve));
const last = (c) => c.states.at(-1);
function waitFor(c, predicate, label, ms = 4000) {
  return new Promise((resolve, reject) => {
    const check = () => { const s = last(c); if (s && predicate(s)) { clearInterval(t); clearTimeout(l); resolve(s); } };
    const t = setInterval(check, 5);
    const l = setTimeout(() => { clearInterval(t); reject(new Error(`timeout: ${label}`)); }, ms);
    check();
  });
}

test('une partie complète à 4 joueurs', async (t) => {
  const { server, close, service } = createApp({ logger, rng: seeded(3) });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const clients = [client(url), client(url), client(url), client(url)];
  t.after(async () => { for (const x of clients) x.close(); await close(); });
  const [a, b] = clients;

  const created = await call(a, 'room:create', { name: 'Alice' });
  const code = created.code;
  const byId = { [created.playerId]: a };
  assert.equal((await call(a, 'game:start')).error.code, 'NOT_ENOUGH_PLAYERS');
  for (const [x, name] of [[clients[1], 'Bob'], [clients[2], 'Chloé'], [clients[3], 'Dan']]) {
    const r = await call(x, 'room:join', { code, name });
    byId[r.playerId] = x;
  }
  assert.equal((await call(b, 'game:start')).error.code, 'NOT_HOST');
  assert.equal((await call(a, 'game:start')).ok, true);

  const first = await waitFor(b, (s) => s.game, 'partie');
  assert.ok(['demineur', 'saboteur'].includes(first.game.me.role));
  assert.equal(first.game.me.contents.safe + first.game.me.contents.defuse + (first.game.me.contents.bomb ? 1 : 0), 5);
  assert.equal((await call(b, 'game:announce', { announce: { defuse: 1, bomb: false } })).ok, true);
  assert.equal((await call(b, 'game:announce', { announce: { defuse: 9, bomb: false } })).error.code, 'INVALID_INPUT');

  // On joue en coupant toujours le premier câble du joueur suivant.
  const room = service.getRoom(code);
  for (let guard = 0; guard < 40 && room.game.status === 'playing'; guard++) {
    const g = room.game;
    const x = byId[g.cutter];
    const target = g.players.find((p) => p !== g.cutter && g.hands[p].length > 0);
    const r = await call(x, 'game:cut', { target, index: 0 });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const end = await waitFor(a, (s) => s.game.status !== 'playing', 'fin');
  assert.ok(['demineurs', 'saboteurs'].includes(end.game.status));
  assert.ok(end.game.roles, 'les camps sont révélés à la fin');
  assert.equal(Object.values(end.scores).reduce((n, s) => n + s.games, 0), 4);
  assert.equal(end.record[end.game.status], 1);

  // Avant la fin, personne n'a reçu le camp d'un autre ni le contenu d'une rangée adverse
  for (const x of clients) for (const s of x.states) {
    if (!s.game || s.game.status !== 'playing') continue;
    assert.equal(s.game.roles, null);
    for (const h of s.game.hands) assert.deepEqual(Object.keys(h).sort(), ['count', 'id']);
  }

  assert.equal((await call(a, 'game:reset')).ok, true);
  await waitFor(b, (s) => s.phase === 'lobby', 'salon');
  assert.equal((await call(b, 'scores:reset')).error.code, 'NOT_HOST');
  assert.deepEqual(logs.filter((l) => l.level === 'error'), []);
});
