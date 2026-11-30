(function () {
  'use strict';

  if (typeof firebaseConfig === 'undefined' || firebaseConfig.apiKey === 'PASTE_HERE') {
    document.querySelector('main').innerHTML =
      '<div class="card">Open <code>firebase-config.js</code> and paste in your Firebase config (see README.md).</div>';
    return;
  }

  // ------------------------------------------------------------------ setup
  const TC = [
    { name: 'Bullet', mins: [1] },
    { name: 'Blitz', mins: [3, 5] },
    { name: 'Rapid', mins: [10, 15] }
  ];
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const GLYPH = { k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F' };
  const FILES = 'abcdefgh';
  const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  firebase.initializeApp(firebaseConfig);
  const auth = firebase.auth();
  const db = firebase.database();
  const SV = firebase.database.ServerValue.TIMESTAMP;

  const S = {
    me: null,
    view: 'join',
    minutes: +localStorage.getItem('chessMins') || 5,
    searching: null,
    queue: null,
    matching: false,
    games: {},
    myGids: new Set(),
    current: null,
    selected: null,
    targets: [],
    players: {},
    incoming: {},
    offset: 0,
    watched: new Set(),
    oppUid: null,
    oppRef: null,
    oppCb: null,
    oppGids: [],
    claiming: new Set(),
    pendingPromo: null,
    miniGid: null
  };
  const refs = {}; // gid -> {r, cb, first, initial}
  const now = () => Date.now() + S.offset;

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => t.classList.remove('show'), 3200);
  }

  // ------------------------------------------------------------------ login
  async function boot() {
    db.ref('.info/serverTimeOffset').on('value', (s) => { S.offset = s.val() || 0; });
    try {
      await auth.signInAnonymously();
    } catch (e) {
      setView('join');
      $('joinErr').textContent = 'Could not sign in (' + e.code + '). Enable Anonymous sign-in in Firebase Authentication.';
      return;
    }
    const saved = localStorage.getItem('chessName');
    if (saved && (await login(saved, true))) return;
    setView('join');
  }

  async function login(name, silent) {
    if (!NAME_RE.test(name)) {
      if (!silent) $('joinErr').textContent = '3-16 letters, numbers or underscores.';
      return false;
    }
    const uid = auth.currentUser.uid;
    let r;
    try {
      r = await db.ref('usernames/' + name.toLowerCase()).transaction((c) => (c === null || c === uid ? uid : undefined));
    } catch (e) {
      if (!silent) $('joinErr').textContent = 'Error: ' + e.message;
      return false;
    }
    if (!r.committed) {
      if (!silent) $('joinErr').textContent = 'That name is taken, try another.';
      else localStorage.removeItem('chessName');
      return false;
    }
    localStorage.setItem('chessName', name);
    S.me = { uid, name };
    startSession();
    return true;
  }

  function startSession() {
    const uid = S.me.uid;
    const pRef = db.ref('players/' + uid);
    db.ref('.info/connected').on('value', (s) => {
      if (s.val()) {
        pRef.onDisconnect().update({ online: false, lastSeen: SV });
        pRef.update({ name: S.me.name, online: true, lastSeen: SV });
      }
    });

    db.ref('players').on('value', (s) => { S.players = s.val() || {}; render(); });

    db.ref('challenges/' + uid).on('value', (s) => {
      const next = s.val() || {};
      Object.keys(next).forEach((k) => {
        if (!S.incoming[k]) toast('New challenge from ' + next[k].fromName);
      });
      S.incoming = next;
      render();
    });

    const ug = db.ref('userGames/' + uid);
    let ready = false;
    ug.on('child_added', (s) => { S.myGids.add(s.key); subGame(s.key, !ready); });
    ug.on('child_removed', (s) => {
      S.myGids.delete(s.key);
      unsubGame(s.key);
      if (S.current === s.key) { S.current = null; setView('lobby'); }
      render();
    });
    ug.once('value', () => { ready = true; });

    setInterval(tick, 200);
    setView('lobby');
  }

  // ------------------------------------------------------------------ game subscriptions
  function subGame(gid, initial) {
    if (refs[gid]) return;
    const o = { r: db.ref('games/' + gid), first: true, initial };
    o.cb = o.r.on('value', (s) => {
      const g = s.val();
      if (g) S.games[gid] = g; else delete S.games[gid];
      if (o.first) {
        o.first = false;
        if (g && !o.initial && S.myGids.has(gid) && g.status === 'active') onNewGame(gid, g);
      }
      render();
    });
    refs[gid] = o;
  }

  function unsubGame(gid) {
    const o = refs[gid];
    if (o) { o.r.off('value', o.cb); delete refs[gid]; }
    delete S.games[gid];
  }

  function onNewGame(gid, g) {
    if (S.searching) stopSearch();
    const opp = g.white.uid === S.me.uid ? g.black.name : g.white.name;
    if (S.view === 'lobby' || !S.current) openGame(gid);
    else toast('New game vs ' + opp + ' started');
  }

  function updateWatch() {
    const g = S.games[S.current];
    let oppUid = null;
    if (S.view === 'game' && g) oppUid = g.white.uid === S.me.uid ? g.black.uid : g.white.uid;
    if (S.oppUid === oppUid) return;
    if (S.oppRef) S.oppRef.off('value', S.oppCb);
    S.oppUid = oppUid;
    S.oppGids = [];
    S.oppRef = null;
    if (oppUid) {
      S.oppRef = db.ref('userGames/' + oppUid);
      S.oppCb = S.oppRef.on('value', (s) => { S.oppGids = Object.keys(s.val() || {}); syncWatched(); render(); });
    } else {
      syncWatched();
    }
  }

  function syncWatched() {
    const need = new Set(S.oppGids.filter((id) => !S.myGids.has(id)));
    S.watched.forEach((gid) => {
      if (!need.has(gid)) {
        S.watched.delete(gid);
        if (!S.myGids.has(gid)) unsubGame(gid);
      }
    });
    need.forEach((gid) => {
      if (!refs[gid]) subGame(gid, true);
      S.watched.add(gid);
    });
  }

  // ------------------------------------------------------------------ helpers
  function colorOf(g) { return g.white.uid === S.me.uid ? 'w' : g.black.uid === S.me.uid ? 'b' : null; }
  function isMine(g) { return colorOf(g) !== null; }
  function oppOf(g) { return colorOf(g) === 'w' ? g.black : g.white; }

  function rem(g, side) {
    let t = side === 'w' ? g.wTime : g.bTime;
    if (g.status === 'active' && (g.moveCount || 0) >= 2 && g.turn === side) t -= now() - g.lastMoveAt;
    return Math.max(0, t);
  }

  function fmt(ms) {
    const s = ms / 1000;
    if (s < 10) return '0:0' + s.toFixed(1);
    const m = Math.floor(s / 60);
    return m + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  }

  function resultText(g) {
    const R = { checkmate: 'by checkmate', resignation: 'by resignation', timeout: 'on time', abandonment: 'by abandonment' };
    const D = { stalemate: 'stalemate', agreement: 'by agreement', insufficient: 'insufficient material', '50-move': '50-move rule' };
    if (g.result === '1/2-1/2') return 'Draw (' + (D[g.reason] || 'draw') + ')';
    const w = g.result === '1-0' ? g.white.name : g.black.name;
    return w + ' won ' + (R[g.reason] || '');
  }

  // ------------------------------------------------------------------ creating games
  async function createGame(opp, minutes) {
    const gid = db.ref('games').push().key;
    const meWhite = Math.random() < 0.5;
    const meP = { uid: S.me.uid, name: S.me.name };
    const ms = minutes * 60000;
    await db.ref('games/' + gid).set({
      white: meWhite ? meP : opp,
      black: meWhite ? opp : meP,
      minutes,
      fen: START,
      moves: '',
      moveCount: 0,
      turn: 'w',
      wTime: ms,
      bTime: ms,
      lastMoveAt: now(),
      createdAt: SV,
      status: 'active'
    });
    await db.ref('userGames/' + S.me.uid + '/' + gid).set(true);
    await db.ref('userGames/' + opp.uid + '/' + gid).set(true);
    return gid;
  }

  // ------------------------------------------------------------------ challenges
  async function sendChallenges(names) {
    names = names.map((n) => n.trim()).filter(Boolean);
    if (!names.length) return;
    for (const n of names) {
      if (!NAME_RE.test(n)) { toast('"' + n + '" is not a valid username'); continue; }
      if (n.toLowerCase() === S.me.name.toLowerCase()) { toast("You can't challenge yourself"); continue; }
      const snap = await db.ref('usernames/' + n.toLowerCase()).once('value');
      if (!snap.exists()) { toast('No player named ' + n); continue; }
      await db.ref('challenges/' + snap.val() + '/' + S.me.uid).set({ fromName: S.me.name, minutes: S.minutes, ts: SV });
      toast('Challenge sent to ' + n + ' (' + S.minutes + ' min)');
    }
    $('challengeInput').value = '';
  }

  async function acceptChallenge(fromUid) {
    const c = S.incoming[fromUid];
    if (!c) return;
    await db.ref('challenges/' + S.me.uid + '/' + fromUid).remove();
    const gid = await createGame({ uid: fromUid, name: c.fromName }, c.minutes);
    openGame(gid);
  }

  // ------------------------------------------------------------------ random matchmaking
  function startSearch() {
    if (S.searching) return;
    const m = S.minutes;
    const q = db.ref('queue/' + m);
    const mine = q.child(S.me.uid);
    S.searching = m;
    S.queue = { q, mine, cb: null };
    mine.set({ name: S.me.name, ts: SV });
    mine.onDisconnect().remove();
    S.queue.cb = q.on('value', (s) => tryMatch(s));
    render();
  }

  function stopSearch() {
    if (!S.searching) return;
    const { q, mine, cb } = S.queue;
    q.off('value', cb);
    mine.onDisconnect().cancel();
    mine.remove();
    S.searching = null;
    S.queue = null;
    render();
  }

  // Only the player with the larger uid claims, so two players never claim each other at once.
  async function tryMatch(snap) {
    if (S.matching || !S.searching) return;
    const q = snap.val() || {};
    if (!q[S.me.uid]) return;
    const cands = Object.keys(q).filter((u) => u < S.me.uid).sort((a, b) => (q[a].ts || 0) - (q[b].ts || 0));
    if (!cands.length) return;
    S.matching = true;
    const m = S.searching;
    const { q: qr, mine } = S.queue;
    try {
      for (const u of cands) {
        const a = await mine.transaction((c) => (c === null ? undefined : null));
        if (!a.committed) return; // someone else already claimed me
        const b = await qr.child(u).transaction((c) => (c === null ? undefined : null));
        if (b.committed) {
          const gid = await createGame({ uid: u, name: q[u].name }, m);
          stopSearch();
          openGame(gid);
          return;
        }
        await mine.set({ name: S.me.name, ts: SV });
      }
    } catch (e) {
      toast('Matchmaking error: ' + e.message);
    } finally {
      S.matching = false;
      if (S.searching && S.queue) {
        const qq = S.queue.q;
        setTimeout(() => { if (S.searching) qq.once('value', tryMatch); }, 400);
      }
    }
  }

  // ------------------------------------------------------------------ game actions
  function sendMove(gid, from, to, promo) {
    db.ref('games/' + gid).transaction((g) => {
      if (!g || g.status !== 'active') return;
      const mc = colorOf(g);
      const ch = new Chess(g.fen);
      if (!mc || ch.turn() !== mc) return;
      const t = now();
      let wT = g.wTime, bT = g.bTime;
      if ((g.moveCount || 0) >= 2) {
        const el = Math.max(0, t - g.lastMoveAt);
        if (mc === 'w') wT -= el; else bT -= el;
      }
      if ((mc === 'w' ? wT : bT) <= 0) {
        g.status = 'over';
        g.result = mc === 'w' ? '0-1' : '1-0';
        g.reason = 'timeout';
        if (mc === 'w') g.wTime = 0; else g.bTime = 0;
        return g;
      }
      const mv = ch.move({ from, to, promotion: promo || 'q' });
      if (!mv) return;
      g.fen = ch.fen();
      g.moves = (g.moves ? g.moves + ' ' : '') + mv.san;
      g.moveCount = (g.moveCount || 0) + 1;
      g.turn = ch.turn();
      g.wTime = wT;
      g.bTime = bT;
      g.lastMoveAt = t;
      g.lastMove = { from: mv.from, to: mv.to };
      delete g.drawOffer;
      if (ch.in_checkmate()) {
        g.status = 'over';
        g.result = mc === 'w' ? '1-0' : '0-1';
        g.reason = 'checkmate';
      } else if (ch.in_draw()) {
        g.status = 'over';
        g.result = '1/2-1/2';
        g.reason = ch.in_stalemate() ? 'stalemate' : ch.insufficient_material() ? 'insufficient' : '50-move';
      }
      return g;
    }).catch((e) => toast('Move failed: ' + e.message));
  }

  function endTx(gid, fn) {
    return db.ref('games/' + gid).transaction((g) => {
      if (!g || g.status !== 'active') return;
      return fn(g) || undefined;
    });
  }

  function resign(gid) {
    endTx(gid, (g) => {
      const mc = colorOf(g);
      if (!mc) return;
      g.status = 'over'; g.result = mc === 'w' ? '0-1' : '1-0'; g.reason = 'resignation'; delete g.drawOffer;
      return g;
    });
  }
  function offerDraw(gid) {
    endTx(gid, (g) => { if (!colorOf(g) || g.drawOffer) return; g.drawOffer = S.me.uid; return g; });
  }
  function acceptDraw(gid) {
    endTx(gid, (g) => {
      if (!colorOf(g) || !g.drawOffer || g.drawOffer === S.me.uid) return;
      g.status = 'over'; g.result = '1/2-1/2'; g.reason = 'agreement'; delete g.drawOffer;
      return g;
    });
  }
  function declineDraw(gid) {
    endTx(gid, (g) => { if (!colorOf(g) || !g.drawOffer || g.drawOffer === S.me.uid) return; delete g.drawOffer; return g; });
  }
  function claimTimeout(gid) {
    return endTx(gid, (g) => {
      if (!colorOf(g) || (g.moveCount || 0) < 2) return;
      const side = g.turn;
      if (rem(g, side) > 0) return;
      if (side === 'w') g.wTime = 0; else g.bTime = 0;
      g.status = 'over'; g.result = side === 'w' ? '0-1' : '1-0'; g.reason = 'timeout'; delete g.drawOffer;
      return g;
    });
  }
  function claimAbandon(gid) {
    endTx(gid, (g) => {
      const mc = colorOf(g);
      if (!mc) return;
      g.status = 'over'; g.result = mc === 'w' ? '1-0' : '0-1'; g.reason = 'abandonment'; delete g.drawOffer;
      return g;
    });
  }

  // ------------------------------------------------------------------ views
  function setView(v) {
    S.view = v;
    ['join', 'lobby', 'game'].forEach((id) => $(id).classList.toggle('hidden', id !== v));
    render();
  }

  function openGame(gid) {
    S.current = gid;
    S.selected = null;
    S.targets = [];
    $('promo').classList.add('hidden');
    setView('game');
  }

  function render() {
    if (!S.me) return;
    $('whoami').innerHTML = esc(S.me.name) + ' &middot; <a data-act="changeName">change name</a>';
    updateWatch();
    if (S.view === 'lobby') renderLobby();
    else if (S.view === 'game') renderGame();
    renderMini();
    updateTitle();
  }

  function updateTitle() {
    let n = 0;
    S.myGids.forEach((id) => {
      const g = S.games[id];
      if (g && g.status === 'active' && new Chess(g.fen).turn() === colorOf(g)) n++;
    });
    document.title = n ? '(' + n + ') Your move - Chess' : 'Chess';
  }

  function renderLobby() {
    $('timePills').innerHTML = TC.map((g) =>
      '<div class="pg"><span class="pgl">' + g.name + '</span>' +
      g.mins.map((m) => '<button class="pill' + (S.minutes === m ? ' on' : '') + '" data-act="pill" data-m="' + m + '">' + m + ' min</button>').join('') +
      '</div>').join('');
    $('btnRandom').classList.toggle('hidden', !!S.searching);
    $('searching').classList.toggle('hidden', !S.searching);
    if (S.searching) $('searchTxt').textContent = 'Searching for a ' + S.searching + ' min opponent...';

    const inc = Object.entries(S.incoming).filter(([, c]) => !c.ts || now() - c.ts < 15 * 60000);
    $('incoming').innerHTML = inc.length
      ? inc.map(([uid, c]) =>
        '<div class="item"><span><b>' + esc(c.fromName) + '</b> &middot; ' + c.minutes + ' min</span><span>' +
        '<button class="primary" data-act="accept" data-from="' + uid + '">Accept</button> ' +
        '<button data-act="decline" data-from="' + uid + '">Decline</button></span></div>').join('')
      : '<div class="muted">No challenges right now.</div>';

    const list = [...S.myGids].map((id) => [id, S.games[id]]).filter(([, g]) => g)
      .sort((a, b) => (a[1].status === 'active' ? 0 : 1) - (b[1].status === 'active' ? 0 : 1));
    $('myGames').innerHTML = list.length
      ? list.map(([id, g]) => {
        const mc = colorOf(g);
        let st;
        if (g.status === 'active') st = new Chess(g.fen).turn() === mc ? '<b class="yourmove">Your move</b>' : 'Waiting';
        else st = esc(resultText(g));
        return '<div class="item"><span><b>' + esc(oppOf(g).name) + '</b> &middot; ' + g.minutes + ' min &middot; ' + st + '</span><span>' +
          '<button data-act="open" data-gid="' + id + '">Open</button>' +
          (g.status === 'over' ? ' <button data-act="dismiss" data-gid="' + id + '" title="Remove">&times;</button>' : '') +
          '</span></div>';
      }).join('')
      : '<div class="muted">No games yet.</div>';

    const online = Object.entries(S.players).filter(([uid, p]) => uid !== S.me.uid && p.online === true);
    $('online').innerHTML = online.length
      ? online.map(([, p]) =>
        '<div class="item"><span>' + esc(p.name) + '</span><button data-act="challengeUser" data-name="' + esc(p.name) + '">Challenge</button></div>').join('')
      : '<div class="muted">Nobody else is online.</div>';
  }

  function renderGame() {
    const g = S.games[S.current];
    if (!g) { $('status').textContent = 'Loading...'; return; }
    const mc = colorOf(g);
    const flip = mc === 'b';
    const ch = new Chess(g.fen);
    const active = g.status === 'active';
    const myTurn = active && ch.turn() === mc;
    if (!myTurn) { S.selected = null; S.targets = []; }

    // tabs when playing several games
    const tabIds = [...S.myGids].filter((id) => S.games[id] && (S.games[id].status === 'active' || id === S.current));
    $('tabs').innerHTML = tabIds.length > 1
      ? tabIds.map((id) => {
        const tg = S.games[id];
        const yt = tg.status === 'active' && new Chess(tg.fen).turn() === colorOf(tg);
        return '<button class="tab' + (id === S.current ? ' on' : '') + '" data-act="tab" data-gid="' + id + '">' +
          (yt ? '&#9679; ' : '') + 'vs ' + esc(oppOf(tg).name) + '</button>';
      }).join('')
      : '';

    const topC = flip ? 'w' : 'b';
    const botC = flip ? 'b' : 'w';
    const nm = (c) => '<span class="dot ' + c + '"></span>' + esc(c === 'w' ? g.white.name : g.black.name) + (colorOf(g) === c ? ' (you)' : '');
    $('nameTop').innerHTML = nm(topC);
    $('nameBot').innerHTML = nm(botC);

    renderBoard($('board'), g.fen, { flip, coords: true, lastMove: g.lastMove, selected: S.selected, targets: S.targets });

    let st;
    if (!active) st = resultText(g);
    else st = (myTurn ? 'Your move' : mc ? "Opponent's move" : (ch.turn() === 'w' ? "White's move" : "Black's move")) + (ch.in_check() ? ' - check!' : '');
    if (active && (g.moveCount || 0) < 2) st += ' (clock starts after both sides move)';
    $('status').textContent = st;

    let banner = '';
    if (active && g.drawOffer) {
      banner = g.drawOffer === S.me.uid
        ? '<div class="banner">Draw offer sent...</div>'
        : '<div class="banner">' + esc(oppOf(g).name) + ' offers a draw <button class="primary" data-act="acceptDraw">Accept</button> <button data-act="declineDraw">Decline</button></div>';
    }
    $('drawBanner').innerHTML = banner;

    const opp = mc ? S.players[oppOf(g).uid] : null;
    const gone = active && opp && opp.online === false && now() - (opp.lastSeen || 0) > 90000;
    $('gone').innerHTML = gone
      ? '<div class="banner">' + esc(oppOf(g).name) + ' seems to have left. <button data-act="claimWin">Claim win</button></div>'
      : '';

    $('btnResign').classList.toggle('hidden', !(active && mc));
    $('btnDraw').classList.toggle('hidden', !(active && mc));
    $('btnDraw').disabled = !!g.drawOffer;

    const mv = (g.moves || '').split(' ').filter(Boolean);
    let out = '';
    mv.forEach((m, i) => { out += (i % 2 === 0 ? '<span class="mn">' + (i / 2 + 1) + '.</span> ' : '') + m + ' '; });
    const mEl = $('moves');
    const atBottom = mEl.scrollTop + mEl.clientHeight >= mEl.scrollHeight - 20;
    mEl.innerHTML = out || '<span class="muted">No moves yet.</span>';
    if (atBottom) mEl.scrollTop = mEl.scrollHeight;
  }

  function renderBoard(el, fen, o) {
    const ch = new Chess(fen);
    const bd = ch.board();
    let kingSq = null;
    if (ch.in_check()) {
      for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
        const p = bd[r][c];
        if (p && p.type === 'k' && p.color === ch.turn()) kingSq = FILES[c] + (8 - r);
      }
    }
    let html = '';
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) {
        const r = o.flip ? 7 - i : i;
        const c = o.flip ? 7 - j : j;
        const s = FILES[c] + (8 - r);
        const p = bd[r][c];
        const cls = ['sq', (r + c) % 2 ? 'dark' : 'light'];
        if (o.lastMove && (o.lastMove.from === s || o.lastMove.to === s)) cls.push('last');
        if (o.selected === s) cls.push('sel');
        const t = o.targets && o.targets.find((x) => x.to === s);
        if (t) { cls.push('target'); if (t.cap) cls.push('cap'); }
        if (kingSq === s) cls.push('check');
        html += '<div class="' + cls.join(' ') + '" data-sq="' + s + '">' +
          (p ? '<span class="p ' + p.color + '">' + GLYPH[p.type] + '\uFE0E</span>' : '') +
          (o.coords && j === 0 ? '<i class="rk">' + (8 - r) + '</i>' : '') +
          (o.coords && i === 7 ? '<i class="fl">' + FILES[c] + '</i>' : '') +
          '</div>';
      }
    }
    el.innerHTML = html;
  }

  // The small bottom-right board: your other game if you have one (click to switch),
  // otherwise the other game your opponent is playing (read-only).
  function renderMini() {
    const el = $('mini');
    const g0 = S.games[S.current];
    S.miniGid = null;
    if (S.view !== 'game' || !g0) { el.classList.add('hidden'); return; }
    let pick = null, mine = false;
    const other = [...S.myGids].find((id) => id !== S.current && S.games[id] && S.games[id].status === 'active');
    if (other) { pick = other; mine = true; }
    else {
      pick = [...S.watched].find((id) => S.games[id] && S.games[id].status === 'active' && !isMine(S.games[id])) || null;
    }
    if (!pick) { el.classList.add('hidden'); return; }
    const g = S.games[pick];
    let label, flip;
    if (mine) {
      flip = colorOf(g) === 'b';
      const yt = new Chess(g.fen).turn() === colorOf(g);
      label = 'Your other game vs <b>' + esc(oppOf(g).name) + '</b>' + (yt ? ' <b class="yourmove">- your move!</b>' : '');
    } else {
      flip = g.black.uid === S.oppUid;
      label = 'Watching: <b>' + esc(g.white.name) + '</b> vs <b>' + esc(g.black.name) + '</b>';
    }
    el.innerHTML = '<div class="minilabel">' + label + '</div><div class="board" id="miniBoard"></div><div class="miniclk" id="miniClk"></div>';
    renderBoard($('miniBoard'), g.fen, { flip, lastMove: g.lastMove });
    el.dataset.gid = pick;
    el.dataset.mine = mine ? '1' : '0';
    el.classList.remove('hidden');
    S.miniGid = pick;
    tick();
  }

  // ------------------------------------------------------------------ clocks
  let tickN = 0;
  function setClock(id, g, side) {
    const el = $(id);
    if (!el) return;
    const t = rem(g, side);
    el.textContent = fmt(t);
    el.classList.toggle('active', g.status === 'active' && g.turn === side);
    el.classList.toggle('low', g.status === 'active' && t < 10000);
  }

  function tick() {
    const g = S.games[S.current];
    if (S.view === 'game' && g) {
      const flip = colorOf(g) === 'b';
      setClock('clkTop', g, flip ? 'w' : 'b');
      setClock('clkBot', g, flip ? 'b' : 'w');
    }
    const mg = S.miniGid && S.games[S.miniGid];
    if (mg && $('miniClk')) $('miniClk').textContent = 'W ' + fmt(rem(mg, 'w')) + '  |  B ' + fmt(rem(mg, 'b'));

    for (const id of S.myGids) {
      const g2 = S.games[id];
      if (g2 && g2.status === 'active' && (g2.moveCount || 0) >= 2 && !S.claiming.has(id) && rem(g2, g2.turn) <= 0) {
        S.claiming.add(id);
        claimTimeout(id).catch(() => {}).then(() => setTimeout(() => S.claiming.delete(id), 3000));
      }
    }
    if (++tickN % 25 === 0) render(); // refresh "opponent left" banner etc.
  }

  // ------------------------------------------------------------------ input
  function onSquare(s) {
    const g = S.games[S.current];
    if (!g || g.status !== 'active') return;
    const mc = colorOf(g);
    if (!mc) return;
    const ch = new Chess(g.fen);
    if (ch.turn() !== mc) return;
    if (S.selected && S.targets.some((t) => t.to === s)) {
      const mv = ch.moves({ square: S.selected, verbose: true }).find((m) => m.to === s);
      if (mv && mv.flags.indexOf('p') !== -1) {
        S.pendingPromo = { gid: S.current, from: S.selected, to: s };
        showPromo(mc);
        return;
      }
      sendMove(S.current, S.selected, s);
      S.selected = null; S.targets = [];
      return;
    }
    const p = ch.get(s);
    if (p && p.color === mc) {
      S.selected = s;
      S.targets = ch.moves({ square: s, verbose: true }).map((m) => ({ to: m.to, cap: m.flags.indexOf('c') !== -1 || m.flags.indexOf('e') !== -1 }));
    } else {
      S.selected = null; S.targets = [];
    }
    renderGame();
  }

  function showPromo(color) {
    const m = $('promo');
    m.innerHTML = '<div class="promobox">' +
      ['q', 'r', 'b', 'n'].map((p) => '<button data-act="promo" data-p="' + p + '"><span class="p ' + color + '">' + GLYPH[p] + '\uFE0E</span></button>').join('') +
      '<button data-act="promoCancel">&times;</button></div>';
    m.classList.remove('hidden');
  }

  $('board').addEventListener('click', (e) => {
    const el = e.target.closest('.sq');
    if (el) onSquare(el.dataset.sq);
  });
  $('mini').addEventListener('click', () => {
    const el = $('mini');
    if (el.dataset.mine === '1') openGame(el.dataset.gid);
  });

  async function doJoin() {
    $('joinErr').textContent = '';
    const name = $('nameInput').value.trim();
    if (!auth.currentUser) { $('joinErr').textContent = 'Still connecting, try again in a second.'; return; }
    await login(name, false);
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const d = b.dataset;
    switch (d.act) {
      case 'join': doJoin(); break;
      case 'pill': S.minutes = +d.m; localStorage.setItem('chessMins', d.m); renderLobby(); break;
      case 'random': startSearch(); break;
      case 'cancel': stopSearch(); break;
      case 'challenge': sendChallenges($('challengeInput').value.split(/[\s,]+/)); break;
      case 'challengeUser': sendChallenges([d.name]); break;
      case 'accept': acceptChallenge(d.from); break;
      case 'decline': db.ref('challenges/' + S.me.uid + '/' + d.from).remove(); break;
      case 'open': case 'tab': openGame(d.gid); break;
      case 'dismiss': db.ref('userGames/' + S.me.uid + '/' + d.gid).remove(); break;
      case 'back': {
        const g = S.games[S.current];
        const gid = S.current;
        S.current = null;
        setView('lobby');
        if (g && g.status === 'over') db.ref('userGames/' + S.me.uid + '/' + gid).remove();
        break;
      }
      case 'resign': if (confirm('Resign this game?')) resign(S.current); break;
      case 'draw': offerDraw(S.current); break;
      case 'acceptDraw': acceptDraw(S.current); break;
      case 'declineDraw': declineDraw(S.current); break;
      case 'claimWin': claimAbandon(S.current); break;
      case 'promo': {
        const pp = S.pendingPromo;
        $('promo').classList.add('hidden');
        S.pendingPromo = null;
        if (pp) { sendMove(pp.gid, pp.from, pp.to, d.p); S.selected = null; S.targets = []; }
        break;
      }
      case 'promoCancel': $('promo').classList.add('hidden'); S.pendingPromo = null; break;
      case 'changeName':
        if (confirm('Pick a different username? Your current name will be released.')) {
          db.ref('usernames/' + S.me.name.toLowerCase()).remove().catch(() => {}).then(() => {
            localStorage.removeItem('chessName');
            location.reload();
          });
        }
        break;
    }
  });

  $('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
  $('challengeInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendChallenges($('challengeInput').value.split(/[\s,]+/));
  });

  boot();
})();
