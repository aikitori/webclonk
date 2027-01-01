// Browser side of the engine's network layer (web/src/netio_ws.cpp calls into this).
//
// Every engine instance keeps one WebSocket to the relay (web/server/server.js), which hands out a
// virtual address and forwards connections inside one game. On top of that, each connection tries a
// direct WebRTC data channel (signalled through the relay). Once it is open, the sender announces the
// switch on the relay ("rtcswitch") and sends directly from then on; the receiver holds back direct
// packets until that marker arrives, so packets never overtake each other (the engine expects
// TCP-like ordering). If WebRTC does not work (e.g. on some mobile networks), everything stays on the
// relay. A direct channel that breaks after the switch closes the connection (packets may be lost).
(function () {
  'use strict';
  var n = null; // state of the current network session

  function relayUrl(cfg) {
    return cfg.relay || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/relay');
  }

  function ctrl(msg) { if (n && n.open) n.ws.send(JSON.stringify(msg)); }

  function relaySend(conn, data) {
    var buf = new Uint8Array(4 + data.length);
    new DataView(buf.buffer).setUint32(0, conn, true);
    buf.set(data, 4);
    n.ws.send(buf);
  }

  function deliver(conn, data) { n.q.push({ t: 'data', conn: conn, data: data }); }

  // ---- WebRTC per connection ----
  function closeRtc(c) {
    if (c.dc) { try { c.dc.close(); } catch (e) { } }
    if (c.pc) { try { c.pc.close(); } catch (e) { } }
    c.dc = c.pc = null;
  }

  function setupChannel(c, dc) {
    c.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = function () {
      if (!n.conns[c.id]) return;
      // everything sent so far went through the relay: mark the end of it there, then go direct
      ctrl({ t: 'rtcswitch', conn: c.id });
      c.sendDirect = true;
      n.stats.direct++;
    };
    dc.onmessage = function (e) {
      var data = new Uint8Array(e.data);
      n.stats.rxDirect += data.length;
      if (c.recvSwitched) deliver(c.id, data); else c.recvBuf.push(data);
    };
    dc.onclose = function () { if (c.sendDirect || c.recvSwitched) lost(c, 'direct connection lost'); };
  }

  function startRtc(c, caller) {
    if (!n.rtc || typeof RTCPeerConnection === 'undefined') return;
    var pc;
    try { pc = new RTCPeerConnection({ iceServers: n.rtc.iceServers || [] }); } catch (e) { return; }
    c.pc = pc;
    pc.onicecandidate = function (e) { if (e.candidate) ctrl({ t: 'rtc', conn: c.id, data: { candidate: e.candidate } }); };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed') {
        if (c.sendDirect || c.recvSwitched) lost(c, 'direct connection failed');
        else closeRtc(c); // never switched: stay on the relay
      }
    };
    if (caller) {
      setupChannel(c, pc.createDataChannel('clonk', { ordered: true }));
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })
        .then(function () { ctrl({ t: 'rtc', conn: c.id, data: { sdp: pc.localDescription } }); })
        .catch(function () { closeRtc(c); });
    } else {
      pc.ondatachannel = function (e) { setupChannel(c, e.channel); };
    }
  }

  function onRtc(c, d) {
    if (!c.pc) startRtc(c, false);
    var pc = c.pc;
    if (!pc) return;
    if (d.sdp) {
      pc.setRemoteDescription(d.sdp).then(function () {
        (c.pendingIce || []).forEach(function (x) { pc.addIceCandidate(x).catch(function () { }); });
        c.pendingIce = null;
        if (d.sdp.type === 'offer')
          return pc.createAnswer().then(function (a) { return pc.setLocalDescription(a); })
            .then(function () { ctrl({ t: 'rtc', conn: c.id, data: { sdp: pc.localDescription } }); });
      }).catch(function () { closeRtc(c); });
    } else if (d.candidate) {
      if (pc.remoteDescription) pc.addIceCandidate(d.candidate).catch(function () { });
      else (c.pendingIce = c.pendingIce || []).push(d.candidate);
    }
  }

  function newConn(id, caller) {
    var c = { id: id, sendDirect: false, recvSwitched: false, recvBuf: [], dc: null, pc: null };
    n.conns[id] = c;
    startRtc(c, caller);
    return c;
  }

  function lost(c, reason) {
    if (!n.conns[c.id]) return;
    delete n.conns[c.id];
    closeRtc(c);
    ctrl({ t: 'close', conn: c.id });
    n.q.push({ t: 'closed', conn: c.id, reason: reason });
  }

  // ---- API for netio_ws.cpp ----
  window.WebClonkNet = {
    open: function (port, cfg) {
      cfg = cfg || {};
      n = { q: [], open: false, failed: null, conns: {}, rtc: null,
            stats: { direct: 0, rxDirect: 0, txDirect: 0, rxRelay: 0, txRelay: 0 } };
      window.webclonkNetStats = n.stats;
      window.webclonkNetDebug = function () {
        return Object.keys(n.conns).map(function (k) { var c = n.conns[k];
          return { conn: c.id, sendDirect: c.sendDirect, recvSwitched: c.recvSwitched, held: c.recvBuf.length,
                   dc: c.dc && c.dc.readyState, pc: c.pc && c.pc.connectionState }; });
      };
      // serverless mode (web/p2p.js): the same protocol over the host's own hub or a data channel
      var ws = n.ws = cfg.p2p ? window.WebClonkP2P.socket(cfg) : new WebSocket(relayUrl(cfg));
      ws.binaryType = 'arraybuffer';
      ws.onopen = function () {
        var hello = { t: 'hello', mode: cfg.mode || 'join', port: port };
        if (cfg.password) hello.password = cfg.password;
        if (cfg.game) hello.game = cfg.game;
        ws.send(JSON.stringify(hello));
      };
      ws.onmessage = function (e) {
        if (typeof e.data !== 'string') {
          var dv = new DataView(e.data), id = dv.getUint32(0, true), data = new Uint8Array(e.data, 4);
          var c = n.conns[id];
          n.stats.rxRelay += data.length;
          if (c && !c.recvSwitched) deliver(id, data);
          return;
        }
        var m = JSON.parse(e.data), c2 = m.conn !== undefined ? n.conns[m.conn] : null;
        switch (m.t) {
          case 'welcome':
            n.open = true; n.ip = m.ip; n.game = m.game; n.rtc = m.webrtc || null;
            if (cfg.onWelcome) cfg.onWelcome(m);
            return;
          case 'error': n.failed = m.reason; ws.close(); return;
          case 'connected': newConn(m.conn, true); break;
          case 'incoming': newConn(m.conn, false); break;
          case 'closed': if (c2) { closeRtc(c2); delete n.conns[m.conn]; } break;
          case 'rtc': if (c2) onRtc(c2, m.data || {}); return;
          case 'rtcswitch':
            // all relay packets of the peer are in: release what came directly meanwhile
            if (c2 && !c2.recvSwitched) { c2.recvSwitched = true; c2.recvBuf.forEach(function (d) { deliver(c2.id, d); }); c2.recvBuf = []; }
            return;
        }
        n.q.push(m); // connected, connfail, incoming, closed: for the engine
      };
      ws.onclose = function () {
        if (!n.open && !n.failed) n.failed = 'relay connection failed';
        if (n.open) n.q.push({ t: 'down', reason: 'relay connection lost' });
        n.open = false;
        Object.keys(n.conns).forEach(function (k) { closeRtc(n.conns[k]); });
      };
    },
    // 1 = ready (returns own address), 0 = connecting, -1 = failed (returns reason)
    state: function () {
      if (!n) return [-1, 'not started'];
      if (n.failed) return [-1, n.failed];
      return n.open ? [1, n.ip] : [0, ''];
    },
    ctrl: function (json) {
      if (!n || !n.open) return;
      var m = JSON.parse(json);
      if (m.t === 'close' && n.conns[m.conn]) { closeRtc(n.conns[m.conn]); delete n.conns[m.conn]; }
      n.ws.send(json);
    },
    send: function (conn, data) {
      if (!n || !n.open) return;
      var c = n.conns[conn];
      if (c && c.sendDirect && c.dc && c.dc.readyState === 'open') {
        try { c.dc.send(data); n.stats.txDirect += data.length; return; }
        catch (e) { lost(c, 'direct send failed'); return; }
      }
      n.stats.txRelay += data.length;
      relaySend(conn, data);
    },
    close: function () {
      if (!n) return;
      Object.keys(n.conns).forEach(function (k) { closeRtc(n.conns[k]); });
      n.open = false; n.failed = 'closed';
      try { n.ws.close(); } catch (e) { }
    },
    next: function () { return n && n.q.length ? n.q.shift() : null; },
    reference: function (text) { ctrl({ t: 'ref', data: text }); },
    // reference of a game for joining: "OK<text>" or "ER<reason>"
    fetchReference: function (game, cfg) {
      if (cfg.p2p) return window.WebClonkP2P.fetchReference(cfg);
      var base = cfg.api || (location.origin + '/api');
      return fetch(base + '/games/' + encodeURIComponent(game) + '/reference')
        .then(function (r) { return r.ok ? r.text().then(function (t) { return 'OK' + t; }) : 'ERgame not found'; })
        .catch(function () { return 'ERrelay not reachable'; });
    },
  };
})();
