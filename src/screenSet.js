'use strict';
/*
 * screenSet.js — SCREENS THAT TEACH A SCREEN MODEL (owner 2026-12-05).
 *
 * "The point of my visual is that the LLM can interact with the page itself, as the platforms change the element
 * names to prevent bots." A model that finds a page's controls BY SIGHT (a text field, a Post button, a close
 * cross) does not care what a platform calls them. To train one, the browser that already reads pages all day
 * keeps what it sees: a screenshot, and the box and kind of every control on it. The page's own structure labels
 * the picture (where each button, field and menu is and what it is for) — nobody draws a box by hand — and the
 * model learns to find them from the picture alone, so it also works where there is no structure to read
 * (phone apps, drawn pages) and where the structure was scrambled on purpose.
 *
 * PRIVACY FIRST. A screen of Facebook or a mailbox shows other people's names, faces and messages. The saved
 * picture never does: during the screenshot every letter on the page becomes a soft grey smudge and every photo,
 * video and drawn area is blurred (BLUR_CSS, applied ONLY for the screenshot: the session itself is untouched).
 * The model learns layout ("this is a post box"), never content. A page with a password field, a sign-in page and
 * the hosts in screenSetSkipHosts are never kept. A control's own label ("Post", "Search") is kept for the
 * dashboard; the training export leaves it out.
 *
 * Where: every page READ (browser_analyze), on the cluster's browser and on the owner's phone (the same script
 * runs through /v1/eval). At most one screen per session every screenSetEverySec seconds, and never the same
 * layout twice in a row. Off until the owner sets the app's address and key (screens_setup).
 */

const MAX_ELEMENTS = 400;
const KINDS = ['button', 'icon_button', 'close_button', 'link', 'text_field', 'search_field', 'checkbox', 'radio', 'switch', 'dropdown', 'tab', 'menu_item', 'slider', 'dialog'];

/*
 * The page script: every control on screen with its box (CSS pixels of the viewport) and kind, the viewport, and
 * whether the page must not be kept. It also marks the large pictures for the blur (data-gbs-blur). One
 * expression, no outside names, so it runs as Playwright's evaluate and as the phone's /v1/eval alike.
 */
const CAPTURE_JS = `(function(){
  var KINDS=${JSON.stringify(KINDS)};
  var vw=window.innerWidth||document.documentElement.clientWidth, vh=window.innerHeight||document.documentElement.clientHeight;
  var out={url:location.href,host:location.hostname,vw:vw,vh:vh,dpr:window.devicePixelRatio||1,lang:(document.documentElement.lang||'').slice(0,12),elements:[],skip:null,blurred:0};
  function vis(el){
    var cs=window.getComputedStyle(el); if(!cs||cs.visibility==='hidden'||cs.display==='none')return false;
    var op=parseFloat(cs.opacity); if(!isNaN(op)&&op<0.05)return false;
    return true;
  }
  if(document.querySelector('input[type=password]')){var pw=document.querySelectorAll('input[type=password]');for(var i=0;i<pw.length;i++){var r0=pw[i].getBoundingClientRect();if(r0.width>0&&r0.height>0&&vis(pw[i])){out.skip='password field';return out;}}}
  var CLOSE=/^(close|sluiten|zamknij|schlie(ss|ß)en|fermer|cerrar|chiudi|dismiss|×|✕|✖|x)$/i;
  var SEARCH=/search|zoek|szukaj|suche|recherche|buscar|cerca/i;
  function txt(el){return ((el.getAttribute('aria-label')||el.getAttribute('title')||el.getAttribute('placeholder')||(el.tagName==='INPUT'?el.value:'')||el.innerText||'')+'').replace(/\\s+/g,' ').trim();}
  function kindOf(el){
    var tag=el.tagName, role=(el.getAttribute('role')||'').toLowerCase(), type=(el.getAttribute('type')||'').toLowerCase();
    if(role==='dialog'||role==='alertdialog'||(tag==='DIALOG'&&el.open))return 'dialog';
    if(tag==='INPUT'){
      if(type==='hidden')return null;
      if(type==='checkbox')return role==='switch'?'switch':'checkbox';
      if(type==='radio')return 'radio';
      if(type==='range')return 'slider';
      if(['submit','button','reset','image'].indexOf(type)>=0)return 'button';
      if(['file','color'].indexOf(type)>=0)return 'button';
      if(type==='search'||role==='searchbox'||SEARCH.test((el.getAttribute('placeholder')||'')+' '+(el.getAttribute('aria-label')||'')+' '+(el.getAttribute('name')||'')))return 'search_field';
      return 'text_field';
    }
    if(tag==='TEXTAREA')return 'text_field';
    if(tag==='SELECT'||role==='combobox'||role==='listbox')return 'dropdown';
    if(role==='searchbox')return 'search_field';
    if(role==='textbox'||(el.isContentEditable&&el!==document.body&&(!el.parentElement||!el.parentElement.isContentEditable)))return 'text_field';
    if(role==='switch')return 'switch';
    if(role==='checkbox'||role==='menuitemcheckbox')return 'checkbox';
    if(role==='radio'||role==='menuitemradio')return 'radio';
    if(role==='slider')return 'slider';
    if(role==='tab')return 'tab';
    if(role==='menuitem'||role==='option')return 'menu_item';
    var clickable=tag==='BUTTON'||role==='button'||(tag==='A'&&el.hasAttribute('href'))||role==='link'||(el.getAttribute('tabindex')!==null&&el.getAttribute('tabindex')!=='-1'&&window.getComputedStyle(el).cursor==='pointer');
    if(!clickable)return null;
    var t=txt(el);
    if(CLOSE.test(t))return 'close_button';
    if((tag==='A'&&el.hasAttribute('href'))||role==='link')return 'link';
    var r=el.getBoundingClientRect(), shown=(el.innerText||'').replace(/\\s+/g,'').length;
    if(!shown&&r.width<=72&&r.height<=72)return 'icon_button';
    return 'button';
  }
  var nodes=document.querySelectorAll('a[href],button,input,textarea,select,[role],[contenteditable=""],[contenteditable=true],[tabindex],dialog[open]');
  var seen=[];
  for(var n=0;n<nodes.length&&out.elements.length<${MAX_ELEMENTS};n++){
    var el=nodes[n], k=kindOf(el); if(!k)continue;
    var r=el.getBoundingClientRect(); if(r.width<6||r.height<6)continue;
    var x1=Math.max(0,r.left), y1=Math.max(0,r.top), x2=Math.min(vw,r.right), y2=Math.min(vh,r.bottom);
    if(x2-x1<6||y2-y1<6)continue;
    if((x2-x1)*(y2-y1)<0.5*r.width*r.height)continue;            // mostly off screen
    if(!vis(el))continue;
    if(k!=='dialog'){                                            // on top: what a person would actually hit there
      var top=document.elementFromPoint((x1+x2)/2,(y1+y2)/2);
      if(top&&top!==el&&!el.contains(top)&&!top.contains(el))continue;
    }
    var dup=false;                                                // one control listed once: same kind, same box
    for(var s=0;s<seen.length;s++){var q=seen[s];if(q.k===k&&Math.abs(q.b[0]-x1)<3&&Math.abs(q.b[1]-y1)<3&&Math.abs(q.b[0]+q.b[2]-x2)<3&&Math.abs(q.b[1]+q.b[3]-y2)<3){dup=true;break;}}
    if(dup)continue;
    var e={k:k,b:[Math.round(x1),Math.round(y1),Math.round(x2-x1),Math.round(y2-y1)]};
    if(k!=='link'&&k!=='dialog'){var t=txt(el);if(t&&t.length<=40)e.t=t;}   // a control's own label, never a link's (often a person's name)
    out.elements.push(e); seen.push(e);
  }
  // the pictures that are blurred for the screenshot: photos, videos, drawn areas, frames, large backgrounds
  var media=document.querySelectorAll('img,video,canvas,iframe,picture,svg,[style*="background-image"]');
  for(var m=0;m<media.length;m++){
    var el2=media[m], r2=el2.getBoundingClientRect();
    var big=el2.tagName==='svg'||el2.tagName==='SVG'?(r2.width>=96&&r2.height>=96):(r2.width>=28&&r2.height>=28);
    if(big&&r2.bottom>0&&r2.right>0&&r2.top<vh&&r2.left<vw){el2.setAttribute('data-gbs-blur','');out.blurred++;}
  }
  return out;
})()`;

/* Only for the screenshot: letters become grey smudges, pictures are blurred, icons keep their shape. */
const BLUR_CSS = [
  '*{color:transparent!important;text-shadow:0 0 8px rgba(110,110,110,.95)!important;caret-color:transparent!important}',
  '::placeholder{color:transparent!important;text-shadow:0 0 8px rgba(110,110,110,.95)!important}',
  'svg,svg *{color:#5a5a5a!important;text-shadow:none!important}',
  '[data-gbs-blur]{filter:blur(18px)!important}',
].join('');
const BLUR_ON_JS = `(function(){var s=document.getElementById('__gbs_css');if(!s){s=document.createElement('style');s.id='__gbs_css';(document.head||document.documentElement).appendChild(s);}s.textContent=${JSON.stringify(BLUR_CSS)};return 1})()`;
const BLUR_OFF_JS = `(function(){var s=document.getElementById('__gbs_css');if(s)s.remove();var m=document.querySelectorAll('[data-gbs-blur]');for(var i=0;i<m.length;i++)m[i].removeAttribute('data-gbs-blur');return m.length})()`;

const SIGN_IN = /(^|\.)(accounts\.google\.|login\.|signin\.|auth\.|id\.)|\/(login|signin|sign-in|auth|oauth|checkout|payment)(\/|$|\?)/i;
const ALWAYS_SKIP = /(^|\.)(paypal|stripe|bank|ing\.nl|rabobank|abnamro|bunq|revolut|mbank|pkobp|santander|wise\.com)\b/i;

/** The layout in a few numbers: the same page in the same state twice is kept once. */
function signature(cap) {
  const els = (cap.elements || []).map((e) => `${e.k}${Math.round(e.b[0] / 24)},${Math.round(e.b[1] / 24)}`);
  return `${cap.host}|${Math.round(cap.vw / 50)}x${Math.round(cap.vh / 50)}|${els.length}|${els.slice(0, 60).join(';')}`;
}

/** JPEG or PNG width and height from the header bytes (no image library in this image). */
function imageSize(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1]; const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}

/** Why a page is not kept, or null. */
function refusal(cap, skipHosts = '') {
  if (!cap || typeof cap !== 'object') return 'no page';
  if (cap.skip) return cap.skip;
  if (!/^https?:/i.test(String(cap.url || ''))) return 'not a web page';
  if (SIGN_IN.test(String(cap.url))) return 'a sign-in or payment page';
  if (ALWAYS_SKIP.test(String(cap.host || ''))) return 'a bank or payment site';
  const extra = String(skipHosts || '').split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (extra.some((h) => String(cap.host || '').toLowerCase() === h || String(cap.host || '').toLowerCase().endsWith(`.${h}`))) return 'a host on the skip list';
  if (!(cap.elements || []).length) return 'no controls on screen';
  return null;
}

/**
 * The collector. `settings()` returns the Ghost Browser settings (screenSetOn, screenSetUrl, screenSetKey,
 * screenSetEverySec, screenSetSkipHosts); `ring` is sessionRing (evalJs + screenshot) for sessions on a device.
 */
function createScreenSet({ settings, ring, fetchImpl = (...a) => fetch(...a), log = console, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const bySession = new Map();    // sessionId -> { at, sig }
  const st = { sent: 0, skipped: 0, failed: 0, lastAt: null, lastError: null, lastSkip: null, busy: 0 };

  const cfg = () => { const s = settings() || {}; return { on: s.screenSetOn === true && !!s.screenSetUrl && !!s.screenSetKey, url: String(s.screenSetUrl || '').replace(/\/+$/, ''), key: s.screenSetKey, every: Math.max(5, Number(s.screenSetEverySec) || 20), skipHosts: s.screenSetSkipHosts || '' }; };

  async function capture(s) {
    if (s.ring) {
      const cap = await ring.evalJs(s, CAPTURE_JS, 20000);
      if (refusal(cap, cfg().skipHosts)) { await ring.evalJs(s, BLUR_OFF_JS, 10000).catch(() => {}); return { cap }; }
      try {
        await ring.evalJs(s, BLUR_ON_JS, 10000);
        await wait(350);                                         // one frame drawn with the blur
        const shot = await ring.screenshot(s);
        return { cap, image: shot.data, type: shot.type, device: s.ring.name || 'device' };
      } finally { await ring.evalJs(s, BLUR_OFF_JS, 10000).catch(() => {}); }
    }
    const cap = await s.page.evaluate(CAPTURE_JS);
    try {
      if (refusal(cap, cfg().skipHosts)) return { cap };
      // Playwright puts the style in for this one picture only: the live session never shows the blur
      const image = await s.page.screenshot({ type: 'jpeg', quality: 72, style: BLUR_CSS });
      return { cap, image, type: 'jpeg', device: 'cluster' };
    } finally { await s.page.evaluate(BLUR_OFF_JS).catch(() => {}); }
  }

  /** After a page was read: keep it, if collection is on and it is time. Never throws, never slows the caller. */
  async function maybeCapture(s, { reason = 'analyze' } = {}) {
    const c = cfg();
    if (!c.on || !s || st.busy >= 2) return null;
    const last = bySession.get(s.id) || {};
    if (last.at && now() - last.at < c.every * 1000) return null;
    bySession.set(s.id, { ...last, at: now() });
    st.busy++;
    try {
      const got = await capture(s);
      const why = refusal(got.cap, c.skipHosts);
      if (why) { st.skipped++; st.lastSkip = why; return { skipped: why }; }
      const sig = signature(got.cap);
      if (sig === last.sig) { st.skipped++; st.lastSkip = 'the same layout as the last screen'; return { skipped: 'same layout' }; }
      bySession.set(s.id, { at: now(), sig });
      const size = imageSize(got.image);
      if (!size) throw new Error('the screenshot could not be read');
      // the picture must be the viewport: a different shape (a whole phone screen) would put every box elsewhere
      if (Math.abs(size.h / size.w - got.cap.vh / got.cap.vw) > 0.04) { st.skipped++; st.lastSkip = 'the screenshot is not the page view'; return { skipped: 'shape' }; }
      const body = {
        v: 1, at: new Date(now()).toISOString(), reason, device: got.device, url: got.cap.url, host: got.cap.host, lang: got.cap.lang,
        viewport: { w: got.cap.vw, h: got.cap.vh, dpr: got.cap.dpr }, image: { w: size.w, h: size.h, type: got.type, b64: got.image.toString('base64') },
        elements: got.cap.elements.slice(0, MAX_ELEMENTS), blurred: got.cap.blurred,
      };
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
      let r;
      try { r = await fetchImpl(`${c.url}/api/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ingest-key': c.key }, body: JSON.stringify(body), signal: ctl.signal }); }
      finally { clearTimeout(t); }
      if (!r.ok) throw new Error(`the screens app answered ${r.status}: ${String(await r.text().catch(() => '')).slice(0, 160)}`);
      st.sent++; st.lastAt = new Date(now()).toISOString(); st.lastError = null;
      return { sent: true, elements: body.elements.length };
    } catch (e) {
      st.failed++; st.lastError = String(e && e.message || e).slice(0, 240);
      try { log.warn && log.warn(`[screens] ${st.lastError}`); } catch (_) { /* no log */ }
      return { error: st.lastError };
    } finally { st.busy--; }
  }

  function forget(sessionId) { bySession.delete(sessionId); }
  function status() { const c = cfg(); return { on: c.on, url: c.url || null, everySec: c.every, skipHosts: c.skipHosts, ...st }; }
  return { maybeCapture, forget, status, capture };
}

module.exports = { createScreenSet, CAPTURE_JS, BLUR_CSS, BLUR_ON_JS, BLUR_OFF_JS, KINDS, refusal, signature, imageSize, MAX_ELEMENTS };
