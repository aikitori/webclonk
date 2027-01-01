// Keeps players and settings in IndexedDB.
//
// The engine runs in Emscripten's in-memory file system. Player files (/clonk/*.c4p) and the
// config ($HOME/.clonk/rage) are copied from IndexedDB before the engine starts, and changes are
// written back every few seconds and when the tab is hidden or closed. The game data in /clonk
// is not touched.
(function () {
  'use strict';
  var DB = 'webclonk', STORE = 'files', INTERVAL = 3000;
  var PLAYER_DIR = '/clonk', USER_DIR = '/home/web_user/.clonk/rage';
  var snapshot = new Map(); // path -> Uint8Array as last stored
  var db = null, busy = false, FSref = null;

  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function loadAll() {
    return new Promise(function (resolve, reject) {
      var out = new Map(), tx = db.transaction(STORE, 'readonly'), cur = tx.objectStore(STORE).openCursor();
      cur.onsuccess = function () {
        var c = cur.result;
        if (!c) return resolve(out);
        out.set(c.key, c.value);
        c.continue();
      };
      cur.onerror = function () { reject(cur.error); };
    });
  }

  function walk(FS, dir, out) {
    var names;
    try { names = FS.readdir(dir); } catch (e) { return; }
    names.forEach(function (n) {
      if (n === '.' || n === '..') return;
      var p = dir + '/' + n, st;
      try { st = FS.stat(p); } catch (e) { return; }
      if (FS.isDir(st.mode)) walk(FS, p, out);
      else if (FS.isFile(st.mode)) out.set(p, FS.readFile(p));
    });
  }

  // everything that should survive a reload
  function collect(FS) {
    var out = new Map();
    var names = [];
    try { names = FS.readdir(PLAYER_DIR); } catch (e) { }
    names.forEach(function (n) {
      if (!/\.c4p$/i.test(n)) return;
      var p = PLAYER_DIR + '/' + n, st = FS.stat(p);
      if (FS.isDir(st.mode)) walk(FS, p, out); else out.set(p, FS.readFile(p));
    });
    walk(FS, USER_DIR, out);
    return out;
  }

  function same(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function sync() {
    if (!db || !FSref || busy) return;
    var now = collect(FSref), changed = [], removed = [];
    now.forEach(function (data, p) { if (!same(data, snapshot.get(p))) changed.push(p); });
    snapshot.forEach(function (_, p) { if (!now.has(p)) removed.push(p); });
    if (!changed.length && !removed.length) return;
    busy = true;
    var tx = db.transaction(STORE, 'readwrite'), st = tx.objectStore(STORE);
    changed.forEach(function (p) { st.put(now.get(p), p); });
    removed.forEach(function (p) { st.delete(p); });
    tx.oncomplete = function () {
      busy = false;
      changed.forEach(function (p) { snapshot.set(p, now.get(p)); });
      removed.forEach(function (p) { snapshot.delete(p); });
    };
    tx.onerror = tx.onabort = function () { busy = false; console.warn('persist: saving failed', tx.error); };
  }

  // ---- backup and restore (start screen, engine not running) ----
  // A backup is a JSON file: the stored player files and config, and the webclonk.* entries of
  // localStorage (name, browser id, sound).
  var FORMAT = 'webclonk-backup', MAX_FILE = 4 << 20, MAX_TOTAL = 32 << 20;

  function b64(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(str) {
    var t = atob(str), u = new Uint8Array(t.length);
    for (var i = 0; i < t.length; i++) u[i] = t.charCodeAt(i);
    return u;
  }
  // only what persist.js itself stores may come back in
  function allowedPath(p) {
    if (typeof p !== 'string' || p.indexOf('..') >= 0 || p.indexOf('//') >= 0) return false;
    return /^\/clonk\/[^\/]+\.c4p(\/[^\/]+)*$/i.test(p) || p.indexOf(USER_DIR + '/') === 0 || p === USER_DIR;
  }

  function exportBackup() {
    return openDb().then(function (d) { db = db || d; return loadAll(); }).then(function (files) {
      var out = { format: FORMAT, version: 1, created: new Date().toISOString(), files: {}, local: {} };
      files.forEach(function (data, p) { out.files[p] = b64(data instanceof Uint8Array ? data : new Uint8Array(data)); });
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('webclonk.') === 0) out.local[k] = localStorage.getItem(k);
      }
      return { blob: new Blob([JSON.stringify(out)], { type: 'application/json' }), count: files.size };
    });
  }

  function importBackup(file) {
    return file.text().then(function (text) {
      var data;
      try { data = JSON.parse(text); } catch (e) { throw new Error('Keine gültige Sicherungsdatei.'); }
      if (!data || data.format !== FORMAT || typeof data.files !== 'object') throw new Error('Keine WebClonk-Sicherung.');
      var files = new Map(), total = 0;
      Object.keys(data.files).forEach(function (p) {
        if (!allowedPath(p) || typeof data.files[p] !== 'string') throw new Error('Unerwarteter Eintrag in der Sicherung: ' + p);
        var u = unb64(data.files[p]);
        if (u.length > MAX_FILE || (total += u.length) > MAX_TOTAL) throw new Error('Sicherung ist zu groß.');
        files.set(p, u);
      });
      return openDb().then(function (d) {
        return new Promise(function (resolve, reject) {
          var tx = d.transaction(STORE, 'readwrite'), st = tx.objectStore(STORE);
          st.clear();
          files.forEach(function (u, p) { st.put(u, p); });
          tx.oncomplete = function () { resolve(); };
          tx.onerror = tx.onabort = function () { reject(tx.error || new Error('Speichern fehlgeschlagen.')); };
        });
      }).then(function () {
        var local = data.local && typeof data.local === 'object' ? data.local : {};
        Object.keys(local).forEach(function (k) {
          if (k.indexOf('webclonk.') === 0 && typeof local[k] === 'string' && local[k].length < 4096) localStorage.setItem(k, local[k]);
        });
        return files.size;
      });
    });
  }

  // Call before clonk.js is loaded; hooks into Module.preRun
  window.WebClonkPersist = {
    exportBackup: exportBackup,
    importBackup: importBackup,
    attach: function (Module) {
      Module.preRun = Module.preRun || [];
      Module.preRun.unshift(function () {
        FSref = FS;
        Module.addRunDependency('persist');
        openDb().then(function (d) { db = d; return loadAll(); }).then(function (files) {
          files.forEach(function (data, p) {
            FS.mkdirTree(p.substring(0, p.lastIndexOf('/')));
            FS.writeFile(p, data);
            snapshot.set(p, data);
          });
        }).catch(function (e) {
          console.warn('persist: IndexedDB not available, nothing is saved', e);
          db = null;
        }).then(function () {
          try { FS.mkdirTree(USER_DIR); } catch (e) { }
          setInterval(sync, INTERVAL);
          document.addEventListener('visibilitychange', function () { if (document.hidden) sync(); });
          window.addEventListener('pagehide', sync);
          Module.removeRunDependency('persist');
        });
      });
    },
    sync: sync,
  };
})();
