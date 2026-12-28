'use strict';

// Module "salles" : joueurs, hôte, réglages, enchaînement des missions.
// Le serveur fait autorité : viewFor ne donne à chacun que ce qu'il a le droit de voir.
const crypto = require('crypto');
const { GameError } = require('../errors');
const engine = require('../game/engine');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const { MIN_PLAYERS, MAX_PLAYERS } = engine;
const MAX_IN_ROOM = 14; // joueurs + spectateurs
const MAX_PUBLIC_ROOMS = 100; // garde-fou anti-spam, très au-dessus du trafic réel

function createRoomService({ logger, metrics, onChange = () => {}, onKick = () => {}, rng = Math.random, timing = {} } = {}) {
  const hostGraceMs = timing.hostGraceMs ?? 30000;
  const idleMs = timing.idleMs ?? 2 * 60 * 60 * 1000;
  // Partie publique : démarrage auto peu après le minimum atteint (tout de suite si plein),
  // retour auto au salon après la fin, suppression rapide d'un salon public déserté
  // (avec un délai de grâce pour laisser la reconnexion se faire).
  const publicCountdownMs = timing.publicCountdownMs ?? 10000;
  const publicResetMs = timing.publicResetMs ?? 20000;
  const publicEmptyMs = timing.publicEmptyMs ?? 60000;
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
  const connectedActive = (room) => activePlayers(room).filter((p) => p.connected);
  const isPublic = (room) => room.visibility === 'public';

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
    // Public : pas de spectateurs, le salon ne dépasse jamais le maximum de joueurs.
    if (isPublic(room) && room.players.size >= MAX_PLAYERS) fail('ROOM_FULL', `${MAX_PLAYERS} joueurs maximum.`);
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
    clearTimeout(room.countdownTimer);
    clearTimeout(room.resetTimer);
    clearTimeout(room.emptyTimer);
    rooms.delete(room.code);
    logger.info('room.deleted', { room: room.code });
  }

  // ---------- partie publique : matchmaking, démarrage auto, nettoyage ----------
  // Salon public ouvert : en attente, au moins un joueur connecté, une place libre.
  const openPublicRooms = () => [...rooms.values()]
    .filter((r) => isPublic(r) && r.phase === 'lobby' && connectedActive(r).length >= 1 && activePlayers(r).length < MAX_PLAYERS)
    .sort((a, b) => connectedActive(b).length - connectedActive(a).length || a.createdAt - b.createdAt);

  // État public sans aucune donnée personnelle (accueil + hub Salon des Jeux).
  function publicStatus(online = 0) {
    const open = openPublicRooms();
    return {
      online,
      waiting: open.reduce((n, r) => n + connectedActive(r).length, 0),
      publicRooms: open.map((r) => ({ code: r.code, players: connectedActive(r).length, min: MIN_PLAYERS, max: MAX_PLAYERS })),
    };
  }

  function clearCountdown(room) {
    clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
    room.countdownEndsAt = null;
  }

  // À appeler après chaque changement d'effectif d'un salon public, avant changed().
  function refreshPublic(room) {
    if (!isPublic(room)) return;
    const n = connectedActive(room).length;
    if (room.phase !== 'lobby' || n < MIN_PLAYERS || n > MAX_PLAYERS) { clearCountdown(room); return; }
    if (n === MAX_PLAYERS) { clearCountdown(room); startGameInternal(room); return; } // plein : on part tout de suite
    if (!room.countdownTimer) {
      room.countdownEndsAt = Date.now() + publicCountdownMs;
      room.countdownTimer = setTimeout(() => {
        room.countdownTimer = null;
        room.countdownEndsAt = null;
        if (rooms.get(room.code) !== room || room.phase !== 'lobby') return;
        if (connectedActive(room).length >= MIN_PLAYERS) startGameInternal(room);
        changed(room);
      }, publicCountdownMs);
      room.countdownTimer.unref?.();
    }
  }

  // Salon public déserté (plus personne de connecté) : supprimé après le délai de grâce,
  // sauf reconnexion entre-temps. Les parties privées gardent le balayage idle habituel.
  function refreshEmpty(room) {
    if (!isPublic(room)) return;
    const someone = [...room.players.values()].some((p) => p.connected && !p.left);
    if (someone) { clearTimeout(room.emptyTimer); room.emptyTimer = null; return; }
    if (!room.emptyTimer) {
      room.emptyTimer = setTimeout(() => {
        room.emptyTimer = null;
        if (rooms.get(room.code) === room && ![...room.players.values()].some((p) => p.connected && !p.left)) deleteRoom(room);
      }, publicEmptyMs);
      room.emptyTimer.unref?.();
    }
  }

  // Pseudo déjà pris dans le salon public visé : on suffixe au lieu de bloquer le matchmaking.
  function freePublicName(room, name) {
    if (!nameTaken(room, name)) return name;
    for (let i = 2; ; i++) {
      const candidate = `${name.slice(0, 16)} (${i})`;
      if (!nameTaken(room, candidate)) return candidate;
    }
  }

  // ---------- salle ----------
  function createRoom(name, socketId, visibility = 'private') {
    const room = {
      code: newCode(),
      visibility: visibility === 'public' ? 'public' : 'private',
      createdAt: Date.now(),
      lastActivity: Date.now(),
      hostId: null,
      players: new Map(),
      order: [],
      phase: 'lobby', // lobby | game
      game: null,
      record: { demineurs: 0, saboteurs: 0 }, // victoires de chaque camp ce soir
      scores: {}, // classement de la soirée : { playerId: { wins, games } }
      hostTimer: null,
      countdownTimer: null,
      countdownEndsAt: null,
      resetTimer: null,
      emptyTimer: null,
    };
    const player = addPlayer(room, name, socketId);
    room.hostId = player.id;
    rooms.set(room.code, room);
    metrics.inc('rooms_created');
    logger.info('room.created', { room: room.code, playerId: player.id, visibility: room.visibility });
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
      refreshEmpty(room);
      refreshPublic(room);
      changed(room);
      return { room, player: known, rejoined: true };
    }
    if (!name) fail('NAME_REQUIRED', 'Choisis un pseudo.');
    if (nameTaken(room, name)) fail('NAME_TAKEN', 'Ce pseudo est déjà pris dans cette partie.');
    const player = addPlayer(room, name, socketId);
    metrics.inc('players_joined');
    logger.info('player.joined', { room: code, playerId: player.id, spectator: player.spectator });
    refreshEmpty(room);
    refreshPublic(room);
    changed(room);
    return { room, player, rejoined: false };
  }

  // Matchmaking : rejoint le salon public ouvert le plus rempli, sinon en crée un.
  // Avec { code, token } d'une session publique encore vivante : reconnexion à sa place.
  function joinPublic(name, socketId, session = {}) {
    if (session.code && session.token) {
      const room = rooms.get(session.code);
      const known = room && isPublic(room) && [...room.players.values()].find((p) => p.token === session.token && !p.left);
      if (known) return { ...joinRoom(session.code, name, session.token, socketId), created: false };
    }
    if (!name) fail('NAME_REQUIRED', 'Choisis un pseudo.');
    const target = openPublicRooms()[0];
    if (target) {
      const joined = joinRoom(target.code, freePublicName(target, name), null, socketId);
      return { ...joined, created: false };
    }
    if ([...rooms.values()].filter(isPublic).length >= MAX_PUBLIC_ROOMS) fail('ROOM_FULL', 'Trop de parties publiques en ce moment, réessaie dans un instant.');
    const created = createRoom(name, socketId, 'public');
    return { ...created, rejoined: false, created: true };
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
    refreshPublic(room);
    refreshEmpty(room);
    changed(room);
  }

  function disconnect(code, id, socketId) {
    const room = rooms.get(code);
    const p = room?.players.get(id);
    if (!p || p.socketId !== socketId) return;
    p.connected = false;
    p.socketId = null;
    if (isPublic(room) && room.hostId === id && [...room.players.values()].some((x) => x.connected && !x.left && x.id !== id)) {
      transferHost(room); // hôte auto : un inconnu parti ne bloque pas le salon public
    } else if (room.hostId === id) {
      clearTimeout(room.hostTimer);
      room.hostTimer = setTimeout(() => {
        const host = room.players.get(room.hostId);
        if (rooms.get(room.code) === room && (!host || !host.connected)) { transferHost(room); changed(room); }
      }, hostGraceMs);
      room.hostTimer.unref?.();
    }
    refreshPublic(room);
    refreshEmpty(room);
    changed(room);
  }

  function kick(code, id, targetId) {
    const room = mustRoom(code);
    if (isPublic(room)) fail('PUBLIC_ROOM', 'On ne retire personne d\'une partie publique.');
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
    startGameInternal(room);
    changed(room);
  }

  function startGameInternal(room) {
    clearCountdown(room);
    clearTimeout(room.resetTimer);
    room.resetTimer = null;
    const players = activePlayers(room);
    if (players.length < MIN_PLAYERS) fail('NOT_ENOUGH_PLAYERS', `Il faut au moins ${MIN_PLAYERS} joueurs.`);
    room.game = engine.createGame({
      players: players.map((p) => p.id),
      names: Object.fromEntries(players.map((p) => [p.id, p.name])),
      rng,
    });
    room.phase = 'game';
    metrics.inc('games_started');
    logger.info('game.started', { room: room.code, players: players.length, visibility: room.visibility });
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
      if (isPublic(room) && !room.resetTimer) {
        // Boucle publique : retour auto au salon (scores gardés), puis compte à rebours si assez de monde.
        room.resetTimer = setTimeout(() => {
          room.resetTimer = null;
          if (rooms.get(room.code) !== room || room.phase !== 'game' || room.game.status === 'playing') return;
          resetInternal(room);
          refreshPublic(room);
          refreshEmpty(room);
          changed(room);
        }, publicResetMs);
        room.resetTimer.unref?.();
      }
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
    resetInternal(room);
    refreshPublic(room);
    changed(room);
  }

  function resetInternal(room) {
    clearTimeout(room.resetTimer);
    room.resetTimer = null;
    for (const p of [...room.players.values()]) {
      if (p.left) removePlayer(room, p.id);
      else p.spectator = false;
    }
    // Hôte parti entre-temps : le premier connecté prend le relais.
    if (!room.players.has(room.hostId) || room.players.get(room.hostId).left) transferHost(room);
    room.phase = 'lobby';
    room.game = null;
    logger.info('room.reset', { room: room.code });
  }

  // ---------- vue par joueur (contrat envoyé au client) ----------
  // Personne ne reçoit le camp d'un autre ni l'ordre des câbles avant la fin.
  function viewFor(room, id) {
    const view = {
      code: room.code,
      visibility: room.visibility,
      countdownEndsAt: room.countdownEndsAt,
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
      const someoneHere = [...room.players.values()].some((p) => p.connected && !p.left);
      if (!someoneHere && (room.lastActivity < limit || (isPublic(room) && room.lastActivity < Date.now() - publicEmptyMs))) deleteRoom(room);
    }
  }

  function stats() {
    let connected = 0;
    const phases = {};
    for (const room of rooms.values()) {
      phases[room.phase] = (phases[room.phase] || 0) + 1;
      for (const p of room.players.values()) if (p.connected) connected += 1;
    }
    return { rooms: rooms.size, connectedPlayers: connected, phases, publicRooms: openPublicRooms().length };
  }

  function shutdown() {
    for (const room of rooms.values()) { clearTimeout(room.hostTimer); clearTimeout(room.countdownTimer); clearTimeout(room.resetTimer); clearTimeout(room.emptyTimer); }
  }

  return {
    createRoom, joinRoom, joinPublic, publicStatus, leave, disconnect, kick,
    startGame, cut, announce, resetToLobby, resetScores,
    viewFor, getRoom: (code) => rooms.get(code), sweep, stats, shutdown,
  };
}

module.exports = { createRoomService };
