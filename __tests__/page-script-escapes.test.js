/*
 * Scripts for the page live in template strings. There "\s" is a plain "s" (2026-12-31: the phone's element
 * list read "kapper hilver um" and "View li t"), so a regular expression in one needs "\\s".
 */
import { it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import * as acorn from 'acorn';

const root = path.join(__dirname, '..', 'src');
const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : /\.js$/.test(e.name) ? [path.join(d, e.name)] : []));

it('no template string loses the backslash of a regular expression', () => {
  const lost = [];
  for (const f of files(root)) {
    const src = fs.readFileSync(f, 'utf8');
    const seen = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(seen); return; }
      if (n.type === 'TaggedTemplateExpression') { seen(n.quasi.expressions); return; }   // String.raw keeps them
      if (n.type === 'TemplateLiteral') for (const q of n.quasis) if (/(^|[^\\])(\\\\)*\\[sdwSDWb]/.test(q.value.raw)) lost.push(`${path.relative(root, f)} near line ${src.slice(0, q.start).split('\n').length}`);
      for (const k of Object.keys(n)) seen(n[k]);
    };
    seen(acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true }));
  }
  expect(lost).toEqual([]);
});
