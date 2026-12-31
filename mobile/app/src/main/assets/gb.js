/*
 * GB perceive/act — injected into every page. Idempotent. window.__gb.mark() numbers every visible
 * interactive element (set-of-mark), draws numbered badges over them (so a screenshot shows the numbers
 * for vision), and remembers them; click(i)/type(i,text) act on that same numbered list. Captures real
 * accessible labels (aria-label/title/alt) and strips icon-font glyphs, so icon-only buttons (Facebook,
 * etc.) read as "Menu"/"Your profile" instead of blank private-use glyphs.
 */
(function () {
  if (window.__gb) return;
  var PUA = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu; // icon-font private-use glyphs
  function vis(el) {
    var r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' &&
      parseFloat(s.opacity || '1') > 0.05 && r.bottom > 0 && r.right > 0 &&
      r.top < (innerHeight + 400) && r.left < (innerWidth + 40);
  }
  function label(el) {
    return (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '')
      .trim().replace(/\s+/g, ' ').slice(0, 90);
  }
  function cleanText(el) {
    var t = (el.innerText || el.value || '').replace(PUA, '').trim().replace(/\s+/g, ' ');
    return t.slice(0, 90);
  }
  /* COVERED IS NOT THERE. Measured 2026-11-10: with Google's profile editor open (a frame over the whole
   * screen) the search page under it still got numbers 1-36, drawn over the form, and a tap on one of them
   * hit the form instead. An element on screen is kept only when a tap on it would reach it: one of five
   * points on it must land on the element itself, inside it, or on something it sits in. */
  function reachable(el, r) {
    if (typeof document.elementFromPoint !== 'function') return true;
    var pts = [[0.5, 0.5], [0.25, 0.3], [0.75, 0.3], [0.25, 0.7], [0.75, 0.7]], onScreen = false;
    for (var k = 0; k < pts.length; k++) {
      var x = r.left + r.width * pts[k][0], y = r.top + r.height * pts[k][1];
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      onScreen = true;
      var t = document.elementFromPoint(x, y);
      if (!t || t === el || el.contains(t) || t.contains(el)) return true;
      if (t.tagName === 'LABEL' && (t.control === el || t.contains(el))) return true;
    }
    return !onScreen;   // below the fold: scrolling brings it up
  }
  function collect() {
    var sel = 'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=combobox],[role=radio],[role=checkbox],[role=switch],[role=treeitem],[onclick],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
    var out = [], seen = new Set();
    document.querySelectorAll(sel).forEach(function (el) {
      if (seen.has(el) || !vis(el)) return;
      var r = el.getBoundingClientRect();
      if (!reachable(el, r)) return;
      var lab = label(el);
      var txt = cleanText(el) || lab || el.getAttribute('placeholder') || el.name || '';
      var href = el.tagName === 'A' ? (el.getAttribute('href') || '').slice(0, 90) : '';
      out.push({ el: el, tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') || ''),
        text: txt.slice(0, 90), label: lab, role: (el.getAttribute('role') || ''), href: href,
        x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
      seen.add(el);
    });
    return out;
  }
  function clearOverlay() { var c = document.getElementById('__gbmarks'); if (c) c.remove(); }
  /* A realistic tap: many SPA sites (Facebook) bind React handlers to pointer/mouse events, so a bare
   * el.click() does nothing. Dispatch the full sequence at the element's centre. */
  function tap(el) {
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
    var r = el.getBoundingClientRect(); var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    var o = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
    var seq = ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    seq.forEach(function (type) {
      try { var E = (type.indexOf('pointer') === 0 && window.PointerEvent) ? PointerEvent : MouseEvent; el.dispatchEvent(new E(type, o)); } catch (e) {}
    });
  }
  /* FRAMES. Forms a site keeps on another domain (Google's "Edit profile" lives in a frame of its own)
   * have their own document, which this script cannot reach from the top page. The app injects this same
   * script into every frame and talks to each one through its own channel (FrameBridge.kt); what the frame
   * cannot know is where it sits on the screen. The page above it tells it: geo() sends each visible frame
   * its box in top-page pixels, and a frame passes the sum on to the frames inside it. Only the frame's own
   * parent is listened to, and all it can say is a position. */
  var off = null;
  function postGeo(ox, oy) {
    var fs = document.querySelectorAll('iframe,frame'), n = 0;
    for (var i = 0; i < fs.length; i++) {
      var f = fs[i], r = f.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.right <= 0) continue;
      var s = getComputedStyle(f);
      if (s.visibility === 'hidden' || s.display === 'none' || parseFloat(s.opacity || '1') <= 0.05) continue;
      var x = ox + r.left + f.clientLeft + (parseFloat(s.paddingLeft) || 0);
      var y = oy + r.top + f.clientTop + (parseFloat(s.paddingTop) || 0);
      try { f.contentWindow.postMessage({ __gbgeo: 1, x: x, y: y }, '*'); n++; } catch (e) {}
    }
    return n;
  }
  if (window !== window.top) {
    window.addEventListener('message', function (e) {
      if (e.source !== window.parent || !e.data || e.data.__gbgeo !== 1) return;
      off = { x: +e.data.x || 0, y: +e.data.y || 0 };
      postGeo(off.x, off.y);
    });
  }
  function drawOverlay(els, base) {
    base = base || 0;
    clearOverlay();
    var c = document.createElement('div'); c.id = '__gbmarks';
    c.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none';
    els.forEach(function (o, i) {
      var box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:' + o.x + 'px;top:' + o.y + 'px;width:' + o.w + 'px;height:' + o.h +
        'px;outline:1.5px solid rgba(82,206,103,.85);background:rgba(82,206,103,.06);pointer-events:none;box-sizing:border-box';
      var b = document.createElement('div');
      b.textContent = i + base;
      b.style.cssText = 'position:fixed;left:' + o.x + 'px;top:' + Math.max(0, o.y - 1) + 'px;transform:translateY(-100%);' +
        'background:#52CE67;color:#04140A;font:700 11px/1.2 monospace;padding:1px 4px;border-radius:4px 4px 4px 0;' +
        'box-shadow:0 0 0 1px #04140A;pointer-events:none;white-space:nowrap';
      c.appendChild(box); c.appendChild(b);
    });
    (document.body || document.documentElement).appendChild(c);
  }
  window.__gb = {
    _els: [],
    mark: function (draw, base) {
      this._els = collect();
      if (draw !== false) { try { drawOverlay(this._els, base); } catch (e) {} }
      return this._els.map(function (o, i) {
        return { i: i, tag: o.tag, type: o.type, text: o.text, label: o.label, role: o.role, href: o.href, x: o.x, y: o.y, w: o.w, h: o.h };
      });
    },
    clear: function () { clearOverlay(); return 'ok'; },
    click: function (i) {
      var o = this._els[i]; if (!o) return 'no-element';
      clearOverlay();
      tap(o.el);
      return 'ok';
    },
    /* Native-tap support. Synthetic events (tap above) are ignored by trusted-input sites (Facebook's
     * JS-onClick rows/buttons never fire), so the Android layer taps for real via a MotionEvent. These
     * return the element's on-screen CENTER in CSS px plus the viewport size, so the native side can
     * map CSS px -> View px (viewX = x * webWidthPx / iw). Scroll it into view first so it is tappable. */
    coords: function (i) {
      var o = this._els[i]; if (!o) return { err: 'no-element' };
      var el = o.el; try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      clearOverlay();
      var r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), iw: window.innerWidth, ih: window.innerHeight };
    },
    coordsText: function (s, nth) {
      s = (s || '').toLowerCase().trim(); nth = nth || 0; if (!s) return { err: 'no-text' };
      var pref = 'a[href],button,[role=button],[role=link],[role=menuitem]';
      var pool = Array.from(document.querySelectorAll(pref)).concat(Array.from(document.querySelectorAll('div,span,li')));
      var hits = [];
      for (var i = 0; i < pool.length; i++) { var el = pool[i]; var r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue; var hay = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).toLowerCase(); if (hay.indexOf(s) > -1) hits.push(el); if (hits.length > nth + 4) break; }
      var el2 = hits[nth]; if (!el2) return { err: 'notfound' };
      var c = el2; for (var k = 0; k < 5 && c; k++) { if (c.tagName === 'A' || c.tagName === 'BUTTON' || (c.getAttribute && c.getAttribute('role') === 'button')) { el2 = c; break; } c = c.parentElement; }
      try { el2.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      clearOverlay();
      var rr = el2.getBoundingClientRect();
      return { x: Math.round(rr.left + rr.width / 2), y: Math.round(rr.top + rr.height / 2), iw: window.innerWidth, ih: window.innerHeight };
    },
    type: function (i, text) {
      var o = this._els[i]; if (!o) return 'no-element';
      clearOverlay();
      var el = o.el; try { el.focus(); } catch (e) {}
      if (el.isContentEditable) { el.textContent = text; }
      else {
        var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        var d = Object.getOwnPropertyDescriptor(proto, 'value');
        if (d && d.set) { d.set.call(el, text); } else { el.value = text; }
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    },
    /* A dialog (or a frame holding one) scrolls an inner box, not the window: when the window does not
     * move, scroll the scrollable box under the middle of the screen. */
    /* Before real keystrokes: focus the field and select what is in it, so the first key replaces it.
     * Returns how many characters were selected. */
    select: function (i) {
      var o = this._els[i]; if (!o) return -1;
      var el = o.el; try { el.focus(); } catch (e) {}
      if (el.isContentEditable) {
        var rg = document.createRange(); rg.selectNodeContents(el);
        var sl = window.getSelection(); sl.removeAllRanges(); sl.addRange(rg);
        return (el.textContent || '').length;
      }
      try { el.select(); } catch (e) {}
      return String(el.value || '').length;
    },
    /* What the field holds now (to check that the keystrokes landed). */
    value: function (i) {
      var o = this._els[i]; if (!o) return null;
      return o.el.isContentEditable ? (o.el.innerText || '') : String(o.el.value == null ? '' : o.el.value);
    },
    scroll: function (dy) {
      clearOverlay();
      var before = window.scrollY; window.scrollBy(0, dy);
      if (window.scrollY !== before) return 'ok';
      var el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        var s = getComputedStyle(el);
        if (/(auto|scroll|overlay)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4) {
          var t = el.scrollTop; el.scrollTop = t + dy; if (el.scrollTop !== t) return 'ok';
        }
      }
      return 'ok';
    },
    /* Top page: tell each visible frame where it is (see postGeo); returns the viewport the taps map to. */
    geo: function () { return { iw: window.innerWidth, ih: window.innerHeight, frames: postGeo(0, 0) }; },
    /* In a frame: where it sits in the top page (null until the page above said so) and its own size. */
    frame: function () { return { off: off, iw: window.innerWidth, ih: window.innerHeight, url: location.href }; },
    /* Has the page rendered meaningful content yet (vs a lazy-load skeleton)? Used to wait for settle. */
    ready: function () {
      try {
        var t = (document.body ? document.body.innerText : '').replace(/\s/g, '');
        return t.length > 150 || document.querySelectorAll('[role=article]').length > 0 || collect().length > 8;
      } catch (e) { return true; }
    },
    /* Click the element whose visible text / aria-label contains [s] (nth match, 0-based). Climbs to a
     * clickable ancestor — robust on sites that navigate by JS onclick with no <a href> (Facebook). */
    clickText: function (s, nth) {
      s = (s || '').toLowerCase().trim(); nth = nth || 0; if (!s) return 'no-text';
      var pref = 'a[href],button,[role=button],[role=link],[role=menuitem]';
      var pool = Array.from(document.querySelectorAll(pref)).concat(Array.from(document.querySelectorAll('div,span,li')));
      var hits = [];
      for (var i = 0; i < pool.length; i++) {
        var el = pool[i]; var r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
        var hay = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).toLowerCase();
        if (hay.indexOf(s) > -1) hits.push(el);
        if (hits.length > nth + 4) break;
      }
      var el2 = hits[nth]; if (!el2) return 'notfound';
      var c = el2; for (var k = 0; k < 5 && c; k++) { if (c.tagName === 'A' || c.tagName === 'BUTTON' || (c.getAttribute && c.getAttribute('role') === 'button')) { el2 = c; break; } c = c.parentElement; }
      clearOverlay();
      tap(el2);
      return 'ok';
    },
    text: function () {
      var c = document.getElementById('__gbmarks'); var d = c ? c.style.display : null; if (c) c.style.display = 'none';
      var t = (document.body ? document.body.innerText : '').slice(0, 200000);
      if (c) c.style.display = (d || '');
      return t;
    },
    /* THE LIST ON THIS PAGE, ONE ENTRY PER LINE (2026-12-31). A directory's flat text runs one business's address into the
     * next one's name, and a small model then gives a number to its neighbour. Any page: the largest run of look-alike
     * siblings with more than one line each. What nearly every entry repeats ("0 reviews", "Update details") is left out.
     * '' when the page has no such list; the caller then reads text(). */
    entries: function () {
      var BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|BUTTON|DD|DIV|DL|DT|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|SECTION|TABLE|TD|TH|TR|UL)$/;
      var SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|IFRAME|SELECT|TEXTAREA)$/i, memo = new Map();
      var linesOf = function (el) {
        if (memo.has(el)) return memo.get(el);
        var out = [], cur = '', end = function () { var t = cur.replace(/\s+/g, ' ').trim(); if (t) out.push(t); cur = ''; };
        (function walk(n) {
          for (var c = n.firstChild; c; c = c.nextSibling) {
            if (c.nodeType === 3) { cur += c.nodeValue; continue; }
            if (c.nodeType !== 1 || SKIP.test(c.tagName) || c.id === '__gbmarks') continue;
            var st = getComputedStyle(c); if (st.display === 'none' || st.visibility === 'hidden') continue;
            var b = BLOCK.test(c.tagName) || /^(block|flex|grid|list-item|table)/.test(st.display);
            if (b) end(); else cur += ' '; walk(c); if (b) end(); else cur += ' ';
          }
        })(el);
        end(); memo.set(el, out); return out;
      };
      var best = null, all = document.body ? document.body.querySelectorAll('*') : [];
      for (var i = -1; i < all.length && i < 6000; i++) {
        var p = i < 0 ? document.body : all[i]; if (!p || p.children.length < 4) continue;
        if (p.closest('nav,header,footer,select')) continue;
        var groups = {};
        for (var k = 0; k < p.children.length; k++) {
          var ch = p.children[k]; if (SKIP.test(ch.tagName)) continue;
          var key = ch.tagName + '.' + String(ch.getAttribute('class') || '').trim().split(/\s+/)[0]; (groups[key] = groups[key] || []).push(ch);
        }
        for (var g in groups) {
          if (groups[g].length < 4) continue;
          var items = [], chars = 0, many = 0;
          groups[g].forEach(function (el) { var l = linesOf(el), n = l.join(' ').length; if (n >= 12 && n <= 1500) { items.push(l); chars += n; if (l.length > 1) many++; } });
          if (items.length >= 4 && many * 2 >= items.length && (!best || chars > best.chars)) best = { items: items, chars: chars };
        }
      }
      if (!best || best.chars < linesOf(document.body).join(' ').length * 0.3) return '';   // an article with a few side blocks is not a list
      var count = {}; best.items.forEach(function (l) { l.filter(function (x, n) { return l.indexOf(x) === n; }).forEach(function (x) { count[x] = (count[x] || 0) + 1; }); });
      var contact = /\d[\d\s().-]{7,}\d|\S@\S+\.\S/;
      return best.items.map(function (l) {
        var keep = l.filter(function (x, n) { return l.indexOf(x) === n && count[x] < best.items.length * 0.5 && /[\p{L}\p{N}]/u.test(x) && (/\d/.test(x) ? !/^\d+\.$/.test(x) : x.length > 3); }), out = [], len = 0;
        keep.forEach(function (x) { x = x.slice(0, 110); if (len + x.length <= 260 || (contact.test(x) && len < 500)) { out.push(x); len += x.length + 3; } });
        return out.join(' | ');
      }).filter(Boolean).map(function (x, n) { return (n + 1) + '. ' + x; }).join('\n').slice(0, 20000);
    },
    /* Extract post-like text blocks from a feed (Facebook etc.). Runs via injected script, so it works
     * where page-CSP blocks eval and where body.innerText is empty (feed text lives in nested divs).
     * Heuristic: a block with real text that carries a post signal (comment/like count, a timestamp,
     * "·"), de-duplicated to the outermost container. This is how you READ a social feed on a node. */
    posts: function () {
      var sig = /opmerking|reacties|reactie|comment|vind-?ik-?leuk|\blike\b|geleden|·|\b\d+\s?(u|d|w|h|m)\b/i;
      var out = [], nodes = document.querySelectorAll('div,article,li');
      for (var i = 0; i < nodes.length && out.length < 30; i++) {
        var t = (nodes[i].innerText || '').replace(/\s+/g, ' ').trim();
        if (t.length < 60 || t.length > 1500) continue;
        if (!sig.test(t)) continue;
        var dup = false;
        for (var j = 0; j < out.length; j++) { if (out[j].indexOf(t) > -1 || t.indexOf(out[j]) > -1) { if (t.length <= out[j].length) { dup = true; } else { out[j] = t; dup = true; } break; } }
        if (!dup) out.push(t);
      }
      return out;
    },
    /* Google's results, phone page included (2026-12-30: the phone reported "0 result(s)" for every search). The desktop
     * page titles a result with <h3>, the mobile page with role=heading; the link is often Google's opaque /goto
     * wrapper, returned as `via` for the app to resolve, with the site Google prints under the title as `site`.
     * Same rules as the hub's src/sites/google.js. */
    /* Google's business list (the Places tab), one row a business. The body IS readPlacesList of src/sites/maps.js, word for
     * word (phone-places.test.js compares them): change it there and copy it here. */
    places: function () {
  const ROUTE = /^(route|directions|routebeschrijving|wegbeschrijving|trasa|dojazd|itinéraire|itinerario|route berechnen)$/i;
  const NOISE = /^(alles bekijken|see all|view all|zobacz wszystko|\d+:\d\d|\t|)$/i;
  const clean = (t) => String(t || '').replace(/[⁦-⁩‎‏‪-‮]/g, '').replace(/\s+/g, ' ').trim();
  const text = (a) => clean(a.textContent || a.getAttribute('aria-label') || '');
  const routes = [...document.querySelectorAll('a')].filter((a) => ROUTE.test(text(a)) && a.getClientRects().length);
  const countRoutes = (el) => routes.filter((r) => el.contains(r)).length;
  const out = [];
  for (const r of routes) {
    let blk = r.parentElement;
    while (blk && blk.parentElement && blk.parentElement !== document.body && countRoutes(blk.parentElement) === 1) blk = blk.parentElement;
    if (!blk) continue;
    const links = [...blk.querySelectorAll('a')];
    const raw = String(blk.innerText || '').split('\n').map(clean);
    if (raw.some((l) => /^(gesponsord|sponsored|sponsorowane|anzeige|annonce)$/i.test(l)) || links.some((a) => /\/aclk\?/.test(a.getAttribute('href') || ''))) continue;
    let lines = raw.filter((l) => !NOISE.test(l));
    // One place on the page: nothing marks where its block ends, so it is the whole page, menu included ("AI Mode" was
    // read as a plumber's name, 2026-12-31). The name stands right above the rating, or above the category without one.
    if (routes.length === 1) {
      const cat = lines.findIndex((l) => /^·\s*\S/.test(l) || /^\d[.,]\d\s*\(\d[\d.,]*\)\s*·/.test(l));
      const stars = lines.findIndex((l) => /^\d[.,]\d(\s|\(|$)/.test(l));
      const at = stars > 0 && stars < cat ? stars : cat;
      if (at > 0) lines = lines.slice(at - 1);
    }
    const name = lines[0] || '';
    if (!name || /^\d/.test(name)) continue;
    const joined = lines.join('\n');
    const rating = (joined.match(/(?:^|\n)(\d[.,]\d)(?=\s*(?:\(|\n|$))/) || [])[1];
    const count = (joined.match(/\((\d[\d.,\s]*)\)/) || [])[1];
    const catLine = lines.find((l) => /^·\s*\S/.test(l) || /^\d[.,]\d\s*\(\d[\d.,]*\)\s*·/.test(l)) || '';
    const category = clean(catLine.split('·').pop());
    const years = (joined.match(/(\d+)\+?\s*(?:jaar actief|years in business|lat w branży|lat działalności)/i) || [])[1];
    const HOURS = /(open|gesloten|closed|closes|otwarte|zamknięte|sluit|opens)/i;
    const status = lines.slice(1).find((l) => HOURS.test(l)) || '';
    const call = blk.querySelector('[data-phone-number]');   // the Call button of the phone layout
    const phone = (status.match(/·\s*(\+?\d[\d\s-]{7,}\d)\s*$/) || [])[1] || '';
    // The street stands after the hours ("Open · Closes 4 pm · Struga 15"), or alone under the category when there are no hours.
    const last = clean(status.split('·').pop()), under = status ? '' : (lines[lines.indexOf(catLine) + 1] || '');
    const street = [status.includes('·') ? last : '', catLine ? under : ''].find((t) => /\p{L}{3}/u.test(t) && !HOURS.test(t) && !/^\+?[\d\s-]+$/.test(t) && !/\d\+? ?(jaar|years?|lat)\b|^(call|bellen|zadzwoń|website|share|delen)$|[:"“]/i.test(t)) || '';
    const href = (re) => { const a = links.find((x) => re.test(text(x))); return a ? a.href : ''; };
    const wa = links.find((a) => /wa\.me\//.test(a.href));
    const sms = links.find((a) => /^sms:/.test(a.getAttribute('href') || ''));
    out.push({
      name, category, address: street, rating: rating ? Number(rating.replace(',', '.')) : null,
      ratingsCount: count ? Number(count.replace(/[.,\s]/g, '')) : null, yearsActive: years ? Number(years) : null,
      phone: phone || (sms ? sms.getAttribute('href').slice(4) : '') || (wa ? '+' + (wa.href.match(/wa\.me\/(\d+)/) || [])[1] : '') || (call && call.getAttribute('data-phone-number')) || '',
      website: href(/^(website|witryna|site web|webseite)$/i),
      booking: href(/^(online boeken|afspraak maken|book online|boek online|book|zarezerwuj|umów wizytę|reserveren|reserve a table)$/i),
      whatsapp: !!wa, mapsUrl: r.href,
    });
  }
  return out;
    },
    google: function () {
      var out = [], seen = {}, txt = function (n) { return String((n && (n.innerText || n.textContent)) || ''); };
      var isG = function (h) { return /^https?:\/\/([a-z0-9-]+\.)*google\.[a-z.]+\//i.test(h); };
      var unwrap = function (href, depth) {
        try {
          var u = new URL(href, location.origin);
          if (/^\/url$/.test(u.pathname) && isG(u.href)) { var r = u.searchParams.get('q') || u.searchParams.get('url'); if (r && depth < 3) return unwrap(r, depth + 1); }
          if (/^\/goto$/.test(u.pathname) && u.searchParams.get('url')) return { via: u.href };
          if (!/^https?:$/.test(u.protocol) || isG(u.href)) return null;
          return { url: u.href };
        } catch (e) { return null; }
      };
      document.querySelectorAll('a[href] h3, a[href] [role=heading]').forEach(function (h) {
        try {
          var a = h.closest('a[href]'), link = unwrap(a.getAttribute('href') || '', 0); if (!link) return;
          var key = link.url || link.via; if (seen[key]) return;
          var title = txt(h).replace(/\s+/g, ' ').trim(); if (!title) return; seen[key] = 1;
          var at = txt(a).replace(/\s+/g, ' ').trim(), m = at.match(/https?:\/\/[^\s\u203a]+/), site = m ? m[0] : '';
          var source = at.replace(title, '').split(/https?:\/\//)[0].trim().slice(0, 60), sn = '';
          for (var b = a.parentElement, i = 0; i < 4 && b; i++, b = b.parentElement) {
            var t = txt(b).replace(/\s+/g, ' ').replace(at, '').replace(title, '').replace(/^\s*Web results\s*/i, '').trim();
            if (t.length > sn.length) sn = t; if (sn.length > 60) break;
          }
          out.push({ title: title, url: link.url || '', via: link.via || '', site: site, source: source, snippet: sn.slice(0, 160) });
        } catch (e) {}
      });
      return { results: out.slice(0, 10), consent: !out.length && (/consent\.google/i.test(location.href) || /before you continue|voordat je verdergaat|zanim przejdziesz/i.test(txt(document.body).slice(0, 3000))) };
    },
    info: function () { return { url: location.href, title: document.title, ready: document.readyState }; }
  };
})();
