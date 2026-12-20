'use strict';

// Règles de Mèche Courte, sans I/O : fonctions pures sur un objet "game".
// Deux camps secrets : les Démineurs veulent révéler tous les câbles de désamorçage,
// les Saboteurs veulent faire couper la bombe ou tenir 4 manches.
const { GameError } = require('../errors');

// Composition par nombre de joueurs (camps ; câbles sécurisés / désamorçage / bombe).
const SETUP = {
  4: { demineurs: 3, saboteurs: 2, safe: 15, defuse: 4 },
  5: { demineurs: 3, saboteurs: 2, safe: 19, defuse: 5 },
  6: { demineurs: 4, saboteurs: 2, safe: 23, defuse: 6 },
  7: { demineurs: 5, saboteurs: 3, safe: 27, defuse: 7 },
  8: { demineurs: 5, saboteurs: 3, safe: 31, defuse: 8 },
};
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 8;
const ROUNDS = 4;
const FIRST_HAND = 5;

function shuffle(list, rng) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const nameOf = (g, id) => g.names[id] || '?';

function deal(g, cards, perPlayer) {
  const deck = shuffle(cards, g.rng);
  g.players.forEach((id, i) => { g.hands[id] = deck.slice(i * perPlayer, (i + 1) * perPlayer); });
}

function createGame({ players, names, rng = Math.random }) {
  const n = players.length;
  const setup = SETUP[n];
  if (!setup) throw new GameError('BAD_PLAYER_COUNT', `Il faut entre ${MIN_PLAYERS} et ${MAX_PLAYERS} joueurs.`);
  // À 4 et 7 joueurs, une carte camp reste de côté sans être vue : le nombre de saboteurs est incertain.
  const roleDeck = shuffle([...Array(setup.demineurs).fill('demineur'), ...Array(setup.saboteurs).fill('saboteur')], rng);
  const roles = Object.fromEntries(players.map((id, i) => [id, roleDeck[i]]));
  const cards = [...Array(setup.safe).fill('safe'), ...Array(setup.defuse).fill('defuse'), 'bomb'];
  const g = {
    players: players.slice(),
    names: { ...names },
    rng,
    roles,
    aside: roleDeck.slice(n),
    hands: {},
    round: 1,
    cutsThisRound: 0,
    cutter: players[Math.floor(rng() * n)], // le premier à tenir la pince est tiré au sort
    defuseTotal: setup.defuse,
    defuseFound: 0,
    revealed: [], // { card, from, by, round }
    announces: {}, // annonces publiques de la manche (on peut mentir)
    status: 'playing', // playing | demineurs | saboteurs
    reason: null, // defused | bomb | time
    log: [],
  };
  deal(g, cards, FIRST_HAND);
  g.log.push(`Manche 1 : 5 câbles chacun. ${nameOf(g, g.cutter)} tient la pince.`);
  return g;
}

function cut(g, id, target, index) {
  if (g.status !== 'playing') throw new GameError('BAD_PHASE', 'La partie est terminée.');
  if (g.cutter !== id) throw new GameError('NOT_YOUR_TURN', "Ce n'est pas toi qui tiens la pince.");
  if (target === id || !g.players.includes(target)) throw new GameError('INVALID_MOVE', 'Coupe un câble chez un autre joueur.');
  const hand = g.hands[target];
  if (!Number.isInteger(index) || index < 0 || index >= hand.length) throw new GameError('INVALID_MOVE', 'Ce câble n\'existe pas.');

  const [card] = hand.splice(index, 1);
  g.revealed.push({ card, from: target, by: id, round: g.round });
  g.cutsThisRound += 1;
  g.cutter = target; // celui dont le câble est coupé prend la pince
  const who = nameOf(g, id);
  const them = nameOf(g, target);

  if (card === 'bomb') {
    g.status = 'saboteurs';
    g.reason = 'bomb';
    g.log.push(`${who} coupe chez ${them} : c'est la BOMBE ! Les saboteurs gagnent.`);
    return card;
  }
  if (card === 'defuse') {
    g.defuseFound += 1;
    g.log.push(`${who} coupe chez ${them} : désamorçage (${g.defuseFound}/${g.defuseTotal}).`);
    if (g.defuseFound === g.defuseTotal) {
      g.status = 'demineurs';
      g.reason = 'defused';
      g.log.push('Tous les câbles de désamorçage sont trouvés : les démineurs gagnent !');
      return card;
    }
  } else {
    g.log.push(`${who} coupe chez ${them} : câble sécurisé.`);
  }

  if (g.cutsThisRound === g.players.length) endRound(g);
  return card;
}

// Fin de manche : on ramasse les câbles restants, on mélange, on redistribue (une carte de moins chacun).
function endRound(g) {
  if (g.round === ROUNDS) {
    g.status = 'saboteurs';
    g.reason = 'time';
    g.log.push('Quatrième manche terminée sans désamorçage complet : les saboteurs gagnent.');
    return;
  }
  const remaining = g.players.flatMap((id) => g.hands[id]);
  g.round += 1;
  g.cutsThisRound = 0;
  g.announces = {};
  deal(g, remaining, FIRST_HAND - (g.round - 1));
  g.log.push(`Manche ${g.round} : ${FIRST_HAND - (g.round - 1)} câbles chacun. ${nameOf(g, g.cutter)} garde la pince.`);
}

// Annonce publique de son jeu (on a le droit de mentir).
function announce(g, id, { defuse, bomb }) {
  if (g.status !== 'playing') throw new GameError('BAD_PHASE', 'La partie est terminée.');
  if (!g.players.includes(id)) throw new GameError('NOT_PLAYING', 'Tu ne joues pas cette partie.');
  const max = g.hands[id].length;
  if (!Number.isInteger(defuse) || defuse < 0 || defuse > max || typeof bomb !== 'boolean') {
    throw new GameError('INVALID_MOVE', 'Annonce invalide.');
  }
  g.announces[id] = { defuse, bomb };
}

// Ce que contient ma rangée (je connais le contenu, pas l'ordre).
function contents(hand) {
  return { safe: hand.filter((c) => c === 'safe').length, defuse: hand.filter((c) => c === 'defuse').length, bomb: hand.includes('bomb') };
}

function winners(g) {
  if (g.status === 'playing') return [];
  const team = g.status === 'demineurs' ? 'demineur' : 'saboteur';
  return g.players.filter((id) => g.roles[id] === team);
}

module.exports = { SETUP, MIN_PLAYERS, MAX_PLAYERS, ROUNDS, createGame, cut, announce, contents, winners };
