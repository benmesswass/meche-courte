'use strict';

// Partie publique / matchmaking + statut hub : vrais clients Socket.io contre le vrai serveur.
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/server');
const { createLogger } = require('../src/observability');

const logger = createLogger({ level: 'error' });

async function startApp(t, timing) {
  const ctx = createApp({ logger, timing });
  await new Promise((r) => ctx.server.listen(0, r));
  const url = `http://localhost:${ctx.server.address().port}`;
  const clients = [];
  const client = () => {
    const c = connect(url, { transports: ['websocket'], forceNew: true });
    c.states = [];
    c.on('state', (s) => c.states.push(s));
    clients.push(c);
    return c;
  };
  t.after(async () => { for (const c of clients) c.close(); await ctx.close(); });
  return { ...ctx, url, client };
}
const call = (c, event, data = {}) => new Promise((resolve) => c.emit(event, data, resolve));
const last = (c) => c.states.at(-1);
function waitFor(fn, label, ms = 4000) {
  return new Promise((resolve, reject) => {
    const check = () => { const v = fn(); if (v) { clearInterval(t); clearTimeout(l); resolve(v); } };
    const t = setInterval(check, 5);
    const l = setTimeout(() => { clearInterval(t); reject(new Error(`timeout: ${label}`)); }, ms);
    check();
  });
}
const waitState = (c, pred, label) => waitFor(() => { const s = last(c); return s && pred(s) ? s : null; }, label);

test('deux clients publics tombent dans le même salon, statut hub sans donnée perso', async (t) => {
  const { url, client } = await startApp(t, { publicCountdownMs: 800 });
  const prive = client();
  const created = await call(prive, 'room:create', { name: 'Alice' });
  assert.equal(created.ok, true);
  assert.equal((await waitState(prive, (s) => s.code === created.code, 'privé')).visibility, 'private');

  const bob = client();
  const r1 = await call(bob, 'room:public', { name: 'Bob' });
  assert.equal(r1.ok, true);
  assert.equal(r1.created, true);
  assert.notEqual(r1.code, created.code, 'le salon privé ne reçoit pas le matchmaking');

  // Anti-abus pseudo : lien et insulte refusés, pseudo pris suffixé plutôt que bloquant.
  const spam = client();
  assert.equal((await call(spam, 'room:public', { name: 'www.spam.com' })).error.code, 'NAME_REJECTED');
  assert.equal((await call(spam, 'room:public', { name: 'connard' })).error.code, 'NAME_REJECTED');
  const bob2 = client();
  const r2 = await call(bob2, 'room:public', { name: 'Bob' });
  assert.equal(r2.ok, true);
  assert.equal(r2.code, r1.code, 'même salon public');
  assert.equal(r2.created, false);
  const lobby = await waitState(bob, (s) => s.players.length === 2, 'salon à 2');
  assert.equal(lobby.visibility, 'public');
  assert.deepEqual(lobby.players.map((p) => p.name), ['Bob', 'Bob (2)']);
  // Pas d'exclusion entre inconnus en partie publique.
  assert.equal((await call(bob, 'lobby:kick', { playerId: r2.playerId })).error.code, 'PUBLIC_ROOM');

  // Hub : GET /api/public-status, CORS *, forme exacte, aucun pseudo.
  const res = await fetch(`${url}/api/public-status`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['online', 'publicRooms', 'waiting']);
  assert.ok(body.online >= 4, `online=${body.online}`);
  assert.equal(body.waiting, 2);
  assert.deepEqual(body.publicRooms, [{ code: r1.code, players: 2, min: 4, max: 8 }]);
  assert.ok(!JSON.stringify(body).includes('Bob') && !JSON.stringify(body).includes('Alice'));
  // Même état poussé au client pour l'accueil (présence + liste).
  const listed = await call(spam, 'public:list');
  assert.deepEqual(listed.publicRooms, body.publicRooms);
  assert.equal(listed.waiting, 2);

  // Minimum atteint : compte à rebours, annulé si quelqu'un part, relancé à la reconnexion.
  const chloe = client();
  await call(chloe, 'room:public', { name: 'Chloé' });
  const dan = client();
  const rDan = await call(dan, 'room:public', { name: 'Dan' });
  assert.equal(rDan.code, r1.code);
  await waitState(bob, (s) => s.countdownEndsAt, 'compte à rebours');
  dan.close();
  await waitState(bob, (s) => !s.countdownEndsAt && s.phase === 'lobby', 'compte à rebours annulé');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(last(bob).phase, 'lobby', 'pas de démarrage sous le minimum');
  const dan2 = client();
  const re = await call(dan2, 'room:public', { name: 'Dan', code: r1.code, token: rDan.token });
  assert.equal(re.ok, true);
  assert.equal(re.rejoined, true);
  assert.equal(re.playerId, rDan.playerId, 'reconnexion à la même place');
  const started = await waitState(bob, (s) => s.phase === 'game', 'démarrage automatique');
  assert.equal(started.game.order.length, 4);
});

test('matchmaking : le salon public ouvert le plus rempli d\'abord', async (t) => {
  const { client, service } = await startApp(t, { publicCountdownMs: 60000 });
  const petit = service.createRoom('Un', 'sock-1', 'public').room;
  const grand = service.createRoom('Deux', 'sock-2', 'public').room;
  service.joinRoom(grand.code, 'Trois', null, 'sock-3');
  const c = client();
  const r = await call(c, 'room:public', { name: 'Quatre' });
  assert.equal(r.code, grand.code);
  assert.notEqual(r.code, petit.code);
  assert.deepEqual(service.publicStatus(1).publicRooms.map((x) => x.players), [3, 1]);
});

test('salon public plein : démarrage immédiat, sans attendre l\'hôte', async (t) => {
  const { client } = await startApp(t, { publicCountdownMs: 60000 });
  let code;
  let first;
  for (let i = 0; i < 8; i++) {
    const c = client();
    if (!first) first = c;
    const r = await call(c, 'room:public', { name: `Joueur${i}` });
    assert.equal(r.ok, true);
    code = code || r.code;
    assert.equal(r.code, code);
  }
  const s = await waitState(first, (x) => x.phase === 'game', 'partie pleine démarrée');
  assert.equal(s.game.order.length, 8);
});

test('salon public déserté : nettoyé après le délai de grâce', async (t) => {
  const { url, client, service } = await startApp(t, { publicEmptyMs: 150 });
  const c = client();
  const r = await call(c, 'room:public', { name: 'Solo' });
  assert.equal(r.ok, true);
  c.close();
  await waitFor(() => !service.getRoom(r.code), 'salon vide supprimé');
  const body = await (await fetch(`${url}/api/public-status`)).json();
  assert.deepEqual(body.publicRooms, []);
  assert.equal(body.waiting, 0);
});
