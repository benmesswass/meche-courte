# Mèche Courte

Jeu de bluff à équipes secrètes, de 4 à 8 joueurs : **Démineurs** contre **Saboteurs**. Chacun sur son téléphone, on rejoint avec un lien ou un code à 4 lettres, sans compte.

- Chacun reçoit en secret un camp et 5 câbles : il en connaît le contenu (sécurisés, désamorçages, peut-être la bombe) mais pas l'ordre.
- On annonce son jeu (on a le droit de mentir).
- Celui qui tient la pince coupe un câble chez un autre joueur, qui récupère la pince.
- Après autant de coupes que de joueurs, on mélange les câbles restants et on redistribue, un de moins chacun.
- Démineurs : gagnent dès que tous les désamorçages sont coupés. Saboteurs : gagnent si la bombe est coupée ou après 4 manches.

| Joueurs | Démineurs | Saboteurs | Sécurisés / Désamorçages / Bombe |
|---|---|---|---|
| 4 | 3 | 2 (une carte camp écartée) | 15 / 4 / 1 |
| 5 | 3 | 2 | 19 / 5 / 1 |
| 6 | 4 | 2 | 23 / 6 / 1 |
| 7 | 5 | 3 (une carte camp écartée) | 27 / 7 / 1 |
| 8 | 5 | 3 | 31 / 8 / 1 |

En plus : annonces affichées à côté de chaque joueur, narrateur vocal (manches, câbles coupés, résultat), classement de la soirée.

## Lancer en local

```bash
npm install
npm start      # http://localhost:3000
npm test       # règles + partie complète à 4 clients
```

## Mettre en ligne (Render, gratuit)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/benmesswass/meche-courte)

Offre gratuite : le serveur s'endort après 15 min sans visite (premier chargement ~50 s) et une partie en cours est perdue s'il redémarre.

## Architecture

Monolithe modulaire, état en mémoire, même socle que Minuit au Village et Fil Rouge.

```
src/game/engine.js        règles pures : camps, distribution, coupe, manches, victoire
src/rooms/roomService.js  salles, hôte, classement, vue personnelle par joueur
src/transport/            API Socket.io : validation des entrées, erreurs typées
src/observability.js      logs JSON structurés + compteurs (/healthz)
public/                   client mobile en JS natif, sans build
test/                     node:test
```

Le serveur fait autorité : personne ne reçoit le camp d'un autre, ni l'ordre des câbles (même pas les siens), avant la fin. Vérifié par le test d'intégration.

### Contrat d'API (Socket.io)

Chaque événement répond `{ ok: true, ... }` ou `{ ok: false, error: { code, message } }` ; l'état complet arrive par l'événement `state`.

| Événement | Données |
|---|---|
| `room:create` / `room:join` / `room:leave` | `{ name }` / `{ code, name, token? }` / – |
| `lobby:kick` (hôte) | `{ playerId }` |
| `game:start` / `game:reset` / `scores:reset` (hôte) | – |
| `game:announce` | `{ announce: { defuse, bomb } }` |
| `game:cut` (porteur de la pince) | `{ target, index }` |

Codes d'erreur : `ROOM_NOT_FOUND`, `NAME_REQUIRED`, `NAME_TAKEN`, `ROOM_FULL`, `NOT_HOST`, `NOT_IN_ROOM`, `NOT_PLAYING`, `NOT_ENOUGH_PLAYERS`, `BAD_PLAYER_COUNT`, `BAD_PHASE`, `NOT_YOUR_TURN`, `INVALID_MOVE`, `INVALID_INPUT`, `INTERNAL`.
