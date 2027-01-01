// Minimal Nostr client for the serverless (P2P) mode: keys and BIP-340 Schnorr signatures on
// secp256k1, a pool of public relays, and end-to-end encrypted direct messages (ECDH + AES-GCM)
// used for WebRTC signalling. No dependencies; hashing and AES come from WebCrypto.
(function (root) {
  'use strict';
  var P = 2n ** 256n - 2n ** 32n - 977n;
  var N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  var G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
           0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];

  function mod(a, m) { m = m || P; var r = a % m; return r >= 0n ? r : r + m; }
  function pow(b, e, m) { var r = 1n; b = mod(b, m); while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }
  function inv(a) { return pow(a, P - 2n, P); }

  // Jacobian points [X, Y, Z]; Z = 0 is infinity
  function dbl(p) {
    var X = p[0], Y = p[1], Z = p[2];
    if (Z === 0n || Y === 0n) return [0n, 1n, 0n];
    var S = mod(4n * X * Y * Y), M = mod(3n * X * X);
    var X3 = mod(M * M - 2n * S), Y3 = mod(M * (S - X3) - 8n * Y * Y * Y * Y);
    return [X3, Y3, mod(2n * Y * Z)];
  }
  function add(p, q) {
    if (p[2] === 0n) return q;
    if (q[2] === 0n) return p;
    var Z1Z1 = mod(p[2] * p[2]), Z2Z2 = mod(q[2] * q[2]);
    var U1 = mod(p[0] * Z2Z2), U2 = mod(q[0] * Z1Z1);
    var S1 = mod(p[1] * q[2] * Z2Z2), S2 = mod(q[1] * p[2] * Z1Z1);
    if (U1 === U2) return S1 === S2 ? dbl(p) : [0n, 1n, 0n];
    var H = mod(U2 - U1), R = mod(S2 - S1), HH = mod(H * H), HHH = mod(H * HH), V = mod(U1 * HH);
    var X3 = mod(R * R - HHH - 2n * V);
    return [X3, mod(R * (V - X3) - S1 * HHH), mod(H * p[2] * q[2])];
  }
  function mul(k, pt) {
    var r = [0n, 1n, 0n], q = [pt[0], pt[1], 1n];
    while (k > 0n) { if (k & 1n) r = add(r, q); q = dbl(q); k >>= 1n; }
    return r;
  }
  function affine(p) {
    if (p[2] === 0n) return null;
    var zi = inv(p[2]), zi2 = mod(zi * zi);
    return [mod(p[0] * zi2), mod(p[1] * zi2 * zi)];
  }
  function liftX(x) {
    if (x >= P) return null;
    var c = mod(x * x * x + 7n), y = pow(c, (P + 1n) / 4n, P);
    if (mod(y * y) !== c) return null;
    return [x, (y & 1n) ? P - y : y];
  }

  function hex(b) { return Array.prototype.map.call(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join(''); }
  function unhex(s) { var b = new Uint8Array(s.length / 2); for (var i = 0; i < b.length; i++) b[i] = parseInt(s.substr(i * 2, 2), 16); return b; }
  function toInt(b) { return BigInt('0x' + (hex(b) || '0')); }
  function toBytes(n) { return unhex(n.toString(16).padStart(64, '0')); }
  function concat() {
    var len = 0, i; for (i = 0; i < arguments.length; i++) len += arguments[i].length;
    var r = new Uint8Array(len), o = 0;
    for (i = 0; i < arguments.length; i++) { r.set(arguments[i], o); o += arguments[i].length; }
    return r;
  }
  function sha256(b) { return crypto.subtle.digest('SHA-256', b).then(function (h) { return new Uint8Array(h); }); }
  var tagCache = {};
  function taggedHash(tag, msg) {
    var t = tagCache[tag] || (tagCache[tag] = sha256(new TextEncoder().encode(tag)));
    return t.then(function (th) { return sha256(concat(th, th, msg)); });
  }
  function randomBytes(n) { var b = new Uint8Array(n); crypto.getRandomValues(b); return b; }

  // ---- BIP-340 ----
  function getPublicKey(sk) { return hex(toBytes(affine(mul(toInt(unhex(sk)), G))[0])); }

  function sign(msgHex, skHex) {
    var m = unhex(msgHex), d0 = toInt(unhex(skHex));
    var Pt = affine(mul(d0, G)), d = (Pt[1] & 1n) ? N - d0 : d0, px = toBytes(Pt[0]);
    return taggedHash('BIP0340/aux', randomBytes(32)).then(function (aux) {
      var t = toBytes(d ^ toInt(aux));
      return taggedHash('BIP0340/nonce', concat(t, px, m));
    }).then(function (rand) {
      var k0 = mod(toInt(rand), N);
      if (k0 === 0n) throw new Error('bad nonce');
      var R = affine(mul(k0, G)), k = (R[1] & 1n) ? N - k0 : k0, rx = toBytes(R[0]);
      return taggedHash('BIP0340/challenge', concat(rx, px, m)).then(function (e) {
        return hex(concat(rx, toBytes(mod(k + mod(toInt(e), N) * d, N))));
      });
    });
  }

  function verify(sigHex, msgHex, pkHex) {
    try {
      var sig = unhex(sigHex), pk = unhex(pkHex), m = unhex(msgHex);
      if (sig.length !== 64 || pk.length !== 32) return Promise.resolve(false);
      var Pt = liftX(toInt(pk)), r = toInt(sig.slice(0, 32)), s = toInt(sig.slice(32));
      if (!Pt || r >= P || s >= N) return Promise.resolve(false);
      return taggedHash('BIP0340/challenge', concat(sig.slice(0, 32), pk, m)).then(function (eb) {
        var e = mod(toInt(eb), N);
        var R = affine(add(mul(s, G), mul(N - e, Pt)));
        return !!R && !(R[1] & 1n) && R[0] === r;
      });
    } catch (e) { return Promise.resolve(false); }
  }

  function generateSecretKey() {
    for (;;) { var b = randomBytes(32), n = toInt(b); if (n > 0n && n < N) return hex(b); }
  }

  // ---- events ----
  function eventId(ev) {
    var s = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
    return sha256(new TextEncoder().encode(s)).then(hex);
  }
  function finishEvent(tmpl, sk) {
    var ev = { pubkey: getPublicKey(sk), created_at: tmpl.created_at || Math.floor(Date.now() / 1000),
               kind: tmpl.kind, tags: tmpl.tags || [], content: tmpl.content || '' };
    return eventId(ev).then(function (id) { ev.id = id; return sign(id, sk); })
      .then(function (sig) { ev.sig = sig; return ev; });
  }
  function verifyEvent(ev) {
    return eventId(ev).then(function (id) { return id === ev.id && verify(ev.sig, id, ev.pubkey); })
      .catch(function () { return false; });
  }

  // ---- encryption between two keys: AES-256-GCM with key = SHA-256(ECDH x) ----
  var keyCache = {};
  function sharedKey(sk, pk) {
    var id = sk + pk;
    if (!keyCache[id]) {
      var Pt = liftX(toInt(unhex(pk)));
      if (!Pt) return Promise.reject(new Error('bad key'));
      var x = toBytes(affine(mul(toInt(unhex(sk)), Pt))[0]);
      keyCache[id] = sha256(x).then(function (k) { return crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['encrypt', 'decrypt']); });
    }
    return keyCache[id];
  }
  function b64(b) { var s = ''; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
  function unb64(s) { var t = atob(s), b = new Uint8Array(t.length); for (var i = 0; i < t.length; i++) b[i] = t.charCodeAt(i); return b; }
  function encrypt(sk, pk, text) {
    var iv = randomBytes(12);
    return sharedKey(sk, pk).then(function (k) { return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, new TextEncoder().encode(text)); })
      .then(function (ct) { return b64(concat(iv, new Uint8Array(ct))); });
  }
  function decrypt(sk, pk, data) {
    var b = unb64(data);
    return sharedKey(sk, pk).then(function (k) { return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, k, b.slice(12)); })
      .then(function (pt) { return new TextDecoder().decode(pt); });
  }

  // ---- relay pool ----
  // Publishes to every relay, subscribes on every relay (also after reconnects), drops duplicates
  // and events with a bad signature.
  function Pool(urls) {
    var self = this;
    this.urls = urls; this.socks = {}; this.subs = {}; this.seen = new Set(); this.closed = false; this.nextSub = 1;
    urls.forEach(function (u) { self._connect(u, 1000); });
  }
  Pool.prototype._connect = function (url, backoff) {
    var self = this, ws;
    if (this.closed) return;
    try { ws = new WebSocket(url); } catch (e) { return; }
    this.socks[url] = ws;
    ws.onopen = function () {
      backoff = 1000;
      Object.keys(self.subs).forEach(function (id) { ws.send(JSON.stringify(['REQ', id].concat(self.subs[id].filters))); });
      (ws.pending || []).forEach(function (m) { ws.send(m); }); ws.pending = null;
    };
    ws.onmessage = function (e) {
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m[0] !== 'EVENT') return;
      var sub = self.subs[m[1]], ev = m[2];
      if (!sub || !ev || typeof ev.id !== 'string' || self.seen.has(ev.id)) return;
      self.seen.add(ev.id);
      if (self.seen.size > 5000) self.seen = new Set();
      verifyEvent(ev).then(function (ok) { if (ok && self.subs[m[1]]) sub.onEvent(ev); });
    };
    ws.onclose = function () {
      if (self.socks[url] === ws) delete self.socks[url];
      if (!self.closed) setTimeout(function () { self._connect(url, Math.min(backoff * 2, 30000)); }, backoff);
    };
    ws.onerror = function () { };
  };
  Pool.prototype._send = function (msg) {
    var self = this, s = JSON.stringify(msg);
    Object.keys(this.socks).forEach(function (u) {
      var ws = self.socks[u];
      if (ws.readyState === 1) ws.send(s);
      else if (ws.readyState === 0) (ws.pending = ws.pending || []).push(s);
    });
  };
  Pool.prototype.publish = function (ev) { this._send(['EVENT', ev]); };
  Pool.prototype.subscribe = function (filters, onEvent) {
    var id = 'w' + (this.nextSub++);
    this.subs[id] = { filters: filters, onEvent: onEvent };
    this._send(['REQ', id].concat(filters));
    var self = this;
    return function () { if (self.subs[id]) { delete self.subs[id]; self._send(['CLOSE', id]); } };
  };
  Pool.prototype.connected = function () {
    var self = this;
    return Object.keys(this.socks).filter(function (u) { return self.socks[u].readyState === 1; }).length;
  };
  Pool.prototype.close = function () {
    var self = this;
    this.closed = true;
    Object.keys(this.socks).forEach(function (u) { try { self.socks[u].close(); } catch (e) { } });
  };

  root.WebClonkNostr = {
    generateSecretKey: generateSecretKey, getPublicKey: getPublicKey, sign: sign, verify: verify,
    finishEvent: finishEvent, verifyEvent: verifyEvent, encrypt: encrypt, decrypt: decrypt, Pool: Pool,
    _hex: hex, _unhex: unhex,
  };
})(typeof window !== 'undefined' ? window : globalThis);
