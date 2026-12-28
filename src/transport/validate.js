'use strict';

// Validation stricte des entrées client. Tout ce qui arrive du réseau est suspect.
const { GameError } = require('../errors');

const invalid = (message = 'Requête invalide.') => new GameError('INVALID_INPUT', message);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function name(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string') throw invalid('Pseudo invalide.');
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
}

// Pseudo en partie publique (inconnus) : plus strict qu'entre amis.
// Pas de lien, pas de contact, pas d'insulte ni d'usurpation (admin, le jeu, le hub).
const BANNED = ['merde', 'putain', 'connard', 'connasse', 'salope', 'encule', 'nique', 'bite', 'couille',
  'fuck', 'shit', 'bitch', 'asshole', 'nigger', 'nigga', 'negre', 'tapette', 'nazi', 'hitler',
  'admin', 'moderateur', 'salondesjeux', 'mechecourte'];
function publicName(v) {
  const n = name(v);
  if (!n) return '';
  const flat = n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[013457]/g, (c) => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' }[c]))
    .replace(/[^a-z]/g, '');
  const rejected = n.length < 2
    || /https?:|www\.|@|\S+\.(com|fr|net|org|io|gg|xyz|info|live|tv)\b/i.test(n)
    || (n.match(/\d/g) || []).length >= 8
    || /(.)\1{4,}/.test(n)
    || !/[a-zà-ÿ]/i.test(n)
    || BANNED.some((w) => flat.includes(w));
  if (rejected) throw new GameError('NAME_REJECTED', 'Choisis un autre pseudo pour la partie publique.');
  return n;
}

function code(v) {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!/^[A-Z]{4}$/.test(s)) throw new GameError('ROOM_NOT_FOUND', 'Code de partie invalide.');
  return s;
}

const token = (v) => (typeof v === 'string' && /^[a-f0-9]{32}$/.test(v) ? v : null);

function playerId(v) {
  if (typeof v !== 'string' || !/^[a-f0-9]{12}$/.test(v)) throw invalid();
  return v;
}

function index(v) {
  if (!Number.isInteger(v) || v < 0 || v > 10) throw invalid('Câble invalide.');
  return v;
}

function announce(v) {
  if (!isPlainObject(v) || !Number.isInteger(v.defuse) || v.defuse < 0 || v.defuse > 5 || typeof v.bomb !== 'boolean') throw invalid('Annonce invalide.');
  return { defuse: v.defuse, bomb: v.bomb };
}

module.exports = { name, publicName, code, token, playerId, index, announce };
