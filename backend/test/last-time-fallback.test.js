// « Dernière fois » après l'import d'un nouveau programme : les séances sont renommées (autre titre de bloc),
// mais l'exercice garde son nom — sa dernière perf doit être retrouvée, et le récap doit continuer de comparer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/Muscu.html'), 'utf8');
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(start, i + 1);
}
const names = ['normExerciseName', 'isUnilateralName', 'isUnilateralEx', 'isAssistedName', 'isAssistedEx', 'sessionVolumeOf', 'setDistanceM', 'cardioDistanceTotal', 'buildLastExData', 'exerciseRecentPerfs', 'buildSessionComparison'];
const f = new Function(`${names.map(extractFn).join('\n')}\nreturn { buildLastExData, exerciseRecentPerfs, buildSessionComparison };`)();

const S = (weight, reps) => ({ weight, reps, done: true });
const ex = (name, sets) => ({ name, sets });
const sess = (id, name, date, exercises, extra = {}) => ({ id, name, date, exercises, ...extra });
const OLD = 'LEGS · QUADRICEPS / FORCE', NEW = 'ÉPAULES B · VOLUME';
const D1 = '2026-11-20T10:00:00Z', D2 = '2026-11-27T10:00:00Z';

test('« Dernière fois » : même nom de séance prioritaire', () => {
  const h = [sess('a', NEW, D1, [ex('Squat', [S(100, 5)])]), sess('b', OLD, D2, [ex('Squat', [S(60, 12)])])];
  assert.equal(f.buildLastExData(h, NEW).squat.weight, 100, 'la séance de même nom passe avant la plus récente');
});

test('programme réimporté (séance renommée) : repli sur la dernière perf de l\'exercice, même nom', () => {
  const h = [sess('a', OLD, D1, [ex('Élévation latérale', [S(10, 8), S(10, 8)]), ex('Squat', [S(100, 5)])]), sess('b', OLD, D2, [ex('Élévation latérale', [S(12, 8)])])];
  const m = f.buildLastExData(h, NEW);
  assert.equal(m['elevation laterale'].weight, 12, 'la plus récente, toutes séances confondues');
  assert.equal(m.squat.weight, 100);
  assert.equal(f.buildLastExData(h, NEW).inconnu, undefined, 'exercice jamais fait : rien');
});

test('décharge toujours ignorée, y compris dans le repli', () => {
  const h = [sess('a', OLD, D1, [ex('Squat', [S(100, 5)])]), sess('b', OLD, D2, [ex('Squat', [S(60, 5)])], { deload: true })];
  assert.equal(f.buildLastExData(h, NEW).squat.weight, 100);
});

test('perfs récentes d\'un exercice : même repli, 3 maximum', () => {
  const h = ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22'].map((d, i) => sess('s' + i, OLD, d + 'T10:00:00Z', [ex('Squat', [S(100 + i, 5)])]));
  const r = f.exerciseRecentPerfs(h, NEW, 'Squat');
  assert.equal(r.length, 3);
  assert.equal(r[0].sets[0].weight, 103, 'la plus récente d\'abord');
  assert.equal(f.exerciseRecentPerfs(h, OLD, 'Squat').length, 3);
});

test('récap : séance renommée → comparée à la séance précédente qui reprend la majorité des exercices', () => {
  const prev = sess('p', OLD, D1, [ex('Squat', [S(100, 5)]), ex('Presse', [S(200, 10)]), ex('Curl', [S(20, 10)])]);
  const cur = sess('c', NEW, D2, [ex('Squat', [S(105, 5)]), ex('Presse', [S(200, 10)]), ex('Triceps', [S(30, 10)])]);
  const { comp } = f.buildSessionComparison(cur, [prev], {});
  assert.ok(comp, 'comparaison conservée malgré le nouveau nom');
  assert.equal(comp.prevDate, D1);
  assert.equal(comp.exercises.find(e => e.name === 'Squat').wDelta, 5);
});

test('récap : séance sans rapport (moins de la moitié d\'exercices communs) → toujours « première séance »', () => {
  const prev = sess('p', 'PULL', D1, [ex('Rowing', [S(80, 8)]), ex('Traction', [S(10, 8)]), ex('Curl', [S(20, 10)])]);
  const cur = sess('c', 'PUSH', D2, [ex('Développé', [S(80, 8)]), ex('Dips', [S(10, 8)]), ex('Curl', [S(20, 10)])]);
  assert.equal(f.buildSessionComparison(cur, [prev], {}).comp, null);
});

test('récap : une séance de même nom reste prioritaire', () => {
  const same = sess('s', NEW, D1, [ex('Squat', [S(90, 5)])]);
  const other = sess('o', OLD, '2026-11-25T10:00:00Z', [ex('Squat', [S(100, 5)])]);
  const { comp } = f.buildSessionComparison(sess('c', NEW, D2, [ex('Squat', [S(95, 5)])]), [same, other], {});
  assert.equal(comp.prevDate, D1);
});
