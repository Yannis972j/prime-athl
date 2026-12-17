// Un drop set est affiché comme un bloc « DROP SET » (orange), pas comme « CLASSIQUE » : liste « Suite » de la
// séance, aperçus, historique. Une série classique ou un exercice sans vrais paliers reste « CLASSIQUE ».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/Muscu.html'), 'utf8');
const fn = name => {
  const i = html.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name);
  let d = 0, j = html.indexOf('{', i);
  for (; j < html.length; j++) { if (html[j] === '{') d++; if (html[j] === '}') { d--; if (!d) break; } }
  return html.slice(i, j + 1) + '\n';
};
const line = start => { const i = html.indexOf(start); assert.ok(i >= 0, start); return html.slice(i, html.indexOf('\n', i)) + '\n'; };
const src = 'const T={accent:"#fff",brand:"#f0a"};\n'
  + line('const STYLE_COLORS=') + line('const CIRCUIT_COLORS=')
  + ['isDropSet', 'groupExercises', 'groupHeaderInfo', 'exType', 'groupExercisesByType'].map(fn).join('')
  + '\nthis.f={groupExercises,groupExercisesByType,groupHeaderInfo};';
const ctx = {}; vm.createContext(ctx); vm.runInContext(src, ctx);
const F = ctx.f;
const plain = v => JSON.parse(JSON.stringify(v));
const classic = n => ({ name: n, style: 'CLASSIQUE', sets: [{ weight: 40, reps: 10 }] });
const drop = n => ({ name: n, style: 'CLASSIQUE', dropSet: true, sets: [{ weight: 14, dropStep: 0 }, { weight: 10, dropStep: 1 }, { weight: 7, dropStep: 2 }] });

test('groupExercises : le drop set a son propre bloc « DROP SET »', () => {
  const g = plain(F.groupExercises([classic('A'), drop('Élévation latérale haltères'), classic('B')]));
  assert.deepEqual(g.map(x => x.style), ['CLASSIQUE', 'DROPSET', 'CLASSIQUE']);
  assert.equal(g[1].items[0].idx, 1);
  const h = plain(F.groupHeaderInfo(F.groupExercises([drop('X')])[0]));
  assert.equal(h.hTxt, 'DROP SET');
  assert.equal(h.color, '#E07020');
});

test('groupExercisesByType (séances terminées) : même libellé', () => {
  const g = plain(F.groupExercisesByType([classic('A'), drop('X')]));
  assert.deepEqual(g.map(x => x.style), ['CLASSIQUE', 'DROPSET']);
  assert.equal(plain(F.groupHeaderInfo(F.groupExercisesByType([drop('X')])[0])).hTxt, 'DROP SET');
});

test('un exercice marqué dropSet SANS vrais paliers reste classique', () => {
  const fake = { name: 'Y', style: 'CLASSIQUE', dropSet: true, sets: [{ weight: 10, dropStep: 0 }, { weight: 10, dropStep: 0 }] };
  assert.deepEqual(plain(F.groupExercises([fake])).map(x => x.style), ['CLASSIQUE']);
  assert.deepEqual(plain(F.groupExercisesByType([fake])).map(x => x.style), ['CLASSIQUE']);
});
