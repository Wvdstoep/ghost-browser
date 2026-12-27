'use strict';
/*
 * WHERE A SOURCE-CODE AUDIT MAY READ (2026-12-27, found while bringing these modules into the corpus).
 *
 * gb_audit_prototype_gadgets and gb_audit_dependency_confusion read a project directory, and took ANY path from the
 * caller (defaulting to the browser's own working directory). Any key that can start the operator could have pointed
 * them at /profiles (cookie stores, token files) or the browser's own install. They now read only inside the code
 * audit folder: <profiles>/code-audit/<project> (CODE_AUDIT_ROOT to choose). Put the code to audit there (a clone, an
 * extracted archive); a path outside it, or one that climbs out, is refused.
 */
const fs = require('fs');
const path = require('path');

const root = () => path.resolve(process.env.CODE_AUDIT_ROOT || path.join(process.env.PROFILE_DIR || '/profiles', 'code-audit'));

function resolveProjectDir(projectDir) {
  const r = root();
  const want = path.resolve(r, String(projectDir || '').replace(/^[/\\]+/, ''));
  if (want !== r && !want.startsWith(r + path.sep)) { const e = new Error(`source audits read only inside ${r}: put the project there (a clone or an extracted archive)`); e.status = 403; throw e; }
  let real; try { real = fs.realpathSync(want); } catch { const e = new Error(`no project at ${want}: put the code to audit under ${r}`); e.status = 404; throw e; }
  const realRoot = (() => { try { return fs.realpathSync(r); } catch { return r; } })();
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) { const e = new Error('that project path leads outside the code audit folder (a link)'); e.status = 403; throw e; }
  return real;
}

module.exports = { resolveProjectDir, root };
