// Drop set : total de reps par série, comparabilité (mêmes charges) et charges proposées pour la prochaine fois.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/Muscu.html'), 'utf8');
const dep = name => {
  const i = html.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name);
  let d = 0, j = html.indexOf('{', i);
  for (; j < html.length; j++) { if (html[j] === '{') d++; if (html[j] === '}') { d--; if (!d) break; } }
  return html.slice(i, j + 1) + '\n';
};
const ctx = {}; vm.createContext(ctx);
vm.runInContext(['dropSeriesTotals', 'dropSameLoads', 'dropNextLoads'].map(dep).join('') + '\nthis.f = { dropSeriesTotals, dropSameLoads, dropNextLoads };', ctx);
const plain = v => JSON.parse(JSON.stringify(v));
const F = ctx.f;
const mk = (rs, done = true) => [[12, 0], [9, 1], [6, 2], [12, 0], [9, 1], [6, 2]].map(([weight, dropStep], i) => ({ weight, dropStep, reps: rs[i], done }));

test('total de reps par série (départ + drops)', () => {
  const t = plain(F.dropSeriesTotals(mk([12, 10, 6, 12, 8, 7]), false));
  assert.deepEqual(t.map(x => x.reps), [28, 27]);
  assert.deepEqual(t[0].loads, [12, 9, 6]);
  assert.deepEqual(t[0].parts, [{ weight: 12, reps: 12 }, { weight: 9, reps: 10 }, { weight: 6, reps: 6 }]);
});

test('série non terminée : marquée incomplète et ses paliers non faits ne comptent pas', () => {
  const s = mk([12, 10, 12, 0, 0, 0]); s[3].done = s[4].done = s[5].done = false;
  const t = plain(F.dropSeriesTotals(s, true));
  assert.equal(t[0].complete, true); assert.equal(t[0].reps, 34);
  assert.equal(t[1].complete, false); assert.equal(t[1].reps, 0);
});

test('comparable seulement si les charges sont identiques', () => {
  const a = F.dropSeriesTotals(mk([12, 10, 6, 12, 8, 7]), false)[0];
  const b = F.dropSeriesTotals(mk([10, 9, 8, 0, 0, 0]), false)[0];
  assert.equal(F.dropSameLoads(a, b), true);
  const c = { ...b, loads: [13, 10, 6.5] };
  assert.equal(F.dropSameLoads(a, c), false);
  assert.equal(F.dropSameLoads(a, null), false);
});

test('charges proposées : départ +1 kg (+2,5 kg dès 20 kg), drops en mêmes proportions, arrondis 0,5 kg', () => {
  assert.deepEqual(plain(F.dropNextLoads([12, 9, 6])), [13, 10, 6.5]);
  assert.deepEqual(plain(F.dropNextLoads([20, 15, 10])), [22.5, 17, 11.5]);
  assert.deepEqual(plain(F.dropNextLoads([0, 0, 0])), [0, 0, 0]);
});
