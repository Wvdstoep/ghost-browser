'use strict';
/*
 * screenWalks.js — COLLECTION WALKS PER PLATFORM (owner 2026-12-05: "build the collection walks per platform").
 *
 * The screen model must know the platforms Ghost Browser works on — their search boxes, result lists, menus and
 * dialogs — on a desktop and on a phone-sized screen. Waiting for normal use leaves gaps (a menu nobody opened, the
 * mobile layout), so a walk goes through each target platform on purpose and keeps a screen at every step
 * (screenSet.js: blurred, controls boxed, the same refusals).
 *
 * READ-ONLY, ALWAYS. A walk only opens addresses, types into a SEARCH box, opens a result, opens a menu and closes it
 * again (Escape), and scrolls. It never likes, posts, comments, sends, joins, follows or saves — every click target is
 * written out below and is one of those harmless kinds; a step that cannot find its target is skipped, never guessed.
 * It runs in the owner's own browser profile (the logins), one walk at a time, with pauses like a person's.
 *
 * Mobile: the walk's page is set to 412 × 915 (a common phone) for the mobile pass and back afterwards; real phone
 * screens also come from sessions on the owner's phone.
 */

const MOBILE = { width: 412, height: 915 };
const QUERIES = {
  maps: ['kapper Utrecht', 'bakker Amsterdam', 'garage Rotterdam', 'tandarts Den Haag', 'fryzjer Warszawa', 'warsztat samochodowy Gdańsk', 'restaurant Eindhoven'],
  search: ['opel astra k occasion', 'beste kapper utrecht', 'wat kost een website laten maken', 'prognoza pogody gdańsk', 'nis2 wetgeving mkb'],
  fb: ['bakker', 'kapper', 'ondernemers', 'auto', 'marketing'],
  li: ['bakkerij', 'webdesign', 'garage', 'marketing bureau'],
  yt: ['website maken tutorial', 'kapsel trends', 'opel astra review', 'ondernemen tips', 'przepis na pierogi'],
  social: ['ondernemers', 'marketing', 'autos', 'webdesign', 'restaurant'],
};
const pick = (list, i) => list[Math.abs(i) % list.length];

/*
 * The walks. Step kinds: go (an address) · wait (ms) · shot (keep this screen) · search (type into the page's search box
 * and press Enter) · click (a NAMED harmless target: a result, a tab, a menu button) · key (Escape) · scroll (px).
 * optional: a step whose target is missing is skipped without failing the walk.
 */
function walks(seed = 0) {
  return {
    'google.com/maps': [
      { go: 'https://www.google.com/maps?hl=nl' }, { wait: 3500 }, { shot: 'maps home' },
      { search: pick(QUERIES.maps, seed) }, { wait: 4500 }, { shot: 'maps results' },
      { scroll: 700, in: '[role="feed"]', optional: true }, { wait: 2000 }, { shot: 'maps results scrolled' },
      { click: { selector: '[role="feed"] a[href*="/maps/place/"]' }, optional: true }, { wait: 4000 }, { shot: 'maps place' },
      { click: { selector: 'button[role="tab"]:nth-of-type(2), button[aria-label*="Reviews" i], button[aria-label*="Reviews" i], button[aria-label*="Recensies" i]' }, optional: true }, { wait: 2500 }, { shot: 'maps place tab' },
      { key: 'Escape' }, { wait: 1500 }, { shot: 'maps back' },
    ],
    'google.com': [
      { go: `https://www.google.com/search?hl=nl&q=${encodeURIComponent(pick(QUERIES.search, seed))}` }, { wait: 3000 }, { shot: 'search results' },
      { scroll: 900 }, { wait: 1500 }, { shot: 'search results scrolled' },
      { click: { selector: 'a[href*="tbm=isch"], a[href*="udm=2"]' }, optional: true }, { wait: 3000 }, { shot: 'image results' },
    ],
    'facebook.com': [
      { go: 'https://www.facebook.com/' }, { wait: 4500 }, { shot: 'facebook home' },
      { scroll: 1200 }, { wait: 2500 }, { shot: 'facebook feed' },
      { click: { selector: '[aria-label="Notifications"], [aria-label="Meldingen"], [aria-label="Powiadomienia"]' }, optional: true }, { wait: 2500 }, { shot: 'facebook notifications' },
      { key: 'Escape' }, { wait: 1000 },
      { go: 'https://www.facebook.com/groups/feed/' }, { wait: 4500 }, { shot: 'facebook groups' },
      { go: 'https://www.facebook.com/marketplace/' }, { wait: 4500 }, { shot: 'facebook marketplace' },
      { go: `https://www.facebook.com/search/top?q=${encodeURIComponent(pick(QUERIES.fb, seed))}` }, { wait: 4500 }, { shot: 'facebook search' },
      { click: { selector: '[aria-label="Messenger"], [aria-label="Chats"]' }, optional: true }, { wait: 2500 }, { shot: 'facebook chats menu' },
      { key: 'Escape' }, { wait: 1000 },
    ],
    'linkedin.com': [
      { go: 'https://www.linkedin.com/feed/' }, { wait: 4500 }, { shot: 'linkedin feed' },
      { go: `https://www.linkedin.com/search/results/companies/?keywords=${encodeURIComponent(pick(QUERIES.li, seed))}` }, { wait: 4500 }, { shot: 'linkedin company search' },
      { go: 'https://www.linkedin.com/jobs/' }, { wait: 4500 }, { shot: 'linkedin jobs' },
    ],
    'instagram.com': [
      { go: 'https://www.instagram.com/' }, { wait: 4500 }, { shot: 'instagram home' },
      { go: 'https://www.instagram.com/explore/' }, { wait: 4500 }, { shot: 'instagram explore' },
    ],
    'mail.google.com': [
      { go: 'https://mail.google.com/mail/u/0/#inbox' }, { wait: 6000 }, { shot: 'gmail inbox' },
      { click: { selector: '[aria-label="Instellingen"], [aria-label="Settings"], [aria-label="Ustawienia"]' }, optional: true }, { wait: 2500 }, { shot: 'gmail settings panel' },
      { key: 'Escape' }, { wait: 1000 },
    ],
    'youtube.com': [
      { go: 'https://www.youtube.com/' }, { wait: 4500 }, { shot: 'youtube home' },
      { go: `https://www.youtube.com/results?search_query=${encodeURIComponent(pick(QUERIES.yt, seed))}` }, { wait: 4000 }, { shot: 'youtube results' },
      { scroll: 900 }, { wait: 2000 }, { shot: 'youtube results scrolled' },
      { click: { selector: 'a#video-title, ytm-video-with-context-renderer a[href^="/watch"], a[href^="/watch"]' }, optional: true }, { wait: 5000 }, { shot: 'youtube video' },
      { go: 'https://www.youtube.com/feed/subscriptions' }, { wait: 4000 }, { shot: 'youtube subscriptions' },
    ],
    'x.com': [
      { go: 'https://x.com/home' }, { wait: 5000 }, { shot: 'x home' },
      { scroll: 1000 }, { wait: 2000 }, { shot: 'x timeline' },
      { go: 'https://x.com/explore' }, { wait: 4500 }, { shot: 'x explore' },
      { go: `https://x.com/search?q=${encodeURIComponent(pick(QUERIES.social, seed))}&src=typed_query` }, { wait: 4500 }, { shot: 'x search' },
      { go: 'https://x.com/notifications' }, { wait: 4500 }, { shot: 'x notifications' },
    ],
    'tiktok.com': [
      { go: 'https://www.tiktok.com/' }, { wait: 6000 }, { shot: 'tiktok for you' },
      { go: 'https://www.tiktok.com/explore' }, { wait: 5000 }, { shot: 'tiktok explore' },
      { go: `https://www.tiktok.com/search?q=${encodeURIComponent(pick(QUERIES.social, seed))}` }, { wait: 5000 }, { shot: 'tiktok search' },
      { scroll: 900 }, { wait: 2500 }, { shot: 'tiktok search scrolled' },
    ],
    'colab.research.google.com': [
      { go: 'https://colab.research.google.com/' }, { wait: 6000 }, { shot: 'colab open dialog' },
      { key: 'Escape' }, { wait: 2000 }, { shot: 'colab home' },
    ],
  };
}
const PLATFORMS = Object.keys(walks());
/*
 * WHERE A WALK RUNS (owner 2026-12-05: "build the walks on the phone"). The owner's logins live on the phone, and no
 * profile on the server is signed in (measured: every Facebook page there was the login form). So a platform that
 * needs a login walks ONLY on the phone that holds it, with its own login and home connection, in the app's invisible
 * window; the public ones walk on the phone too for the mobile screens, and on the server for the desktop ones.
 * Only the big platforms (owner 2026-12-06: "only large companies like facebook google"): AutoScout24 is not walked (the
 * WONKWINK collector goes through it every day), nor Useme.
 */
// X shows nothing without a login; TikTok refuses a datacenter address: both walk on the phone only
const NEEDS_LOGIN = new Set(['facebook.com', 'linkedin.com', 'instagram.com', 'mail.google.com', 'colab.research.google.com', 'x.com', 'tiktok.com']);
const siteOf = (platform) => { const first = (walks()[platform] || []).find((st) => st.go); return first ? first.go : `https://${platform}/`; };

const SEARCH_BOX = 'input[name="q"]:visible, #searchboxinput:visible, input[type="search"]:visible, [role="searchbox"]:visible, input[role="combobox"]:visible, input[aria-label*="Zoek" i]:visible, input[aria-label*="Search" i]:visible';

/*
 * Cookie walls (measured 2026-12-05: Google Maps from the server opens "Voordat je verdergaat" and the button is drawn
 * after domcontentloaded, so one early try found nothing and the whole Maps walk stayed on the wall): try a few times,
 * and after a click give the page time to go where it was going.
 */
async function passConsent(page, consent, tries = 3) {
  for (let i = 0; i < tries; i++) {
    await page.waitForTimeout(1200);
    const hit = await Promise.resolve(consent(page)).catch(() => null);
    if (hit) { await page.waitForTimeout(2500); return hit; }
  }
  return null;
}

/** One walk on one page. `capture(page, label)` keeps a screen; `pause()` waits like a person between steps. */
async function runWalk(page, platform, form, { capture, pause = () => new Promise((r) => setTimeout(r, 1500 + Math.random() * 2000)), log = console, seed = 0, consent = null }) {
  const steps = walks(seed)[platform];
  if (!steps) throw new Error(`no walk for ${platform} (there are: ${PLATFORMS.join(', ')})`);
  const out = { platform, form, steps: 0, shots: 0, kept: 0, skipped: [], errors: [] };
  const resize = !page.onDevice && typeof page.setViewportSize === 'function';   // a phone is the size it is
  const before = resize && typeof page.viewportSize === 'function' ? page.viewportSize() : null;
  if (form === 'mobile' && resize) await page.setViewportSize(MOBILE);
  page.__gbsWalking = true;   // the page-load watcher leaves this page to the walk (else every screen is kept twice)
  try {
    for (const st of steps) {
      out.steps++;
      try {
        if (st.go) { await page.goto(st.go, { waitUntil: 'domcontentloaded', timeout: 30000 }); if (consent && !page.onDevice) await passConsent(page, consent); }   // the phone's navigate accepts cookie walls itself
        else if (st.wait) await page.waitForTimeout(st.wait);
        else if (st.search) {
          const box = page.locator(SEARCH_BOX).first();
          await box.click({ timeout: 8000 }); await box.fill(st.search, { timeout: 8000 }); await box.press('Enter');
        } else if (st.click) await page.locator(st.click.selector).first().click({ timeout: 8000 });
        else if (st.key) await page.keyboard.press(st.key);
        else if (st.scroll) {
          if (st.in) { const el = page.locator(st.in).first(); await el.hover({ timeout: 5000 }); }
          await page.mouse.wheel(0, st.scroll);
        } else if (st.shot) {
          out.shots++;
          const r = await capture(page, st.shot);
          if (r && r.sent) out.kept++; else if (r && r.skipped) out.skipped.push(`${st.shot}: ${r.skipped}`); else if (r && r.error) out.errors.push(`${st.shot}: ${r.error}`);
          // the profile is not signed in here (measured 2026-12-05: every Facebook page on the server was the login form):
          // the rest of this walk would only meet login pages, so it stops and says so
          if (r && r.skipped && /password field|sign-in/.test(r.skipped) && out.kept === 0) { out.notSignedIn = true; break; }
        }
      } catch (e) {
        if (!st.optional) out.errors.push(`${Object.keys(st)[0]}: ${String(e.message || e).split('\n')[0].slice(0, 160)}`);
      }
      if (!st.wait && !st.shot) await pause();
    }
  } finally {
    page.__gbsWalking = false;
    if (form === 'mobile' && resize && before) await page.setViewportSize(before).catch(() => {});
  }
  try { log.info && log.info(`[screens] walk ${platform} ${form}: ${out.notSignedIn ? 'not signed in in this profile, stopped; ' : ''}${out.kept} kept of ${out.shots} screens${out.errors.length ? `, ${out.errors.length} step(s) failed` : ''}`); } catch (_) { /* no log */ }
  return out;
}

/**
 * The walker: one run at a time, over the asked platforms and forms.
 *   mobile  → openDeviceSession(site): the phone holding the login ({ id, page, capture, device, close } or { skip })
 *   desktop → openSession(): the server's browser, public platforms only (no login lives there)
 * A public platform whose phone is offline falls back to the server at phone size; a login platform waits for the phone.
 */
function createWalker({ openSession, openDeviceSession = null, screenSet, log = console, consent = null, now = Date.now, pause = undefined }) {
  let run = null;
  let last = null;
  async function start({ platforms = PLATFORMS, forms = ['desktop', 'mobile'] } = {}) {
    if (run) throw Object.assign(new Error(`a walk is already running (${run.at}): wait for it, screens_status shows it`), { status: 409 });
    const want = (Array.isArray(platforms) && platforms.length ? platforms : PLATFORMS).map((p) => String(p).toLowerCase());
    const bad = want.filter((p) => !PLATFORMS.includes(p));
    if (bad.length) throw Object.assign(new Error(`no walk for ${bad.join(', ')} (there are: ${PLATFORMS.join(', ')})`), { status: 400 });
    const fs = (Array.isArray(forms) && forms.length ? forms : ['desktop', 'mobile']).filter((f) => f === 'desktop' || f === 'mobile');
    if (!screenSet.status().on) throw Object.assign(new Error('screen collection is off: screens_setup first'), { status: 409 });
    run = { at: new Date(now()).toISOString(), platforms: want, forms: fs, done: [], current: null };
    const seed = Math.floor(now() / 86400000);   // other searches every day
    (async () => {
      let server = null;
      try {
        for (const p of want) for (const f of fs) {
          run.current = `${p} ${f}`;
          let sess = null; let where = 'server';
          if (f === 'mobile' && openDeviceSession) {
            const d = await openDeviceSession(siteOf(p)).catch((e) => ({ skip: String(e.message || e) }));
            if (d && d.page) { sess = d; where = d.device || 'phone'; }
            else if (NEEDS_LOGIN.has(p)) { run.done.push({ platform: p, form: f, where: 'phone', skippedWalk: (d && d.skip) || 'no phone online' }); continue; }
          }
          if (!sess) {
            if (NEEDS_LOGIN.has(p)) { run.done.push({ platform: p, form: f, where: 'server', skippedWalk: 'the login is on the phone, not on the server: this platform walks on the phone (mobile)' }); continue; }
            if (!server) server = await openSession();
            sess = server;
          }
          const capSession = sess.capture || { id: `${sess.id}:walk`, page: sess.page };
          const r = await runWalk(sess.page, p, f, { capture: () => screenSet.maybeCapture(capSession, { reason: 'walk', force: true }), log, seed, consent, ...(pause ? { pause } : {}) });
          r.where = where;
          run.done.push(r);
          if (sess !== server && sess.close) await sess.close().catch(() => {});
        }
      } catch (e) { run.error = String(e.message || e).slice(0, 240); try { log.warn && log.warn(`[screens] walk stopped: ${run.error}`); } catch (_) { /* no log */ } }
      finally {
        if (server) await server.close().catch(() => {});
        run.current = null; run.finishedAt = new Date(now()).toISOString(); last = run; run = null;
      }
    })();
    return { started: true, platforms: want, forms: fs };
  }
  const status = () => ({ running: run ? { ...run } : null, last });
  return { start, status, PLATFORMS };
}

/*
 * THE NIGHTLY WALK (owner 2026-12-06: "add a daily walk at night"). Once a night, from screenSetWalkHour (Europe/Warsaw,
 * the owner's clock) until three hours later, one walk over every platform, desktop and mobile — the phone is on the
 * charger then. The night's date is written before the walk starts, so a restart or a failed start never walks twice.
 */
function localDay(d, tz = 'Europe/Warsaw') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}
function nightlyDue(cfg, d, tz = 'Europe/Warsaw') {
  if (!cfg || !cfg.screenSetOn || cfg.screenSetWalkNightly === false) return null;
  const start = Number.isFinite(Number(cfg.screenSetWalkHour)) ? Number(cfg.screenSetWalkHour) : 3;
  const { date, hour } = localDay(d, tz);
  const into = (hour - start + 24) % 24;
  if (into >= 3) return null;
  if (cfg.screenSetWalkLast === date) return null;
  return date;
}
function createNightly({ settings, save, walker, log = console, now = Date.now, tz = 'Europe/Warsaw' }) {
  async function tick() {
    const cfg = settings();
    const date = nightlyDue(cfg, new Date(now()), tz);
    if (!date) return null;
    if (walker.status().running) return null;   // a walk asked for by hand is running: try again at the next tick
    save({ screenSetWalkLast: date });
    try { const r = await walker.start({}); try { log.info && log.info(`[screens] nightly walk ${date} started`); } catch (_) { /* no log */ } return r; }
    catch (e) { try { log.warn && log.warn(`[screens] nightly walk ${date} not started: ${e.message}`); } catch (_) { /* no log */ } return null; }
  }
  return { tick };
}

module.exports = { createNightly, nightlyDue, localDay, createWalker, runWalk, passConsent, walks, PLATFORMS, NEEDS_LOGIN, siteOf, MOBILE, SEARCH_BOX };
