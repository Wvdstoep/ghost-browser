'use strict';
/*
 * REPLAYS OF APPS ON THE OWNER'S PHONE (owner 2026-12-30). An app screen is a numbered list like a page, so the
 * recorder, the matching, the rows and the rule about sending are the ones of the browser; only the calls differ.
 * App control's own limits stay in force on every step: the allow list, the lock screen and the Stop button.
 */
const elements = (d) => (Array.isArray(d && d.elements) ? d.elements : []).filter((e) => e.enabled !== false).map((e) => {
  const b = Array.isArray(e.bounds) ? e.bounds : [0, 0, 0, 0];
  return { index: e.i, tag: '', type: e.password ? 'password' : '', role: e.editable ? 'textbox' : String(e.role || ''), text: String((e.editable ? '' : e.text) || e.desc || '').slice(0, 200),
    placeholder: String(e.hint || ''), ariaLabel: String(e.desc || ''), id: String(e.id || '').split('/').pop(), editable: !!e.editable, left: b[0], top: b[1], width: b[2], height: b[3] };
});
const page = (d) => ({ url: `app:${(d && d.pkg) || ''}`, title: (d && d.label) || '', elements: elements(d), content: String((d && d.text) || '') });

/** A connector's app_ call as what the recorder understands: [tool, args, data] (one app_read is a look AND a read). */
function asSteps(tool, a, data) {
  const at = { url: undefined };
  switch (tool) {
    case 'app_open': return [['app_open', { pkg: (data && data.pkg) || a.pkg, label: (data && data.label) || a.label, ...(a.mode ? { mode: a.mode } : {}) }, at]];
    case 'app_read': { const p = page(data); return [['browser_analyze', {}, p], ['browser_read', { glance: true }, p]]; }
    case 'app_tap': return [a.index != null ? ['browser_click', { index: a.index, long: a.long }, at] : a.text != null ? ['browser_click', { text: a.text, long: a.long }, at] : ['browser_click_at', { x: a.x, y: a.y }, at]];
    case 'app_type': return [['browser_type', { index: a.index, text: a.text, submit: a.submit, clear: a.clear }, at]];
    case 'app_key': return [['browser_press_key', { key: a.key }, at]];
    case 'app_scroll': return [['app_scroll', { direction: a.direction }, at]];
    case 'app_swipe': return [['app_swipe', { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, ms: a.ms }, at]];
    case 'app_wait_for': return [['browser_wait_for', { text: a.text }, at]];
    default: return [];
  }
}

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));
const post = (op) => (a, _b, run) => ['POST', `/v1/apps/${op}`, defined({ ...a, device: run.device || run.replay.device })];
const ROUTE = {
  app_open: (a, b, run) => post('open')(a.pkg ? { pkg: a.pkg, mode: a.mode } : { label: a.label, mode: a.mode }, b, run),
  browser_analyze: post('read'),
  browser_read: (_a, b, run) => post('read')({}, b, run),
  browser_click: (a, b, run) => post('tap')({ index: a.index, text: a.text, long: a.long || undefined }, b, run),
  browser_click_at: post('tap'),
  browser_type: (a, b, run) => post('type')({ index: a.index, text: a.text, submit: a.submit || undefined, clear: a.clear }, b, run),
  browser_press_key: (a, b, run) => post('key')({ key: a.key === 'Back' ? 'back' : a.key }, b, run),
  browser_scroll: (a, b, run) => post('scroll')({ direction: a.dy < 0 ? 'up' : 'down' }, b, run),
  app_scroll: post('scroll'),
  app_swipe: post('swipe'),
  browser_wait_for: (a, b, run) => post('wait')({ text: a.text, timeoutMs: 30000 }, b, run),
};

module.exports = { asSteps, page, elements, ROUTE };
