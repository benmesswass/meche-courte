'use strict';

// Règles critiques : composition, pince, fins de manche, conditions de victoire.
const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/game/engine');

const P = ['a', 'b', 'c', 'd'];
const names = Object.fromEntries(P.map((p) => [p, p.toUpperCase()]));
const newGame = (players = P) => engine.createGame({ players, names });

test('composition : 5 câbles chacun, autant de désamorçages que de joueurs, une seule bombe', () => {
  for (let n = engine.MIN_PLAYERS; n <= engine.MAX_PLAYERS; n++) {
    const players = Array.from({ length: n }, (_, i) => `p${i}`);
    const g = engine.createGame({ players, names: {} });
    const all = players.flatMap((id) => g.hands[id]);
    assert.equal(all.length, 5 * n);
    assert.equal(all.filter((c) => c === 'defuse').length, n);
    assert.equal(all.filter((c) => c === 'bomb').length, 1);
    assert.ok(players.every((id) => g.hands[id].length === 5));
    const roles = Object.values(g.roles);
    assert.equal(roles.length + g.aside.length, engine.SETUP[n].demineurs + engine.SETUP[n].saboteurs);
  }
});

test('seul le porteur de la pince coupe, jamais chez lui ; la pince passe au joueur coupé', () => {
  const g = newGame();
  g.cutter = 'a';
  g.hands.b = ['safe', 'safe', 'safe', 'safe', 'safe'];
  assert.throws(() => engine.cut(g, 'b', 'c', 0), { code: 'NOT_YOUR_TURN' });
  assert.throws(() => engine.cut(g, 'a', 'a', 0), { code: 'INVALID_MOVE' });
  engine.cut(g, 'a', 'b', 0);
  assert.equal(g.cutter, 'b');
  assert.equal(g.hands.b.length, 4);
});

test('couper la bombe : les saboteurs gagnent tout de suite', () => {
  const g = newGame();
  g.cutter = 'a';
  g.hands.b[0] = 'bomb';
  engine.cut(g, 'a', 'b', 0);
  assert.equal(g.status, 'saboteurs');
  assert.equal(g.reason, 'bomb');
});

test('tous les désamorçages trouvés : les démineurs gagnent', () => {
  const g = newGame();
  g.cutter = 'a';
  g.defuseFound = g.defuseTotal - 1;
  g.hands.b[0] = 'defuse';
  engine.cut(g, 'a', 'b', 0);
  assert.equal(g.status, 'demineurs');
  assert.deepEqual(engine.winners(g).sort(), P.filter((id) => g.roles[id] === 'demineur').sort());
});

test('fin de manche après N coupes : redistribution avec une carte de moins, pince conservée', () => {
  const g = newGame();
  for (const id of P) g.hands[id] = ['safe', 'safe', 'safe', 'safe', 'safe'];
  g.cutter = 'a';
  const order = [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'a']];
  for (const [by, target] of order) engine.cut(g, by, target, 0);
  assert.equal(g.round, 2);
  assert.equal(g.cutsThisRound, 0);
  assert.ok(P.every((id) => g.hands[id].length === 4));
  assert.equal(g.cutter, 'a');
});

test('quatre manches sans désamorçage complet : les saboteurs gagnent', () => {
  const g = newGame();
  for (const id of P) g.hands[id] = Array(5).fill('safe');
  g.cutter = 'a';
  for (let round = 1; round <= 4; round++) {
    for (const [by, target] of [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'a']]) engine.cut(g, by, target, 0);
  }
  assert.equal(g.status, 'saboteurs');
  assert.equal(g.reason, 'time');
});

test("annonce : bornée par le nombre de câbles, et on peut mentir", () => {
  const g = newGame();
  g.hands.a = ['safe', 'safe', 'safe', 'safe', 'bomb'];
  engine.announce(g, 'a', { defuse: 2, bomb: false }); // mensonge autorisé
  assert.deepEqual(g.announces.a, { defuse: 2, bomb: false });
  assert.throws(() => engine.announce(g, 'a', { defuse: 6, bomb: false }), { code: 'INVALID_MOVE' });
  assert.deepEqual(engine.contents(g.hands.a), { safe: 4, defuse: 0, bomb: true });
});
