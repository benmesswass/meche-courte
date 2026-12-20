'use strict';

// Module "salles" : joueurs, hôte, réglages, enchaînement des missions.
// Le serveur fait autorité : viewFor ne donne à chacun que ce qu'il a le droit de voir.
const crypto = require('crypto');
const { GameError } = require('../errors');
const engine = require('../game/engine');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const { MIN_PLAYERS, MAX_PLAYERS } = engine;
const MAX_IN_ROOM = 14; // joueurs + spectateurs

function createRoomService({ logger, metrics, onChange = () => {}, onKick = () => {}, rng = Math.random, timing = {} } = {}) {
  const hostGraceMs = timing.hostGraceMs ?? 30000;
  const idleMs = timing.idleMs ?? 2 * 60 * 60 * 1000;
  const rooms = new Map();

  const fail = (code, message) => { throw new GameError(code, message); };

  function mustRoom(code) {
    const room = rooms.get(code);
    if (!room) fail('ROOM_NOT_FOUND', "Cette partie n'existe pas (ou plus).");
    return room;
  }

  function mustPlayer(room, id) {
    const p = room.players.get(id);
    if (!p) fail('NOT_IN_ROOM', "Tu ne fais pas partie de cette partie.");
    return p;
  }

  function requireHost(room, id) {
    mustPlayer(room, id);
    if (room.hostId !== id) fail('NOT_HOST', "Seul l'hôte peut faire ça.");
  }

  function requirePhase(room, ...phases) {
    if (!phases.includes(room.phase)) fail('BAD_PHASE', "Ce n'est pas le moment.");
  }

  const activePlayers = (room) => room.order.map((id) => room.players.get(id)).filter((p) => !p.spectator && !p.left);

  function changed(room) {
    room.lastActivity = Date.now();
    onChange(room);
  }

  function newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
  }

  function nameTaken(room, name, exceptId) {
    const n = name.toLowerCase();
    return [...room.players.values()].some((p) => p.id !== exceptId && !p.left && p.name.toLowerCase() === n);
  }

  function addPlayer(room, name, socketId) {
    if (room.players.size >= MAX_IN_ROOM) fail('ROOM_FULL', 'La partie est pleine.');
    const lobby = room.phase === 'lobby';
    if (lobby && activePlayers(room).length >= MAX_PLAYERS) fail('ROOM_FULL', `${MAX_PLAYERS} joueurs maximum.`);
    const p = {
      id: crypto.randomBytes(6).toString('hex'),
      token: crypto.randomBytes(16).toString('hex'),
      name,
      socketId,
      connected: true,
      spectator: !lobby, // arrivé pendant une mission : joue à la suivante
      left: false,
    };
    room.players.set(p.id, p);
    room.order.push(p.id);
    return p;
  }

  function removePlayer(room, id) {
    room.players.delete(id);
    room.order = room.order.filter((x) => x !== id);
    delete room.scores[id];
  }

  function transferHost(room) {
    const candidates = room.order.map((id) => room.players.get(id)).filter((p) => p.id !== room.hostId && !p.left);
    const next = candidates.find((p) => p.connected) || candidates[0];
    if (!next) return;
    logger.info('room.host_transferred', { room: room.code, from: room.hostId, to: next.id });
    room.hostId = next.id;
  }

  function deleteRoom(room) {
    clearTimeout(room.hostTimer);
    rooms.delete(room.code);
    logger.info('room.deleted', { room: room.code });
  }

  // ---------- salle ----------
  function createRoom(name, socketId) {
    const room = {
      code: newCode(),
      lastActivity: Date.now(),
      hostId: null,
      players: new Map(),
      order: [],
      phase: 'lobby', // lobby | game
      game: null,
      record: { demineurs: 0, saboteurs: 0 }, // victoires de chaque camp ce soir
      scores: {}, // classement de la soirée : { playerId: { wins, games } }
      hostTimer: null,
    };
    const player = addPlayer(room, name, socketId);
    room.hostId = player.id;
    rooms.set(room.code, room);
    metrics.inc('rooms_created');
    logger.info('room.created', { room: room.code, playerId: player.id });
    changed(room);
    return { room, player };
  }

  function joinRoom(code, name, token, socketId) {
    const room = mustRoom(code);
    const known = token && [...room.players.values()].find((p) => p.token === token);
    if (known) {
      Object.assign(known, { socketId, connected: true, left: false });
      if (name && room.phase === 'lobby' && name !== known.name && !nameTaken(room, name, known.id)) known.name = name;
      if (room.hostId === known.id) clearTimeout(room.hostTimer);
      logger.info('player.rejoined', { room: code, playerId: known.id });
      changed(room);
      return { room, player: known, rejoined: true };
    }
    if (!name) fail('NAME_REQUIRED', 'Choisis un pseudo.');
    if (nameTaken(room, name)) fail('NAME_TAKEN', 'Ce pseudo est déjà pris dans cette partie.');
    const player = addPlayer(room, name, socketId);
    metrics.inc('players_joined');
    logger.info('player.joined', { room: code, playerId: player.id, spectator: player.spectator });
    changed(room);
    return { room, player, rejoined: false };
  }

  function leave(code, id) {
    const room = rooms.get(code);
    const p = room?.players.get(id);
    if (!p) return;
    const playing = room.phase === 'game' && room.game.status === 'playing' && room.game.players.includes(id);
    if (playing) Object.assign(p, { left: true, connected: false, socketId: null });
    else removePlayer(room, id);
    if (room.hostId === id) transferHost(room);
    logger.info('player.left', { room: code, playerId: id });
    if (![...room.players.values()].some((x) => !x.left)) return deleteRoom(room);
    changed(room);
  }

  function disconnect(code, id, socketId) {
    const room = rooms.get(code);
    const p = room?.players.get(id);
    if (!p || p.socketId !== socketId) return;
    p.connected = false;
    p.socketId = null;
    if (room.hostId === id) {
      clearTimeout(room.hostTimer);
      room.hostTimer = setTimeout(() => {
        const host = room.players.get(room.hostId);
        if (rooms.get(room.code) === room && (!host || !host.connected)) { transferHost(room); changed(room); }
      }, hostGraceMs);
      room.hostTimer.unref?.();
    }
    changed(room);
  }

  function kick(code, id, targetId) {
    const room = mustRoom(code);
    requireHost(room, id);
    if (room.phase === 'game' && room.game.status === 'playing') fail('BAD_PHASE', 'Attends la fin de la partie.');
    const target = mustPlayer(room, targetId);
    if (targetId === id) fail('INVALID_TARGET', 'Tu ne peux pas te retirer toi-même.');
    removePlayer(room, targetId);
    logger.info('player.kicked', { room: code, playerId: targetId });
    if (target.socketId) onKick(target.socketId);
    changed(room);
  }

  // ---------- partie ----------
  function startGame(code, id) {
    const room = mustRoom(code);
    requireHost(room, id);
    requirePhase(room, 'lobby');
    const players = activePlayers(room);
    if (players.length < MIN_PLAYERS) fail('NOT_ENOUGH_PLAYERS', `Il faut au moins ${MIN_PLAYERS} joueurs.`);
    room.game = engine.createGame({
      players: players.map((p) => p.id),
      names: Object.fromEntries(players.map((p) => [p.id, p.name])),
      rng,
    });
    room.phase = 'game';
    metrics.inc('games_started');
    logger.info('game.started', { room: code, players: players.length });
    changed(room);
  }

  function play(code, action) {
    const room = mustRoom(code);
    requirePhase(room, 'game');
    const g = room.game;
    const before = g.status;
    action(g);
    if (before === 'playing' && g.status !== 'playing') {
      room.record[g.status] += 1;
      const won = engine.winners(g);
      for (const pid of g.players) {
        const sc = room.scores[pid] || (room.scores[pid] = { wins: 0, games: 0 });
        sc.games += 1;
        if (won.includes(pid)) sc.wins += 1;
      }
      metrics.inc(`games_won_${g.status}`);
      logger.info('game.finished', { room: code, winner: g.status, reason: g.reason, round: g.round });
    }
    changed(room);
  }

  const cut = (code, id, target, index) => play(code, (g) => engine.cut(g, id, target, index));
  const announce = (code, id, a) => play(code, (g) => engine.announce(g, id, a));

  function resetScores(code, id) {
    const room = mustRoom(code);
    requireHost(room, id);
    if (room.phase === 'game' && room.game.status === 'playing') fail('BAD_PHASE', 'Attends la fin de la partie.');
    room.scores = {};
    room.record = { demineurs: 0, saboteurs: 0 };
    changed(room);
  }

  function resetToLobby(code, id) {
    const room = mustRoom(code);
    requireHost(room, id);
    if (room.phase === 'lobby') return;
    for (const p of [...room.players.values()]) {
      if (p.left) removePlayer(room, p.id);
      else p.spectator = false;
    }
    room.phase = 'lobby';
    room.game = null;
    logger.info('room.reset', { room: code });
    changed(room);
  }

  // ---------- vue par joueur (contrat envoyé au client) ----------
  // Personne ne reçoit le camp d'un autre ni l'ordre des câbles avant la fin.
  function viewFor(room, id) {
    const view = {
      code: room.code,
      phase: room.phase,
      hostId: room.hostId,
      you: id,
      players: room.order.map((pid) => {
        const p = room.players.get(pid);
        return { id: pid, name: p.name, connected: p.connected, spectator: p.spectator, left: p.left };
      }),
      limits: { min: MIN_PLAYERS, max: MAX_PLAYERS },
      setup: engine.SETUP,
      record: room.record,
      scores: room.scores,
      game: null,
    };
    const g = room.game;
    if (!g) return view;
    const over = g.status !== 'playing';
    const inGame = g.players.includes(id);
    view.game = {
      order: g.players,
      names: g.names,
      round: g.round,
      rounds: engine.ROUNDS,
      cutsThisRound: g.cutsThisRound,
      cutter: g.cutter,
      defuseFound: g.defuseFound,
      defuseTotal: g.defuseTotal,
      status: g.status,
      reason: g.reason,
      hands: g.players.map((pid) => ({ id: pid, count: g.hands[pid].length })),
      revealed: g.revealed,
      announces: g.announces,
      me: inGame ? { role: g.roles[id], contents: engine.contents(g.hands[id]) } : null,
      roles: over ? g.roles : null,
      aside: over ? g.aside : null,
      winners: engine.winners(g),
      log: g.log.slice(-40),
    };
    return view;
  }

  // ---------- exploitation ----------
  function sweep() {
    const limit = Date.now() - idleMs;
    for (const room of [...rooms.values()]) {
      const someoneHere = [...room.players.values()].some((p) => p.connected);
      if (!someoneHere && room.lastActivity < limit) deleteRoom(room);
    }
  }

  function stats() {
    let connected = 0;
    const phases = {};
    for (const room of rooms.values()) {
      phases[room.phase] = (phases[room.phase] || 0) + 1;
      for (const p of room.players.values()) if (p.connected) connected += 1;
    }
    return { rooms: rooms.size, connectedPlayers: connected, phases };
  }

  function shutdown() {
    for (const room of rooms.values()) clearTimeout(room.hostTimer);
  }

  return {
    createRoom, joinRoom, leave, disconnect, kick,
    startGame, cut, announce, resetToLobby, resetScores,
    viewFor, getRoom: (code) => rooms.get(code), sweep, stats, shutdown,
  };
}

module.exports = { createRoomService };
