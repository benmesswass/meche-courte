(() => {
  'use strict';

  // ---------- état et outils ----------
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const connEl = document.getElementById('conn');
  const socket = io(); // HTTP d'abord puis WebSocket : marche aussi derrière les réseaux qui bloquent les WebSockets

  let S = null; // dernière vue reçue du serveur (null = pas dans une partie)
  let publicStatus = { online: 0, waiting: 0, publicRooms: [] }; // présence + parties publiques (poussé par le serveur)
  const ui = { peek: false, sel: null, annDefuse: null, annBomb: null, leaveArmed: false, logOpen: false };

  const PATH_CODE = ((location.pathname.match(/^\/r\/([a-z]{4})\/?$/i) || [])[1] || '').toUpperCase() || null;
  const LS = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* navigation privée */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* idem */ } },
  };
  const session = {
    get: () => { try { return JSON.parse(LS.get('meche.session')); } catch { return null; } },
    set: (s) => LS.set('meche.session', JSON.stringify(s)),
    clear: () => LS.del('meche.session'),
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- boucle virale : analytics, WhatsApp, QR code, autres jeux ----------
  const GAME_SLUG = 'meche-courte';
  const SITE_URL = 'https://mechecourte.onrender.com';
  const OTHER_GAMES = [{"slug": "bouquet-piege", "name": "Bouquet Piégé", "url": "https://bouquetpiege.onrender.com"}, {"slug": "fil-rouge", "name": "Fil Rouge", "url": "https://filrouge-kn6h.onrender.com"}, {"slug": "minuit-au-village", "name": "Minuit au Village", "url": "https://minuitauvillage.onrender.com"}];
  const track = (name, params = {}) => {
    try { window.trackEvent?.(name, { game: GAME_SLUG, ...params }); } catch { /* analytics optionnel */ }
  };
  const inviteUrl = () => `${location.origin}/r/${S.code}`;
  const waUrl = (text) => `https://wa.me/?text=${encodeURIComponent(text)}`;
  const VIRAL_TEXTS = { inviteWhats: "Inviter sur WhatsApp", qrCaption: "Ou fais scanner ce QR code par tes amis.", shareWhats: "Partager sur WhatsApp", otherGames: "Rejouer à un autre jeu", hub: "Tous les jeux du Salon", waInvite: "Rejoins ma partie de Mèche Courte (code {c}) :", waResult: "On vient de finir une partie de Mèche Courte entre amis ! À toi de jouer :" };
  const viralText = (k) => (VIRAL_TEXTS[k] || k).replace('{c}', S?.code || '');
  // QR code d'invitation généré sur l'appareil (qrcode-generator vendored dans
  // public/qrcode.js, aucune API externe) : à montrer à la tablée.
  let qrCache = { code: null, svg: '' };
  function qrSvg() {
    if (qrCache.code === S.code) return qrCache.svg;
    let svg = '';
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(inviteUrl());
      qr.make();
      const n = qr.getModuleCount();
      const m = 2; // marge blanche (zone de silence) en modules
      const size = n + m * 2;
      let d = '';
      for (let r = 0; r < n; r++) {
        let c = 0;
        while (c < n) {
          if (qr.isDark(r, c)) {
            let w = 1;
            while (c + w < n && qr.isDark(r, c + w)) w++;
            d += `M${c + m} ${r + m}h${w}v1h-${w}z`;
            c += w;
          } else c++;
        }
      }
      svg = `<svg viewBox="0 0 ${size} ${size}" role="img" aria-label="QR code d'invitation"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#111"/></svg>`;
    } catch { svg = ''; }
    qrCache = { code: S.code, svg };
    return svg;
  }
  function inviteExtras() {
    const qr = qrSvg();
    return `<a class="btn block wa" href="${waUrl(`${viralText('waInvite')} ${inviteUrl()}`)}" target="_blank" rel="noopener" data-wa="lobby">${viralText('inviteWhats')}</a>
      ${qr ? `<div class="qr">${qr}</div><p class="muted small">${viralText('qrCaption')}</p>` : ''}`;
  }
  function resultExtras() {
    const utm = 'utm_source=jeu&utm_medium=resultat&utm_campaign=cross-sell';
    const links = OTHER_GAMES.map((g) => `<a class="btn ghost block" href="${g.url}/?${utm}" data-other-game="${esc(g.slug)}">${esc(g.name)}</a>`).join('');
    return `<div class="cross-sell">
      <a class="btn block wa" href="${waUrl(`${viralText('waResult')} ${SITE_URL}/?${utm}`)}" target="_blank" rel="noopener" data-wa="result">${viralText('shareWhats')}</a>
      <h3>${viralText('otherGames')}</h3>
      ${links}
      <a class="btn ghost block" href="https://salondesjeux.onrender.com/?${utm}" data-other-game="hub">${viralText('hub')}</a>
    </div>`;
  }
  // Transitions de partie -> événements analytics (une fois par transition).
  function trackPhase(prev, st) {
    if (!prev || !st) return;
    const players = st.players.filter((p) => !p.spectator && !p.left).length;
    if (prev.phase === 'lobby' && st.phase !== 'lobby') track('game_started', { players });
    if (prev.game?.status === 'playing' && st.game && st.game.status !== 'playing') track('game_finished', { players });
  }
  document.addEventListener('click', (e) => {
    const wa = e.target.closest?.('[data-wa]');
    if (wa) track('invite_shared', { method: 'whatsapp', from: wa.dataset.wa });
    const other = e.target.closest?.('[data-other-game]');
    if (other) track('other_game_click', { target: other.dataset.otherGame });
  });
  if (PATH_CODE && session.get()?.code !== PATH_CODE) track('invite_landed');

  const frText = (s) => esc(String(s).replace(/ ([:;!?])/g, '\u00a0$1'));
  const isHost = () => S.hostId === S.you;
  const nameOf = (id) => S.game?.names?.[id] || S.players.find((p) => p.id === id)?.name || '?';
  const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;
  const TEAM = { demineur: 'Démineur', saboteur: 'Saboteur' };
  const NUM = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq'];

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  // ---------- narrateur vocal (synthèse vocale du navigateur) ----------
  // Un seul téléphone suffit (par défaut celui de l'hôte). Il n'annonce que des infos publiques.
  const voice = {
    supported: 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window,
    unlocked: false,
    said: new Set(),
    enabled() {
      const v = LS.get('meche.narrator');
      if (v === 'on') return true;
      if (v === 'off') return false;
      return !!S && S.hostId === S.you;
    },
    set(on) { LS.set('meche.narrator', on ? 'on' : 'off'); },
    pick() {
      const vs = speechSynthesis.getVoices();
      return vs.find((v) => /^fr[-_]FR/i.test(v.lang)) || vs.find((v) => /^fr/i.test(v.lang)) || null;
    },
    // `now` = appelé par un toucher (exigé par iOS pour la 1re lecture) : on parle tout de suite.
    // Sinon on coupe d'abord la phrase en cours, avec un court délai (Safari ignore un speak() juste après cancel()).
    speak(text, { now = false, onResult = null } = {}) {
      if (!this.supported || !this.enabled()) return;
      try {
        const go = () => {
          const u = new SpeechSynthesisUtterance(text);
          u.lang = 'fr-FR';
          u.rate = 0.95;
          const v = this.pick();
          if (v) u.voice = v;
          let done = false;
          const report = (ok) => { if (!done) { done = true; onResult?.(ok); } };
          u.onstart = () => report(true);
          u.onerror = (e) => { console.warn('narrateur :', e.error); report(false); };
          if (onResult) setTimeout(() => report(false), 4000);
          speechSynthesis.resume();
          speechSynthesis.speak(u);
          this.unlocked = true;
        };
        const busy = speechSynthesis.speaking || speechSynthesis.pending;
        if (busy) speechSynthesis.cancel();
        if (busy && !now) setTimeout(go, 150);
        else go();
      } catch { onResult?.(false); }
    },
    unlock() {
      if (this.unlocked || !this.supported || !this.enabled()) return;
      try { speechSynthesis.speak(new SpeechSynthesisUtterance('')); this.unlocked = true; } catch { /* sans gravité */ }
    },
    once(key, text) {
      if (this.said.has(key)) return;
      this.said.add(key);
      this.speak(text);
    },
  };

  // Appel au serveur : { ok, ... } ou { ok:false, error:{code,message} } (affiché en toast).
  function send(event, data = {}, { silent = false } = {}) {
    return new Promise((resolve) => {
      socket.timeout(8000).emit(event, data, (err, res) => {
        const r = err ? { ok: false, error: { code: 'TIMEOUT', message: 'Le serveur ne répond pas. Réessaie.' } } : res;
        if (!r.ok && !silent) toast(r.error.message);
        resolve(r);
      });
    });
  }

  // ---------- illustrations ----------
  const ICON = {
    safe: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l4 4 10-10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    defuse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 16c4 0 4-8 9-8s5 8 9 8" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>',
    bomb: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="14" r="7" fill="currentColor"/><path d="M14 8l3-3M18 3l1 1M20 6h1" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 18c5 0 5-12 10-12 3 0 4 3 6 3" fill="none" stroke="#a3a9b6" stroke-width="2.5" stroke-linecap="round"/></svg>',
  };
  const CARD_NAME = { safe: 'Sécurisé', defuse: 'Désamorçage', bomb: 'Bombe' };
  const chip = (card) => `<span class="chip ${card}">${ICON[card]}${CARD_NAME[card]}</span>`;

  const POSTER = `<svg class="poster" viewBox="0 0 400 230" role="img" aria-label="Une bombe ronde à la mèche allumée devant une ville endormie">
    <rect width="400" height="230" fill="#1b1e27"/>
    <g fill="#f3efe6" opacity=".7"><circle cx="40" cy="30" r="1.3"/><circle cx="96" cy="58" r="1"/><circle cx="160" cy="24" r="1.4"/><circle cx="330" cy="40" r="1.2"/><circle cx="372" cy="90" r="1"/><circle cx="250" cy="20" r="1"/></g>
    <path d="M0 190V150h22v-20h18v28h16v-44h26v52h14v-30h20v40h18V120h12l8-18 8 18h10v70h16v-36h22v20h16v-50h24v58h20v-32h18v40h14v-22h20v30h18V150h20v40z" fill="#262a36"/>
    <g fill="#ff8a3d" opacity=".55"><rect x="62" y="124" width="5" height="6"/><rect x="146" y="136" width="5" height="6"/><rect x="262" y="128" width="5" height="6"/><rect x="330" y="150" width="5" height="6"/></g>
    <rect y="190" width="400" height="40" fill="#14161c"/>
    <circle cx="200" cy="148" r="50" fill="#0d0e12" stroke="#3a3f4d" stroke-width="3"/>
    <ellipse cx="183" cy="128" rx="14" ry="9" fill="#ffffff" opacity=".12"/>
    <rect x="186" y="90" width="28" height="16" rx="4" fill="#3a3f4d"/>
    <path d="M200 90c0-26 22-30 40-38" fill="none" stroke="#c9b48a" stroke-width="5" stroke-linecap="round"/>
    <g transform="translate(244 50)"><circle r="12" fill="#ff8a3d" opacity=".35"/><circle r="6" fill="#ffd27a"/><path d="M0-18v8M0 10v8M-18 0h8M10 0h8M-12-12l5 5M7 7l5 5M12-12l-5 5M-7 7l-5 5" stroke="#ff8a3d" stroke-width="2.5" stroke-linecap="round"/></g>
  </svg>`;

  function rulesBlock(open = false) {
    return `<details class="rules" ${open ? 'open' : ''}><summary>Comment on joue ?</summary>
      <ol>
        <li>Chacun reçoit en secret un camp : <span class="team-d">Démineur</span> ou <span class="team-s">Saboteur</span>.</li>
        <li>Chacun reçoit 5 câbles : il voit ce qu'il a (sécurisés, désamorçages, peut-être la bombe), mais pas dans quel ordre ils sont posés.</li>
        <li>On annonce son jeu… et on a le droit de mentir.</li>
        <li>Celui qui tient la pince coupe un câble chez un autre joueur, qui récupère alors la pince.</li>
        <li>Après autant de coupes que de joueurs, la manche s'arrête : on mélange les câbles restants et on redistribue, un de moins chacun.</li>
      </ol>
      <h4>Qui gagne ?</h4>
      <ul>
        <li><b>Les démineurs</b> dès que tous les câbles de désamorçage sont coupés.</li>
        <li><b>Les saboteurs</b> si la bombe est coupée, ou au bout de 4 manches.</li>
      </ul>
    </details>`;
  }

  // ---------- écrans ----------
  const presenceText = () => `${plural(publicStatus.online, 'joueur')} en ligne${publicStatus.waiting ? ` · ${publicStatus.waiting} en attente d'une partie publique` : ''}`;
  function publicListHtml() {
    if (!publicStatus.publicRooms.length) return '<p class="muted small">Aucune partie publique en attente : lance-en une, les autres joueurs te rejoindront automatiquement.</p>';
    return `<ul class="public-list">${publicStatus.publicRooms.map((r) => `<li><span><b>${esc(r.code)}</b> <span class="muted">${plural(r.players, 'joueur')} · min ${r.min} · max ${r.max}</span></span><button class="btn ghost small" data-act="join" data-code="${esc(r.code)}">Rejoindre</button></li>`).join('')}</ul>`;
  }
  function publicBlock(prominent) {
    return `<button class="btn block ${prominent ? 'public' : 'ghost'}" data-act="public">${prominent ? '▶ Partie publique' : 'Partie publique'}</button>
      <p class="presence" id="public-presence"><span class="dot"></span>${esc(presenceText())}</p>
      <div id="public-list">${publicListHtml()}</div>`;
  }

  function home() {
    const s = session.get();
    const name = LS.get('meche.name') || '';
    return `<section class="home">
      ${POSTER}
      <h1>Mèche Courte</h1>
      <p class="lead">Démineurs contre saboteurs, et personne ne sait qui est qui. Bluffez, coupez, priez. De 4 à 8 joueurs, chacun sur son téléphone.</p>
      <form class="stack" novalidate>
        <div class="stack tight"><label for="name-in">Ton pseudo</label>
          <input type="text" id="name-in" maxlength="20" autocomplete="nickname" enterkeyhint="go" placeholder="Ex. Wass" value="${esc(name)}"></div>
        ${PATH_CODE
          ? `<button class="btn block" data-act="join" data-code="${PATH_CODE}">Rejoindre la partie ${PATH_CODE}</button>
             ${publicBlock(false)}
             <button class="btn ghost block" data-act="create">Créer ma propre partie privée</button>`
          : `${publicBlock(true)}
             <p class="or">ou entre amis, en privé</p>
             <button class="btn ghost block" data-act="create">Créer une partie privée</button>
             <div class="row"><input type="text" id="code-in" class="grow" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABCD" aria-label="Code de la partie">
             <button class="btn ghost" data-act="join">Rejoindre</button></div>`}
      </form>
      ${s?.code && s.code !== PATH_CODE ? `<button class="resume" data-act="resume">Reprendre la partie <b>${esc(s.code)}</b></button>` : ''}
      ${rulesBlock()}
      <p class="foot"><a href="https://mechecourte.onrender.com/regles/">Règles complètes</a> · <a href="https://mechecourte.onrender.com/faq/">Questions</a><br>Projet personnel, gratuit et non commercial, sans lien avec un éditeur de jeux. <a href="#" data-cookies>Cookies</a></p>
    </section>`;
  }

  function scoreboard(highlight = []) {
    const sc = S.scores || {};
    const rows = S.players.filter((p) => sc[p.id]?.games).map((p) => ({ p, ...sc[p.id] }))
      .sort((a, b) => b.wins - a.wins || a.games - b.games || a.p.name.localeCompare(b.p.name));
    if (!rows.length) return '';
    return `<ol class="scores">${rows.map((r) => {
      const rank = 1 + rows.filter((x) => x.wins > r.wins).length;
      return `<li><span class="rank ${rank === 1 ? 'top' : ''}">${rank}</span><span class="pname">${esc(r.p.name)}${r.p.id === S.you ? ' <span class="tag you">toi</span>' : ''}</span>${highlight.includes(r.p.id) ? '<span class="plus">+1</span>' : ''}<b>${r.wins}</b><span class="muted small">/ ${r.games}</span></li>`;
    }).join('')}</ol>`;
  }

  function voiceBlock() {
    if (!voice.supported) return '<p class="muted small">La voix n\'est pas disponible dans ce navigateur : ouvre le lien dans Safari ou Chrome.</p>';
    const on = voice.enabled();
    return `<div class="row"><button class="btn ${on ? '' : 'ghost'} grow" data-act="voiceToggle" aria-pressed="${on}">${on ? 'Activé sur ce téléphone' : 'Désactivé sur ce téléphone'}</button>
      <button class="btn ghost" data-act="voiceTest">Tester</button></div>`;
  }

  function lobby() {
    const host = isHost();
    const pub = S.visibility === 'public';
    const active = S.players.filter((p) => !p.spectator && !p.left);
    const n = active.length;
    const ok = n >= S.limits.min && n <= S.limits.max;
    const c = S.setup[n];
    const compo = c
      ? `<div class="compo"><span><span class="team-d">${plural(c.demineurs, 'démineur')}</span> contre <span class="team-s">${plural(c.saboteurs, 'saboteur')}</span>${n === 4 || n === 7 ? ' (une carte camp est écartée : il y a peut-être un saboteur de moins)' : ''}</span>
          <span class="muted small">${c.defuse} désamorçages, 1 bombe et ${c.safe} câbles sécurisés.</span></div>`
      : `<p class="muted small">Il faut entre ${S.limits.min} et ${S.limits.max} joueurs.</p>`;
    const sb = scoreboard();
    return `<section>
      <div class="invite">
        <p class="muted">${pub ? 'Partie publique · code' : 'Code de la partie'}</p>
        <div class="big-code">${esc(S.code)}</div>
        <button class="btn block" data-act="share">Inviter des joueurs</button>
        ${inviteExtras()}
      </div>
      <div class="section">
        <div class="spread"><h3>Joueurs</h3><span class="muted">${n} / ${S.limits.max}</span></div>
        <ul class="plist">${S.players.filter((p) => !p.left).map((p) => playerRow(p, host)).join('')}</ul>
        ${compo}
      </div>
      ${sb ? `<div class="section"><div class="spread"><h3>Classement de la soirée</h3><span class="muted small">victoires / parties</span></div>
        <p class="small">Démineurs <b>${S.record.demineurs}</b> – <b>${S.record.saboteurs}</b> Saboteurs</p>${sb}
        ${host ? '<button class="btn ghost block small" data-act="resetScores">Remettre les scores à zéro</button>' : ''}</div>` : ''}
      <div class="section"><h3>Narrateur vocal</h3>
        <p class="muted small">Un seul téléphone suffit : il annonce les manches, chaque câble coupé et le résultat.</p>${voiceBlock()}</div>
      <div class="section">
        ${pub && S.countdownEndsAt ? `<p class="countdown" id="countdown">Démarrage automatique dans <b>${Math.max(0, Math.ceil((S.countdownEndsAt - Date.now()) / 1000))} s</b>…</p>` : ''}
        ${pub && !ok ? `<p class="waiting">En attente de joueurs : ${n} / ${S.limits.min} minimum. La partie démarrera toute seule.</p>` : ''}
        ${host ? `<button class="btn block" data-act="start" ${ok ? '' : 'disabled'}>${pub ? 'Lancer maintenant' : 'Lancer la partie'}</button>` : (pub ? '' : '<p class="waiting">L\'hôte prépare la partie…</p>')}
      </div>
      ${rulesBlock()}
    </section>`;
  }

  function playerRow(p, host) {
    const tags = [
      p.id === S.hostId ? '<span class="tag">hôte</span>' : '',
      p.id === S.you ? '<span class="tag you">toi</span>' : '',
      p.spectator ? '<span class="tag">prochaine partie</span>' : '',
      p.connected ? '' : '<span class="tag">hors ligne</span>',
    ].join('');
    const canKick = host && S.visibility !== 'public' && p.id !== S.you && (S.phase === 'lobby' || S.game?.status !== 'playing');
    return `<li class="${p.connected ? '' : 'off'}"><span class="dot"></span><span class="pname">${esc(p.name)}</span>${tags}
      ${canKick ? `<button class="kick" data-act="kick" data-id="${esc(p.id)}" aria-label="Retirer ${esc(p.name)}">Retirer</button>` : ''}</li>`;
  }

  function board(g) {
    const fuse = Array.from({ length: g.rounds }, (_, i) => `<span class="${i + 1 < g.round ? 'done' : i + 1 === g.round ? 'now' : ''}"></span>`).join('');
    return `<div class="board">
      <div class="spread"><b>Manche ${g.round} sur ${g.rounds}</b><span class="muted small">${g.cutsThisRound} / ${g.order.length} coupes</span></div>
      <div class="fuse" aria-hidden="true">${fuse}</div>
      <div class="stats">
        <div class="stat blue"><span class="muted small">Désamorçages</span><b>${g.defuseFound} / ${g.defuseTotal}</b></div>
        <div class="stat"><span class="muted small">Pince</span><b>${g.cutter === S.you ? 'Toi' : esc(nameOf(g.cutter))}</b></div>
      </div>
    </div>`;
  }

  function myPanel(g) {
    const m = g.me;
    if (!m) return '<p class="waiting">Tu regardes cette partie. Tu joueras à la suivante.</p>';
    if (!ui.peek) return '<button class="peek" data-act="peek">Voir mon camp et mes câbles</button>';
    const c = m.contents;
    const n = c.safe + c.defuse + (c.bomb ? 1 : 0);
    const goal = m.role === 'demineur'
      ? 'Fais couper les câbles de désamorçage. Méfie-toi des menteurs.'
      : 'Fais couper la bombe, ou fais traîner jusqu\'à la fin de la 4e manche.';
    const mine = g.announces[S.you];
    const d = ui.annDefuse ?? mine?.defuse ?? null;
    const b = ui.annBomb ?? mine?.bomb ?? null;
    return `<div class="mine">
      <div class="rolecard ${m.role}"><span class="small">Ton camp</span><h3>${TEAM[m.role]}</h3><span class="small">${goal}</span></div>
      <div><p class="muted small">Tes ${n} câbles (dans un ordre inconnu)</p>
        <div class="contents">${c.safe ? `<span class="chip safe">${ICON.safe}${c.safe} sécurisé${c.safe > 1 ? 's' : ''}</span>` : ''}${c.defuse ? `<span class="chip defuse">${ICON.defuse}${c.defuse} désamorçage${c.defuse > 1 ? 's' : ''}</span>` : ''}${c.bomb ? `<span class="chip bomb">${ICON.bomb}la bombe</span>` : ''}</div></div>
      ${g.status === 'playing' ? `<div class="ann"><p class="small"><b>Ton annonce</b> <span class="muted">(tu peux mentir)</span></p>
        <div class="seg">${Array.from({ length: n + 1 }, (_, k) => `<button data-act="annDefuse" data-v="${k}" class="${d === k ? 'on' : ''}">${k}</button>`).join('')}</div>
        <span class="muted small">désamorçage(s), et la bombe ?</span>
        <div class="seg"><button data-act="annBomb" data-v="0" class="${b === false ? 'on' : ''}">Pas de bombe</button><button data-act="annBomb" data-v="1" class="${b === true ? 'on' : ''}">J'ai la bombe</button></div>
        <button class="btn block" data-act="announce" ${d !== null && b !== null ? '' : 'disabled'}>${mine ? 'Changer mon annonce' : 'Annoncer'}</button></div>` : ''}
      <button class="btn ghost small" data-act="peek">Cacher</button>
    </div>`;
  }

  function saidLine(g, id) {
    const a = g.announces[id];
    if (!a) return '<span class="said">pas encore annoncé</span>';
    return `<span class="said">annonce <b>${a.defuse} désamorçage${a.defuse > 1 ? 's' : ''}</b>, <b>${a.bomb ? 'la bombe' : 'pas de bombe'}</b></span>`;
  }

  function playerRows(g) {
    const canCut = g.status === 'playing' && g.cutter === S.you;
    return g.order.map((id) => {
      const h = g.hands.find((x) => x.id === id);
      const me = id === S.you;
      const cards = Array.from({ length: h.count }, (_, i) => {
        const pick = canCut && !me;
        const sel = ui.sel && ui.sel.target === id && ui.sel.index === i;
        return pick
          ? `<button class="wire pick ${sel ? 'sel' : ''}" data-act="pickWire" data-id="${esc(id)}" data-i="${i}" aria-label="Câble ${i + 1} de ${esc(nameOf(id))}">${ICON.back}</button>`
          : `<span class="wire" aria-hidden="true">${ICON.back}</span>`;
      }).join('');
      return `<div class="prow ${g.cutter === id ? 'cutter' : ''} ${me ? 'me' : ''}">
        <div class="pline"><b>${esc(nameOf(id))}</b>${me ? '<span class="tag you">toi</span>' : ''}${g.cutter === id ? '<span class="pince">pince</span>' : ''}</div>
        ${saidLine(g, id)}
        <div class="cards">${cards}</div>
      </div>`;
    }).join('');
  }

  function cutPanel(g) {
    if (g.status !== 'playing') return '';
    if (g.cutter !== S.you) return `<p class="waiting">${esc(nameOf(g.cutter))} tient la pince… Débattez !</p>`;
    if (!ui.sel) return '<div class="panel"><p class="kicker">Tu tiens la pince</p><p>Touche un câble chez un autre joueur pour le couper.</p></div>';
    return `<div class="panel"><p class="kicker">Tu tiens la pince</p>
      <p>Couper le câble n°${ui.sel.index + 1} de <b>${esc(nameOf(ui.sel.target))}</b> ?</p>
      <button class="btn block danger" data-act="cut">Couper</button></div>`;
  }

  function revealedBlock(g) {
    const now = g.revealed.filter((r) => r.round === g.round);
    return `<div class="section"><h3>Câbles coupés cette manche</h3>
      ${now.length ? `<div class="revealed">${now.map((r) => chip(r.card)).join('')}</div>` : '<p class="muted small">Aucun pour l\'instant.</p>'}</div>`;
  }

  function logBlock(g) {
    const items = g.log.slice().reverse();
    const shown = ui.logOpen ? items : items.slice(0, 4);
    return `<div class="section"><h3>Journal</h3><ol class="log">${shown.map((t) => `<li>${frText(t)}</li>`).join('')}</ol>
      ${items.length > 4 ? `<button class="btn ghost small" data-act="toggleLog">${ui.logOpen ? 'Réduire' : `Tout afficher (${items.length})`}</button>` : ''}</div>`;
  }

  function endBlock(g) {
    const why = { defused: 'Tous les câbles de désamorçage ont été coupés.', bomb: 'La bombe a été coupée !', time: 'Quatre manches sans désamorçage complet.' }[g.reason];
    const title = g.status === 'demineurs' ? 'Les démineurs gagnent !' : 'Les saboteurs gagnent !';
    const mine = g.me ? `<p class="outcome">${g.winners.includes(S.you) ? 'Tu as gagné !' : 'Tu as perdu.'}</p>` : '';
    const list = g.order.map((id) => `<li><span class="pname">${esc(nameOf(id))}</span><span class="${g.roles[id] === 'demineur' ? 'team-d' : 'team-s'}">${TEAM[g.roles[id]]}</span><span class="${g.winners.includes(id) ? 'win' : 'lose'}">${g.winners.includes(id) ? 'gagne' : 'perd'}</span></li>`).join('');
    return `<div class="result ${g.status}"><h2>${title}</h2>${mine}<p>${why}</p></div>
      ${isHost() ? '<button class="btn block" data-act="reset">Nouvelle partie</button>' : `<p class="waiting">${S.visibility === 'public' ? 'Retour au salon public dans quelques secondes…' : 'L\'hôte peut relancer une partie.'}</p>`}
      ${resultExtras()}
      <div class="section"><h3>Les camps</h3><ul class="rlist">${list}</ul>
        ${g.aside?.length ? `<p class="muted small">Carte écartée : ${g.aside.map((r) => TEAM[r]).join(', ')}.</p>` : ''}</div>
      <div class="section"><div class="spread"><h3>Classement de la soirée</h3><span class="muted small">victoires / parties</span></div>
        <p class="small">Démineurs <b>${S.record.demineurs}</b> – <b>${S.record.saboteurs}</b> Saboteurs</p>${scoreboard(g.winners)}</div>`;
  }

  function game() {
    const g = S.game;
    const over = g.status !== 'playing';
    return `<section class="stack">
      ${over ? endBlock(g) : ''}
      ${board(g)}
      ${myPanel(g)}
      ${playerRows(g)}
      ${cutPanel(g)}
      ${revealedBlock(g)}
      ${logBlock(g)}
    </section>`;
  }

  function render() {
    const keep = {};
    app.querySelectorAll('input[id]').forEach((el) => { keep[el.id] = el.value; });
    const focused = document.activeElement?.id;
    app.innerHTML = S
      ? `<header class="bar"><span class="brand"><i aria-hidden="true"></i>Mèche Courte</span><span class="code-chip">${S.visibility === 'public' ? 'Public · ' : ''}${esc(S.code)}</span>
          <button class="btn ghost small" data-act="leave">${ui.leaveArmed ? 'Sûr ?' : 'Quitter'}</button></header>${S.phase === 'lobby' ? lobby() : game()}`
      : home();
    for (const [id, value] of Object.entries(keep)) { const el = document.getElementById(id); if (el) el.value = value; }
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  }

  // Annonces à voix haute : manches, câbles coupés, résultat (une seule fois chacune).
  function narrate(prev) {
    const g = S?.game;
    if (!g) return;
    const start = `${g.order.join('')}`; // identifie la partie
    if (!prev?.game || prev.game.order.join('') !== start || prev.phase !== 'game') {
      voice.once(`start:${start}:${g.log.length}`, `La partie commence. ${nameOf(g.cutter)} tient la pince.`);
    }
    const n = g.revealed.length;
    if (prev?.game && n > prev.game.revealed.length) {
      const r = g.revealed[n - 1];
      const left = g.defuseTotal - g.defuseFound;
      const text = r.card === 'bomb' ? 'Boum ! La bombe a été coupée.'
        : r.card === 'defuse' ? (left ? `Désamorçage ! Plus que ${left}.` : 'Dernier désamorçage !')
          : 'Câble sécurisé.';
      const extra = g.status === 'playing' && g.round !== prev.game.round ? ` Manche ${g.round}. ${NUM[6 - g.round] || ''} câbles chacun.` : '';
      voice.once(`cut:${start}:${n}`, `${text}${extra}`);
    }
    if (g.status !== 'playing' && prev?.game?.status === 'playing') {
      voice.once(`end:${start}:${n}`, g.status === 'demineurs' ? 'Victoire des démineurs !' : 'Victoire des saboteurs !');
    }
  }

  // ---------- actions ----------
  function readName() {
    const el = document.getElementById('name-in');
    const v = el?.value.trim();
    if (!v) { toast('Choisis un pseudo.'); el?.focus(); }
    return v;
  }

  function enterRoom(res, name) {
    session.set({ code: res.code, token: res.token, name });
    LS.set('meche.name', name);
    if (location.pathname !== `/r/${res.code}`) history.replaceState(null, '', `/r/${res.code}`);
  }

  async function doCreate() {
    const name = readName();
    if (!name) return;
    const r = await send('room:create', { name });
    if (r.ok) { enterRoom(r, name); track('room_created'); }
  }

  async function doPublic() {
    const name = readName();
    if (!name) return;
    const s = session.get();
    const r = await send('room:public', { name, code: s?.code, token: s?.token });
    if (r.ok) { enterRoom(r, name); track('public_joined', { created: !!r.created, rejoined: !!r.rejoined }); }
  }

  async function doJoin(codeArg) {
    const name = readName();
    if (!name) return;
    const code = (codeArg || document.getElementById('code-in')?.value || '').trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(code)) return toast('Entre le code à 4 lettres.');
    const s = session.get();
    const r = await send('room:join', { code, name, token: s?.code === code ? s.token : undefined });
    if (r.ok) { enterRoom(r, name); track('player_joined', { via: codeArg ? 'invite' : 'code' }); }
    return undefined;
  }

  async function rejoin(s, quiet) {
    const r = await send('room:join', { code: s.code, name: s.name, token: s.token }, { silent: true });
    if (r.ok) return session.set({ ...s, token: r.token });
    if (r.error.code === 'ROOM_NOT_FOUND') {
      session.clear();
      S = null;
      history.replaceState(null, '', '/');
      if (!quiet) toast("Cette partie n'existe plus.");
      render();
    }
    return undefined;
  }

  function backHome() {
    session.clear();
    S = null;
    ui.leaveArmed = false;
    history.replaceState(null, '', '/');
    render();
  }

  async function share() {
    const url = inviteUrl();
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Mèche Courte', text: `Rejoins ma partie (code ${S.code})`, url });
        track('invite_shared', { method: 'share' });
        return;
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
    try {
      await navigator.clipboard.writeText(url);
      track('invite_shared', { method: 'copy' });
      toast('Lien copié !');
    } catch {
      toast(url);
    }
  }

  const handlers = {
    create: () => doCreate(),
    public: () => doPublic(),
    join: (b) => doJoin(b.dataset.code),
    resume: () => rejoin(session.get(), false),
    share: () => share(),
    leave: async () => {
      if (!ui.leaveArmed) {
        ui.leaveArmed = true;
        render();
        setTimeout(() => { if (ui.leaveArmed) { ui.leaveArmed = false; if (S) render(); } }, 3000);
        return;
      }
      await send('room:leave');
      backHome();
    },
    kick: (b) => send('lobby:kick', { playerId: b.dataset.id }),
    start: () => send('game:start'),
    peek: () => { ui.peek = !ui.peek; render(); },
    annDefuse: (b) => { ui.annDefuse = Number(b.dataset.v); render(); },
    annBomb: (b) => { ui.annBomb = b.dataset.v === '1'; render(); },
    announce: async () => {
      const mine = S.game.announces[S.you];
      const defuse = ui.annDefuse ?? mine?.defuse;
      const bomb = ui.annBomb ?? mine?.bomb;
      const r = await send('game:announce', { announce: { defuse, bomb } });
      if (r.ok) { ui.annDefuse = null; ui.annBomb = null; toast('Annonce faite.'); }
    },
    pickWire: (b) => {
      const target = b.dataset.id;
      const index = Number(b.dataset.i);
      const same = ui.sel && ui.sel.target === target && ui.sel.index === index;
      ui.sel = same ? null : { target, index };
      render();
      if (ui.sel) document.querySelector('.panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    cut: async () => {
      if (!ui.sel) return;
      const r = await send('game:cut', { target: ui.sel.target, index: ui.sel.index });
      if (r.ok) { ui.sel = null; render(); }
    },
    toggleLog: () => { ui.logOpen = !ui.logOpen; render(); },
    reset: () => send('game:reset'),
    resetScores: () => send('scores:reset'),
    voiceToggle: () => {
      voice.set(!voice.enabled());
      if (voice.enabled()) voice.speak('Narrateur activé.', { now: true });
      render();
    },
    voiceTest: () => {
      if (!voice.enabled()) voice.set(true);
      toast('Test de la voix…');
      voice.speak('Bienvenue à Mèche Courte. Qui ment autour de la table ?', {
        now: true,
        onResult: (ok) => { if (!ok) toast('Aucun son : monte le volume, désactive le mode silencieux, ou ouvre le lien dans Safari ou Chrome (pas dans WhatsApp).'); },
      });
      render();
    },
  };

  app.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    e.preventDefault();
    handlers[b.dataset.act]?.(b);
  });
  app.addEventListener('submit', (e) => {
    e.preventDefault();
    if (PATH_CODE) doJoin(PATH_CODE);
    else if (document.getElementById('code-in')?.value.trim()) doJoin();
    else doPublic();
  });

  // Écran allumé pendant la partie (si le navigateur le permet).
  let wakeLock = null;
  async function keepAwake() {
    if (wakeLock || !S || S.phase === 'lobby' || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* refusé : sans gravité */ }
  }
  document.addEventListener('click', keepAwake);
  document.addEventListener('click', () => voice.unlock()); // après les boutons : rien à faire si un bouton a déjà parlé
  document.addEventListener('visibilitychange', keepAwake);

  // ---------- temps réel ----------
  let connTimer = null;
  socket.on('connect', () => {
    clearTimeout(connTimer);
    connEl.hidden = true;
    const s = session.get();
    if (s && (S || s.code === PATH_CODE)) rejoin(s, !S);
  });
  socket.on('disconnect', () => {
    clearTimeout(connTimer);
    connTimer = setTimeout(() => { if (S) connEl.hidden = false; }, 1500);
  });

  socket.on('state', (st) => {
    const prev = S;
    S = st;
    trackPhase(prev, st);
    const g = st.game;
    if (!prev || prev.phase !== st.phase) {
      ui.peek = false;
      ui.leaveArmed = false;
      ui.logOpen = false;
      window.scrollTo(0, 0);
    }
    if (prev?.game?.round !== g?.round) { ui.annDefuse = null; ui.annBomb = null; ui.peek = false; }
    if (prev?.game?.cutter !== g?.cutter || prev?.game?.revealed.length !== g?.revealed.length) ui.sel = null;
    if (g?.status === 'playing' && g.cutter === st.you && prev?.game?.cutter !== st.you) {
      navigator.vibrate?.([120, 80, 120]);
      toast('Tu tiens la pince !');
    }
    render();
    narrate(prev);
  });

  socket.on('public:status', (st) => {
    publicStatus = st;
    const presence = document.getElementById('public-presence');
    if (presence) presence.innerHTML = `<span class="dot"></span>${esc(presenceText())}`;
    const list = document.getElementById('public-list');
    if (list) list.innerHTML = publicListHtml();
  });
  setInterval(() => {
    const el = document.getElementById('countdown');
    if (el && S?.countdownEndsAt) el.innerHTML = `Démarrage automatique dans <b>${Math.max(0, Math.ceil((S.countdownEndsAt - Date.now()) / 1000))} s</b>…`;
  }, 500);

  socket.on('kicked', () => {
    toast("L'hôte t'a retiré de la partie.");
    backHome();
  });

  render();
})();
