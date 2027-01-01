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

  // Call before clonk.js is loaded; hooks into Module.preRun
  window.WebClonkPersist = {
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
