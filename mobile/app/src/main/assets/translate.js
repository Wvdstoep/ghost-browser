/*
 * WHOLE-PAGE TRANSLATION, THE PAGE SIDE (Ghost Browser Android, ML Kit on the phone).
 *
 * The app evaluates this as `(SOURCE)(KEY)` and then calls window[KEY].sample() / .collect() /
 * .apply() / .restore() with evaluateJavascript. There is NO JavaScript interface: the page cannot
 * call the app at all. Everything the app learns comes back as the return value of a call the app
 * made itself, and apply() only writes into nodes that collect() handed out in this same document
 * (ids from a private map, never a selector or a node the caller names).
 *
 * It only ever changes the text of existing text nodes and four attributes (title, alt, placeholder,
 * aria-label). It never adds, removes or moves a node, and never touches what a person types
 * (input, textarea, select, contenteditable), code (code, pre, kbd, samp, var), scripts and styles,
 * or anything marked translate="no" / class="notranslate".
 */
(function (KEY) {
  'use strict';
  if (window[KEY]) return;

  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 1, INPUT: 1, SELECT: 1, OPTION: 1,
    OPTGROUP: 1, DATALIST: 1, CODE: 1, PRE: 1, KBD: 1, SAMP: 1, VAR: 1, IFRAME: 1, CANVAS: 1, OBJECT: 1,
    EMBED: 1, MATH: 1 };
  var ATTRS = ['title', 'alt', 'placeholder', 'aria-label'];
  var FIELD = { INPUT: 1, TEXTAREA: 1, SELECT: 1 }, FIELD_ATTRS = ['placeholder', 'title', 'aria-label'];
  var LETTER;
  try { LETTER = new RegExp('\\p{L}', 'u'); } catch (e) { LETTER = /[A-Za-zÀ-ɏͰ-῿Ⰰ-퟿]/; }

  var orig = new WeakMap();      // text node -> the page's own text;  element -> {attr: original}
  var written = new WeakMap();   // text node -> what we wrote;         element -> {attr: written}
  var touched = [];              // what restore() walks (WeakRef where available)
  var pending = new Map();       // id -> entry, only for the last collect()
  var seq = 0, on = false, dirty = true, mo = null;
  var mkRef = typeof WeakRef === 'function' ? function (x) { return new WeakRef(x); } : function (x) { return { deref: function () { return x; } }; };

  function blockedFn() {
    var cache = new WeakMap();
    return function blocked(el) {
      if (!el || el.nodeType !== 1) return false;
      if (cache.has(el)) return cache.get(el);
      var r;
      var tr = el.getAttribute('translate');
      if (SKIP[el.tagName] || el.isContentEditable) r = true;
      else if (tr === 'no' || (el.classList && el.classList.contains('notranslate'))) r = true;
      else if (tr === 'yes') r = false;
      else r = blocked(el.parentElement || (el.parentNode && el.parentNode.host) || null);
      cache.set(el, r);
      return r;
    };
  }

  function split(v) {
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(v);
    return { lead: m[1], core: m[2], trail: m[3] };
  }

  function preLike(el) {
    try { var ws = getComputedStyle(el).whiteSpace; return ws.indexOf('pre') === 0 || ws === 'break-spaces'; } catch (e) { return false; }
  }

  /* Every text node and attribute that still needs translating, in document order, open shadow roots included. */
  function candidates(forSample) {
    var blocked = blockedFn(), out = [];
    function attrs(el, list) {
      for (var i = 0; i < list.length; i++) {
        var a = list[i], av = el.getAttribute(a);
        if (!av || !LETTER.test(av)) continue;
        var wa = written.get(el); if (wa && wa[a] === av) continue;
        out.push({ n: el, p: el, v: av, a: a });
      }
    }
    function walk(root) {
      var w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) {
          if (n.nodeType !== 1) return NodeFilter.FILTER_ACCEPT;
          if (!blocked(n)) return NodeFilter.FILTER_ACCEPT;
          /* A form field is skipped (never its value), but its hint is page text: placeholder, title, aria-label. */
          if (!forSample && FIELD[n.tagName] && !blocked(n.parentElement) && n.getAttribute('translate') !== 'no' &&
              !(n.classList && n.classList.contains('notranslate'))) attrs(n, FIELD_ATTRS);
          return NodeFilter.FILTER_REJECT;
        }
      });
      var n;
      while ((n = w.nextNode())) {
        if (n.nodeType === 3) {
          var v = n.nodeValue;
          if (!v || !LETTER.test(v)) continue;
          if (!forSample && written.get(n) === v) continue;          // already ours
          var p = n.parentElement; if (!p || blocked(p)) continue;
          out.push({ n: n, p: p, v: v });
        } else {
          if (n.shadowRoot) walk(n.shadowRoot);
          if (!forSample) attrs(n, ATTRS);
        }
      }
    }
    if (document.body) walk(document.body);
    if (!forSample && document.title && LETTER.test(document.title) && written.get(document) !== document.title)
      out.push({ n: document, p: null, v: document.title, a: '#title' });
    return out;
  }

  function inView(el, h) {
    if (!el) return false;
    try { var r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < h && (r.width > 0 || r.height > 0); } catch (e) { return false; }
  }

  function track(x) { touched.push(mkRef(x)); }

  var api = {
    /* A sample of the page's text for language-id, longer runs first, plus what the page says of itself. */
    sample: function (max) {
      max = max || 2000;
      var c = candidates(true), long = [], short = [], len = 0;
      for (var i = 0; i < c.length; i++) {
        var core = split(c[i].v).core.replace(/\s+/g, ' ');
        if (core.length >= 25) long.push(core); else if (core.length >= 3) short.push(core);
      }
      var parts = [], all = long.concat(short);
      for (var j = 0; j < all.length && len < max; j++) { parts.push(all[j]); len += all[j].length + 1; }
      var meta = document.querySelector('meta[name="google"][content="notranslate"]');
      var de = document.documentElement;
      return JSON.stringify({
        text: parts.join('\n').slice(0, max), lang: (de && de.getAttribute('lang')) || '',
        no: !!meta || (de && de.getAttribute('translate') === 'no') || (de && de.classList.contains('notranslate')) || false,
        on: on
      });
    },

    /* The next piece to translate: what is on screen first, then the rest. Ids are only valid until the next collect. */
    collect: function (maxChars) {
      maxChars = maxChars || 3000;
      dirty = false;
      pending = new Map();
      var c = candidates(false), h = window.innerHeight || 800, vis = [], rest = [];
      for (var i = 0; i < c.length; i++) (c[i].a === '#title' || inView(c[i].p, h) ? vis : rest).push(c[i]);
      var order = vis.concat(rest), items = [], used = 0, left = 0;
      for (var k = 0; k < order.length; k++) {
        var e = order[k], s = split(e.v), core = s.core;
        if (!e.a) {
          if (core.indexOf('\n') >= 0 && !preLike(e.p)) core = core.replace(/\s+/g, ' ');
        } else core = core.replace(/\s+/g, ' ');
        if (!core) continue;
        if (used > 0 && used + core.length > maxChars) { left += core.length; continue; }
        var id = ++seq;
        pending.set(id, { n: e.n, a: e.a || null, src: e.v, lead: s.lead, trail: s.trail });
        items.push({ i: id, t: core });
        used += core.length;
      }
      return JSON.stringify({ items: items, left: left });
    },

    /* Write translations back: only into entries of the last collect, only where the page has not changed the text since. */
    apply: function (list) {
      var n = 0;
      if (!list || !list.length) return 0;
      for (var i = 0; i < list.length; i++) {
        var r = list[i]; if (!r || typeof r.t !== 'string') continue;
        var e = pending.get(r.i); if (!e) continue;
        pending.delete(r.i);
        var val = e.lead + r.t + e.trail;
        if (e.a === '#title') {
          if (document.title !== e.src) continue;
          orig.set(document, e.src); document.title = val; written.set(document, document.title); track(document); n++;
        } else if (e.a) {
          if (e.n.getAttribute(e.a) !== e.src) continue;
          var o = orig.get(e.n) || {}; o[e.a] = e.src; orig.set(e.n, o);
          var w = written.get(e.n) || {}; w[e.a] = val; written.set(e.n, w);
          e.n.setAttribute(e.a, val); track(e.n); n++;
        } else {
          if (e.n.nodeValue !== e.src) continue;
          orig.set(e.n, e.src); e.n.nodeValue = val; written.set(e.n, val); track(e.n); n++;
        }
      }
      return n;
    },

    /* Translation is on: watch for text the page adds or changes (infinite scroll, comments). */
    start: function () {
      on = true; dirty = true;
      if (!mo && window.MutationObserver) {
        mo = new MutationObserver(function (recs) {
          for (var i = 0; i < recs.length; i++) {
            var r = recs[i], t = r.target;
            if (r.type === 'characterData') { if (written.get(t) === t.nodeValue) continue; }
            else if (r.type === 'attributes') { var w = written.get(t); if (w && w[r.attributeName] === t.getAttribute(r.attributeName)) continue; }
            dirty = true; return;
          }
        });
        mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
      }
      return true;
    },

    /* Whether there is text the page added or changed since the last collect (polled while translation is on). */
    dirty: function () { return on && dirty; },

    /* Show original: every node back to the page's own text, unless the page has changed it since. */
    restore: function () {
      on = false; dirty = false;
      if (mo) { mo.disconnect(); mo = null; }
      var n = 0;
      for (var i = 0; i < touched.length; i++) {
        var x = touched[i].deref(); if (!x) continue;
        var o = orig.get(x), w = written.get(x);
        if (o === undefined || w === undefined) continue;
        if (x === document) { if (document.title === w) { document.title = o; n++; } }
        else if (x.nodeType === 3) { if (x.nodeValue === w) { x.nodeValue = o; n++; } }
        else for (var a in o) { if (w[a] !== undefined && x.getAttribute(a) === w[a]) { x.setAttribute(a, o[a]); n++; } }
        written.delete(x);
      }
      touched = []; pending = new Map();
      return n;
    }
  };
  try { Object.defineProperty(window, KEY, { value: Object.freeze(api), configurable: false, enumerable: false, writable: false }); }
  catch (e) { window[KEY] = api; }
})
