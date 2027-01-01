// Fit the 800x600 game canvas to the screen, and on touch devices add on-screen controls that
// send the keys of keyboard layout 1 (Z/C left/right, S up, X down, A throw, D dig, ...).
// Taps on the canvas itself already arrive as mouse clicks (Emscripten's SDL does that).
(function () {
  'use strict';
  var touch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;

  // ---- scaling ----
  // A CSS transform is left alone by Emscripten, and getBoundingClientRect accounts for it,
  // so mouse/touch positions stay correct.
  function fit() {
    var c = document.getElementById('canvas');
    if (!c || c.style.display === 'none') return;
    var vw = window.innerWidth, vh = window.innerHeight;
    var s = Math.min(vw / c.width, vh / c.height);
    var w = c.width * s, h = c.height * s;
    c.style.transformOrigin = '0 0';
    c.style.transform = 'scale(' + s + ')';
    c.style.left = Math.round((vw - w) / 2) + 'px';
    c.style.top = Math.round((vh - h) / 2) + 'px';
    document.body.classList.toggle('portrait', touch && vh > vw);
  }
  window.addEventListener('resize', fit);
  document.addEventListener('fullscreenchange', function () { fit(); setTimeout(fit, 300); });
  window.addEventListener('orientationchange', function () { setTimeout(fit, 200); });

  // ---- synthetic keys ----
  var KEYS = {
    left: [['z', 'KeyZ', 90], ['y', 'KeyY', 89]],   // Z, or Y with the German key layout
    right: [['c', 'KeyC', 67]], up: [['s', 'KeyS', 83]], down: [['x', 'KeyX', 88]],
    // Jump'n'Run digs only while a direction is held: hold down, then dig (like X + D on a keyboard)
    throw: [['a', 'KeyA', 65]], dig: [['x', 'KeyX', 88], ['d', 'KeyD', 68]], special: [['v', 'KeyV', 86]],
    special2: [['f', 'KeyF', 70]], next: [['e', 'KeyE', 69]], prev: [['q', 'KeyQ', 81]],
    menu: [['r', 'KeyR', 82], ['<', 'IntlBackslash', 226]],  // R, or < with the German layout
    escape: [['Escape', 'Escape', 27]], enter: [['Enter', 'Enter', 13]],
  };
  function key(type, k) {
    var ev = new KeyboardEvent(type, { key: k[0], code: k[1], bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { get: function () { return k[2]; } });
    Object.defineProperty(ev, 'which', { get: function () { return k[2]; } });
    document.dispatchEvent(ev);
  }
  // press in list order, release in reverse order
  function press(name, down) { (down ? KEYS[name] : KEYS[name].slice().reverse()).forEach(function (k) { key(down ? 'keydown' : 'keyup', k); }); }

  // ---- on-screen controls ----
  var PAD = [
    // [action, label, css class]
    ['up', '▲', 'pad up'], ['left', '◀', 'pad left'], ['right', '▶', 'pad right'], ['down', '▼', 'pad down'],
  ];
  var ACTIONS = [
    ['throw', 'Werfen'], ['dig', 'Graben ⬇'], ['special', 'Spezial'], ['menu', 'Menü'], ['next', 'Clonk ▸'],
  ];

  function button(parent, action, label, cls) {
    var b = document.createElement('div');
    b.className = 'tbtn ' + (cls || '');
    b.textContent = label;
    var pointers = new Set();
    function down(e) {
      e.preventDefault(); e.stopPropagation();
      if (e.pointerId !== undefined) { pointers.add(e.pointerId); try { b.setPointerCapture(e.pointerId); } catch (x) { } }
      if (!b.classList.contains('on')) { b.classList.add('on'); press(action, true); }
    }
    function up(e) {
      e.preventDefault(); e.stopPropagation();
      pointers.delete(e.pointerId);
      if (pointers.size) return;
      if (b.classList.contains('on')) { b.classList.remove('on'); press(action, false); }
    }
    b.addEventListener('pointerdown', down);
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
    // keep touches on the controls away from the game (it would see them as mouse clicks)
    ['touchstart', 'touchmove', 'touchend', 'mousedown', 'mouseup', 'click', 'contextmenu'].forEach(function (t) {
      b.addEventListener(t, function (e) { e.stopPropagation(); if (t !== 'click') e.preventDefault(); });
    });
    parent.appendChild(b);
    return b;
  }

  function buildControls() {
    var root = document.createElement('div');
    root.id = 'touch';
    var pad = document.createElement('div'); pad.className = 'tpad';
    PAD.forEach(function (p) { button(pad, p[0], p[1], p[2]); });
    var act = document.createElement('div'); act.className = 'tact';
    ACTIONS.forEach(function (a) { button(act, a[0], a[1]); });
    var top = document.createElement('div'); top.className = 'ttop';
    button(top, 'escape', '☰', 'small');
    var fs = document.createElement('div'); fs.className = 'tbtn small';
    fs.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M2 7V2h5M13 2h5v5M18 13v5h-5M7 18H2v-5"/></svg>';
    fs.addEventListener('click', function (e) {
      e.stopPropagation();
      var d = document.documentElement;
      if (!document.fullscreenElement && d.requestFullscreen) {
        d.requestFullscreen().then(function () {
          if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () { });
        }).catch(function () { });
      } else if (document.exitFullscreen) document.exitFullscreen();
    });
    top.appendChild(fs);
    var hide = document.createElement('div'); hide.className = 'tbtn small'; hide.textContent = '🎮';
    hide.addEventListener('click', function (e) { e.stopPropagation(); document.body.classList.toggle('notouch'); });
    top.appendChild(hide);
    root.appendChild(pad); root.appendChild(act); root.appendChild(top);
    document.body.appendChild(root);
    var hint = document.createElement('div'); hint.id = 'rotate'; hint.textContent = 'Bitte das Handy quer halten';
    document.body.appendChild(hint);
  }

  function toggleFullscreen() {
    var d = document.documentElement;
    if (!document.fullscreenElement && d.requestFullscreen) d.requestFullscreen().catch(function () { });
    else if (document.exitFullscreen) document.exitFullscreen();
  }

  function desktopFullscreenButton() {
    var b = document.createElement('button');
    b.id = 'fsBtn'; b.title = 'Vollbild (F11)'; b.textContent = 'Vollbild';
    b.addEventListener('click', function (e) { e.stopPropagation(); toggleFullscreen(); document.getElementById('canvas').focus(); });
    document.addEventListener('fullscreenchange', function () { b.textContent = document.fullscreenElement ? 'Fenster' : 'Vollbild'; });
    document.body.appendChild(b);
  }

  window.WebClonkTouch = {
    touch: touch,
    fit: fit,
    start: function () {
      fit();
      // the engine sets the canvas size when it opens its window: centre again then
      var c = document.getElementById('canvas');
      if (c && window.MutationObserver) new MutationObserver(fit).observe(c, { attributes: true, attributeFilter: ['width', 'height'] });
      if (!touch) desktopFullscreenButton();
      if (touch) { buildControls(); document.body.classList.add('touchmode'); }
    },
  };
})();
