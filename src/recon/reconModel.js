'use strict';
/*
 * THE RECON POLICY MODEL (P3 of the plan, trainable now; 2026-12-27).
 *
 * A tiny value model: one small linear regressor per module that predicts, from the scan state (reconDataset
 * features), the severity-weighted yield of running that module next. No dependency, no GPU — it trains by gradient
 * descent in the Node process in milliseconds and serialises to a few kilobytes of JSON. The scan loop asks it to
 * RANK the untried modules; the full sweep stays the fallback and the thing it is measured against. It never decides
 * a finding is real — it only decides what is worth running next.
 */
const fs = require('fs');
const path = require('path');
const { MODULES, FEATURE_LEN, extractFeatures } = require('./reconDataset');

const file = () => path.join(process.env.PROFILE_DIR || '/profiles', 'training', 'recon-model.json');

/** Fit one module's weights (ridge regression by gradient descent). rows: [{x, y}]. → { w:[], b } */
function fitOne(rows, { epochs = 300, lr = 0.05, l2 = 1e-3 } = {}) {
  const n = rows.length; const dim = FEATURE_LEN;
  let w = new Array(dim).fill(0); let b = 0;
  if (!n) return { w, b, n: 0 };
  for (let ep = 0; ep < epochs; ep++) {
    const gw = new Array(dim).fill(0); let gb = 0;
    for (const r of rows) {
      let pred = b; for (let j = 0; j < dim; j++) pred += w[j] * r.x[j];
      const e = pred - r.y;
      for (let j = 0; j < dim; j++) gw[j] += e * r.x[j];
      gb += e;
    }
    for (let j = 0; j < dim; j++) w[j] -= lr * (gw[j] / n + l2 * w[j]);
    b -= lr * (gb / n);
  }
  return { w, b, n };
}

/** Train a model from dataset rows (reconDataset.buildDataset). → { trainedAt, featureLen, perModule:{m:{w,b,n}}, counts } */
function train(rows, opts = {}) {
  const byModule = {}; for (const r of rows) (byModule[r.module] = byModule[r.module] || []).push(r);
  const perModule = {}; const counts = {};
  for (const m of MODULES) { perModule[m] = fitOne(byModule[m] || [], opts); counts[m] = (byModule[m] || []).length; }
  return { trainedAt: new Date().toISOString(), featureLen: FEATURE_LEN, rows: rows.length, perModule, counts };
}

function scoreOne(model, m, x) {
  const p = model.perModule && model.perModule[m]; if (!p || !p.n) return null;
  let s = p.b; for (let j = 0; j < x.length; j++) s += (p.w[j] || 0) * x[j];
  return s;
}

/** Rank untried modules by predicted yield. state → [{module, score}] desc; modules the model has not learned fall last. */
function rankModules(model, state, { exclude = new Set() } = {}) {
  const x = extractFeatures(state);
  const scored = MODULES.filter((m) => !exclude.has(m)).map((m) => ({ module: m, score: scoreOne(model, m, x) }));
  const known = scored.filter((s) => s.score != null).sort((a, b) => b.score - a.score);
  const unknown = scored.filter((s) => s.score == null);   // never trained for this module: keep, but after the known
  return [...known, ...unknown];
}

function save(model) { try { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify(model), { mode: 0o600 }); return true; } catch { return false; } }
function load() { try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return null; } }
function status() { const m = load(); return m ? { trainedAt: m.trainedAt, rows: m.rows, featureLen: m.featureLen, modulesTrained: Object.values(m.counts || {}).filter((c) => c > 0).length, modulesTotal: MODULES.length } : { trainedAt: null, modulesTrained: 0, modulesTotal: MODULES.length }; }

module.exports = { train, fitOne, rankModules, scoreOne, save, load, status, file };
