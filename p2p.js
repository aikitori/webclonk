// Serverless mode: no relay server, games are found and connected through public Nostr relays.
//
// The host's browser runs the relay logic of web/server/server.js itself (the "hub"): it hands out
// virtual addresses and forwards connections. Every guest has one WebRTC data channel to the host
// and speaks the usual relay protocol over it, so the engine side (web/net.js, netio_ws.cpp) stays
// the same. Guest-to-guest connections go through the host, like they go through the server.
//
// Nostr carries only two things: a game announcement (replaceable event, refreshed while the game
// is open) and the WebRTC offer/answer, encrypted for the other side. Without a direct WebRTC path
// (no TURN server) a guest cannot join.
(function () {
  'use strict';
  var NS = window.WebClonkNostr;
  var RELAYS = window.WEBCLONK_RELAYS || ['wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom',
    'wss://relay.nostr.net', 'wss://offchain.pub'];
  var ICE = window.WEBCLONK_ICE || [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  var KIND_SIGNAL = 25419, KIND_GAME = 30078, TAG = 'webclonk-1';
  var ANNOUNCE_EVERY = 10, GAME_TTL = 45, MAX_GUESTS = 15;
  var pool = null;

  function getPool() { return pool || (pool = new NS.Pool(RELAYS)); }
  function now() { return Math.floor(Date.now() / 1000); }

  function sendSignal(sk, to, msg) {
    return NS.encrypt(sk, to, JSON.stringify(msg))
      .then(function (c) { return NS.finishEvent({ kind: KIND_SIGNAL, tags: [['p', to]], content: c }, sk); })
      .then(function (ev) { getPool().publish(ev); });
  }
  function listenSignals(sk, onMsg) {
    var pk = NS.getPublicKey(sk);
    return getPool().subscribe([{ kinds: [KIND_SIGNAL], '#p': [pk], since: now() - 30 }], function (ev) {
      NS.decrypt(sk, ev.pubkey, ev.content).then(function (t) { onMsg(ev.pubkey, JSON.parse(t)); }).catch(function () { });
    });
  }
  // one offer/answer with all candidates instead of trickling them over Nostr
  function gathered(pc, ms) {
    return new Promise(function (resolve) {
      if (pc.iceGatheringState === 'complete') return resolve();
      var t = setTimeout(resolve, ms);
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
    });
  }
  function desc(d) { return { type: d.type, sdp: d.sdp }; }
  function frame(data) { // ArrayBuffer holding exactly this message
    if (data instanceof ArrayBuffer) return data;
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data.buffer : data.slice().buffer;
  }

  // A socket as web/net.js expects it (WebSocket-like: send, close, onopen/onmessage/onclose).
  function Sock(send, close) {
    var s = this;
    this.binaryType = 'arraybuffer';
    this.send = send; this.close = close;
    this.onopen = this.onmessage = this.onclose = null;
    setTimeout(function () { if (s.onopen) s.onopen(); }, 0);
  }

  // ---- lobby ----
  function watchGames(cb) {
    var games = {};
    function emit() {
      var t = now();
      cb(Object.keys(games).map(function (k) { return games[k]; })
        .filter(function (g) { return !g.closed && t - g.at < GAME_TTL; })
        .sort(function (a, b) { return b.created - a.created; }));
    }
    var unsub = getPool().subscribe([{ kinds: [KIND_GAME], '#t': [TAG], since: now() - GAME_TTL }], function (ev) {
      var g; try { g = JSON.parse(ev.content); } catch (e) { return; }
      var old = games[ev.pubkey];
      if (old && old.at > ev.created_at) return;
      games[ev.pubkey] = {
        id: String(g.id || ''), host: ev.pubkey, title: String(g.title || 'Neues Spiel'), state: String(g.state || 'Lobby'),
        clients: g.clients | 0, joinable: !!g.joinable, closed: !!g.closed, created: g.created || ev.created_at, at: ev.created_at,
      };
      emit();
    });
    var timer = setInterval(emit, 5000);
    emit();
    return function () { unsub(); clearInterval(timer); };
  }

  // ---- host: the hub ----
  function Hub() {
    var hub = this;
    this.sk = NS.generateSecretKey();
    this.pk = NS.getPublicKey(this.sk);
    this.id = this.pk.slice(0, 12);
    this.created = now();
    this.eps = new Set(); this.byIp = {}; this.conns = {}; this.nextConn = 1; this.nextIp = 1;
    this.reference = null; this.guests = {}; this.closed = false;

    // the host's own engine: a loopback socket
    var ep = this.localEp = this._endpoint(function (data) {
      var d = typeof data === 'string' ? data : frame(data);
      Promise.resolve().then(function () { if (hub.local.onmessage) hub.local.onmessage({ data: d }); });
    });
    this.local = new Sock(function (data) { hub._recv(ep, data); }, function () { hub.close(); });

    this.unsub = listenSignals(this.sk, function (from, m) { if (m.t === 'offer' && m.game === hub.id) hub._offer(from, m); });
    this.announceTimer = setInterval(function () { hub._announce(); }, ANNOUNCE_EVERY * 1000);
    window.addEventListener('pagehide', function () { hub.close(); });
  }
  Hub.prototype._endpoint = function (deliver) {
    var ep = { ip: null, port: 0, conns: new Set(), deliver: deliver, dropped: false };
    this.eps.add(ep);
    return ep;
  };
  Hub.prototype._send = function (ep, msg) { ep.deliver(JSON.stringify(msg)); };
  Hub.prototype._summary = function () {
    var ref = this.reference || '';
    var field = function (re) { var m = ref.match(re); return m ? m[1] : null; };
    var clients = 0;
    this.eps.forEach(function (e) { if (e.ip) clients++; });
    return { id: this.id, title: field(/^\s*Title="?([^"\r\n]*)"?\s*$/m) || 'Neues Spiel',
             state: field(/^\s*State=(\w+)/m) || 'Lobby', clients: clients, joinable: !!this.reference, created: this.created };
  };
  Hub.prototype._announce = function (closed) {
    var c = this._summary();
    if (closed) c.closed = true;
    var key = JSON.stringify(c);
    // refresh at least every ANNOUNCE_EVERY seconds, changes at most every 3 s
    if (!closed && key === this.lastAnnounce && now() - this.lastAnnounceAt < ANNOUNCE_EVERY - 1) return;
    if (!closed && key !== this.lastAnnounce && now() - (this.lastAnnounceAt || 0) < 3) return;
    this.lastAnnounce = key; this.lastAnnounceAt = now();
    NS.finishEvent({ kind: KIND_GAME, content: key,
      tags: [['d', 'webclonk'], ['t', TAG], ['expiration', String(now() + (closed ? 5 : GAME_TTL + 15))]] }, this.sk)
      .then(function (ev) { getPool().publish(ev); });
  };
  Hub.prototype._recv = function (ep, data) {
    if (ep.dropped) return;
    if (typeof data !== 'string') {
      var u = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      if (!ep.ip || u.length < 4) return;
      var id = new DataView(u.buffer, u.byteOffset, 4).getUint32(0, true), c = this.conns[id];
      if (!c || (c.a !== ep && c.b !== ep)) return;
      (c.a === ep ? c.b : c.a).deliver(u);
      return;
    }
    var m; try { m = JSON.parse(data); } catch (e) { return; }
    if (m.t === 'getref') return this._send(ep, { t: 'refdata', data: this.reference });
    if (!ep.ip) {
      if (m.t !== 'hello') return;
      var port = m.port | 0;
      if (port <= 0 || port > 65535) return;
      ep.ip = '10.77.' + Math.floor(this.nextIp / 250) % 250 + '.' + ((this.nextIp % 250) + 1); this.nextIp++;
      ep.port = port;
      this.byIp[ep.ip] = ep;
      this._send(ep, { t: 'welcome', ip: ep.ip, game: this.id });
      this._announce();
      return;
    }
    switch (m.t) {
      case 'connect': {
        var parts = String(m.to || '').split(':'), target = this.byIp[parts[0]];
        if (!target || target.port !== (parts[1] | 0) || target === ep)
          return this._send(ep, { t: 'connfail', req: m.req | 0, to: m.to, reason: 'connection refused' });
        var cid = this.nextConn++;
        this.conns[cid] = { a: ep, b: target };
        ep.conns.add(cid); target.conns.add(cid);
        this._send(target, { t: 'incoming', conn: cid, from: ep.ip + ':' + (30000 + cid % 30000) });
        this._send(ep, { t: 'connected', req: m.req | 0, conn: cid, to: m.to });
        return;
      }
      case 'close': {
        var cc = this.conns[m.conn | 0];
        if (cc && (cc.a === ep || cc.b === ep)) this._closeConn(m.conn | 0, ep);
        return;
      }
      case 'ref':
        if (ep === this.localEp && typeof m.data === 'string') { this.reference = m.data; this._announce(); }
        return;
    }
  };
  Hub.prototype._closeConn = function (id, notify) {
    var c = this.conns[id];
    if (!c) return;
    delete this.conns[id];
    c.a.conns.delete(id); c.b.conns.delete(id);
    if (notify !== c.a) this._send(c.a, { t: 'closed', conn: id });
    if (notify !== c.b) this._send(c.b, { t: 'closed', conn: id });
  };
  Hub.prototype._drop = function (ep) {
    if (ep.dropped) return;
    ep.dropped = true;
    var hub = this;
    Array.from(ep.conns).forEach(function (id) { hub._closeConn(id, ep); });
    if (ep.ip && this.byIp[ep.ip] === ep) delete this.byIp[ep.ip];
    this.eps.delete(ep);
    this._announce();
  };
  Hub.prototype._offer = function (from, m) {
    var hub = this, g = this.guests[from];
    if (this.closed) return;
    if (g && g.nonce === m.nonce) { if (g.answer) sendSignal(this.sk, from, g.answer); return; } // repeated offer
    if (g) g.drop();
    if (Object.keys(this.guests).length >= MAX_GUESTS) return sendSignal(this.sk, from, { t: 'reject', nonce: m.nonce, reason: 'Spiel ist voll' });
    var pc = new RTCPeerConnection({ iceServers: ICE }), ep = null;
    g = this.guests[from] = { nonce: m.nonce, pc: pc, answer: null };
    g.drop = function () {
      if (hub.guests[from] === g) delete hub.guests[from];
      try { pc.close(); } catch (e) { }
      if (ep) hub._drop(ep);
    };
    pc.ondatachannel = function (e) {
      var dc = e.channel;
      dc.binaryType = 'arraybuffer';
      ep = hub._endpoint(function (data) { if (dc.readyState === 'open') try { dc.send(data); } catch (x) { g.drop(); } });
      dc.onmessage = function (ev) { hub._recv(ep, ev.data); };
      dc.onclose = g.drop;
    };
    pc.onconnectionstatechange = function () { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') g.drop(); };
    pc.setRemoteDescription(m.sdp)
      .then(function () { return pc.createAnswer(); })
      .then(function (a) { return pc.setLocalDescription(a); })
      .then(function () { return gathered(pc, 3000); })
      .then(function () {
        g.answer = { t: 'answer', nonce: m.nonce, sdp: desc(pc.localDescription) };
        return sendSignal(hub.sk, from, g.answer);
      })
      .catch(function () { g.drop(); });
  };
  Hub.prototype.close = function () {
    if (this.closed) return;
    this.closed = true;
    this._announce(true);
    clearInterval(this.announceTimer);
    this.unsub();
    var hub = this;
    Object.keys(this.guests).forEach(function (k) { hub.guests[k].drop(); });
  };

  // ---- guest ----
  var guest = null;

  function fetchReference(cfg) {
    if (guest) guest.close();
    var sk = NS.generateSecretKey(), nonce = NS._hex(crypto.getRandomValues(new Uint8Array(8)));
    var pc = new RTCPeerConnection({ iceServers: ICE });
    var dc = pc.createDataChannel('clonk', { ordered: true });
    dc.binaryType = 'arraybuffer';
    var g = guest = { pc: pc, dc: dc, sock: null,
      close: function () { try { dc.close(); } catch (e) { } try { pc.close(); } catch (e) { } if (guest === g) guest = null; } };
    return new Promise(function (resolve) {
      var done = false, offer = null, resend, unsub;
      function finish(text) {
        if (done) return;
        done = true; clearInterval(resend); clearTimeout(timeout); if (unsub) unsub();
        if (text.slice(0, 2) !== 'OK') g.close();
        resolve(text);
      }
      var timeout = setTimeout(function () {
        finish(pc.connectionState === 'connecting' || pc.iceConnectionState === 'checking'
          ? 'ERkeine direkte Verbindung zum Host möglich (Firewall/NAT)' : 'ERHost antwortet nicht');
      }, 30000);
      unsub = listenSignals(sk, function (from, m) {
        if (from !== cfg.host || m.nonce !== nonce) return;
        if (m.t === 'reject') return finish('ER' + (m.reason || 'abgelehnt'));
        if (m.t === 'answer' && !pc.currentRemoteDescription)
          pc.setRemoteDescription(m.sdp).catch(function () { finish('ERVerbindungsaufbau fehlgeschlagen'); });
      });
      dc.onopen = function () { dc.send(JSON.stringify({ t: 'getref' })); };
      dc.onmessage = function (e) {
        var m; try { m = JSON.parse(e.data); } catch (x) { return; }
        if (m.t === 'refdata') finish(m.data ? 'OK' + m.data : 'ERDas Spiel ist noch nicht bereit');
      };
      dc.onclose = function () { finish('ERVerbindung zum Host verloren'); };
      pc.createOffer()
        .then(function (o) { return pc.setLocalDescription(o); })
        .then(function () { return gathered(pc, 3000); })
        .then(function () {
          offer = { t: 'offer', game: cfg.game, nonce: nonce, sdp: desc(pc.localDescription) };
          sendSignal(sk, cfg.host, offer);
          // relays may still be connecting: repeat until the host answers
          resend = setInterval(function () { if (!pc.currentRemoteDescription) sendSignal(sk, cfg.host, offer); }, 4000);
        })
        .catch(function () { finish('ERWebRTC nicht verfügbar'); });
    });
  }

  var hub = null;
  // socket for web/net.js: the host talks to its own hub, a guest uses its data channel to the host
  function socket(cfg) {
    if (cfg.mode === 'host') {
      if (!hub || hub.closed) hub = new Hub();
      window.webclonkHub = hub;
      return hub.local;
    }
    var g = guest;
    if (!g || g.dc.readyState !== 'open') {
      var dead = new Sock(function () { }, function () { });
      setTimeout(function () { if (dead.onclose) dead.onclose(); }, 0);
      dead.onopen = null;
      return dead;
    }
    var s = new Sock(function (d) { if (g.dc.readyState === 'open') g.dc.send(d); }, function () { g.close(); });
    g.dc.onmessage = function (e) { if (s.onmessage) s.onmessage(e); };
    g.dc.onclose = function () { if (s.onclose) s.onclose(); };
    g.pc.onconnectionstatechange = function () { if (g.pc.connectionState === 'failed') g.close(); };
    return s;
  }

  window.WebClonkP2P = { watchGames: watchGames, fetchReference: fetchReference, socket: socket,
    relays: function () { return pool ? pool.connected() : 0; } };
})();
