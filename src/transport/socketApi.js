'use strict';

// Couche transport : traduit les événements Socket.io en appels au module salles.
// Contrat : chaque événement répond par ack { ok: true, ... } ou { ok: false, error: { code, message } }.
// L'état de la partie est poussé via l'événement "state" (vue personnelle, toujours complète).
const { GameError } = require('../errors');
const v = require('./validate');

function registerSocketApi({ io, service, logger, metrics }) {
  const online = () => io.engine?.clientsCount ?? io.sockets.sockets.size;
  const status = () => service.publicStatus(online());
  // Présence + parties publiques poussées à tout le monde (accueil surtout), sans donnée perso.
  let statusTimer = null;
  function pushStatus() {
    if (statusTimer) return;
    statusTimer = setTimeout(() => { statusTimer = null; io.emit('public:status', status()); }, 50);
    statusTimer.unref?.();
  }

  io.on('connection', (socket) => {
    metrics.inc('socket_connections');
    socket.emit('public:status', status());
    pushStatus(); // le compteur en ligne vient de bouger pour les autres
    // Anti-spam : création de salons / matchmaking bornés par connexion.
    const attempts = [];
    const rateLimit = () => {
      const now = Date.now();
      while (attempts.length && attempts[0] < now - 60000) attempts.shift();
      if (attempts.length >= 10) throw new GameError('RATE_LIMITED', 'Doucement : réessaie dans un instant.');
      attempts.push(now);
    };

    const session = () => {
      const { code, playerId } = socket.data;
      if (!code || !playerId) throw new GameError('NOT_IN_ROOM', "Tu n'es dans aucune partie.");
      return [code, playerId];
    };

    const bind = (code, playerId) => {
      const prev = socket.data;
      if (prev.code && (prev.code !== code || prev.playerId !== playerId)) {
        service.disconnect(prev.code, prev.playerId, socket.id);
      }
      socket.data = { code, playerId };
    };

    const on = (event, handler) => {
      socket.on(event, (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          const result = handler(payload && typeof payload === 'object' ? payload : {}) || {};
          reply({ ok: true, ...result });
        } catch (err) {
          if (err instanceof GameError) {
            logger.debug('request.rejected', { event, code: err.code, room: socket.data.code, playerId: socket.data.playerId });
            reply({ ok: false, error: { code: err.code, message: err.message } });
          } else {
            metrics.inc('handler_errors');
            logger.error('request.failed', { event, room: socket.data.code, playerId: socket.data.playerId, err });
            reply({ ok: false, error: { code: 'INTERNAL', message: 'Erreur du serveur, réessaie.' } });
          }
        }
      });
    };

    on('room:create', (p) => {
      rateLimit();
      const name = v.name(p.name);
      if (!name) throw new GameError('NAME_REQUIRED', 'Choisis un pseudo.');
      const { room, player } = service.createRoom(name, socket.id);
      bind(room.code, player.id);
      return { code: room.code, playerId: player.id, token: player.token };
    });

    on('room:join', (p) => {
      const code = v.code(p.code);
      // Entrer dans un salon public par son code ne contourne pas le filtre pseudo.
      const name = service.getRoom(code)?.visibility === 'public' ? v.publicName(p.name) : v.name(p.name);
      const { room, player, rejoined } = service.joinRoom(code, name, v.token(p.token), socket.id);
      bind(room.code, player.id);
      return { code: room.code, playerId: player.id, token: player.token, rejoined };
    });

    // Partie publique : matchmaking (salon ouvert le plus rempli, sinon création).
    // Pseudo filtré (inconnus) ; { code, token } = reconnexion à sa place publique.
    on('room:public', (p) => {
      const bound = socket.data;
      const current = bound.code && service.getRoom(bound.code);
      const me = current?.players.get(bound.playerId);
      if (current?.visibility === 'public' && me && me.socketId === socket.id && !me.left) {
        return { code: current.code, playerId: me.id, token: me.token, rejoined: true, created: false, visibility: 'public' };
      }
      rateLimit();
      const name = v.publicName(p.name);
      const session = p.code && p.token ? { code: v.code(p.code), token: v.token(p.token) } : {};
      if (!name && !session.token) throw new GameError('NAME_REQUIRED', 'Choisis un pseudo.');
      const { room, player, rejoined, created } = service.joinPublic(name, socket.id, session);
      bind(room.code, player.id);
      return { code: room.code, playerId: player.id, token: player.token, rejoined, created, visibility: 'public' };
    });

    on('public:list', () => status());

    on('room:leave', () => {
      const [code, id] = session();
      service.leave(code, id);
      socket.data = {};
    });

    on('lobby:kick', (p) => service.kick(...session(), v.playerId(p.playerId)));
    on('game:start', () => service.startGame(...session()));
    on('game:cut', (p) => service.cut(...session(), v.playerId(p.target), v.index(p.index)));
    on('game:announce', (p) => service.announce(...session(), v.announce(p.announce)));
    on('game:reset', () => service.resetToLobby(...session()));
    on('scores:reset', () => service.resetScores(...session()));

    socket.on('disconnect', () => {
      const { code, playerId } = socket.data;
      if (code && playerId) service.disconnect(code, playerId, socket.id);
      pushStatus();
    });
  });

  // Appelé par le module salles à chaque changement : chaque joueur reçoit SA vue.
  function broadcast(room) {
    for (const p of room.players.values()) {
      if (p.connected && p.socketId) io.to(p.socketId).emit('state', service.viewFor(room, p.id));
    }
    pushStatus();
  }

  function kick(socketId) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) return;
    socket.data = {};
    socket.emit('kicked');
  }

  return { broadcast, kick, status };
}

module.exports = { registerSocketApi };
