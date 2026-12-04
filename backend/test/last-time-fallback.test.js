// « Dernière fois » (règle coach) : la perf affichée vient EXACTEMENT du même exercice dans la même séance
// (même nom de séance). 1re fois de cette séance → aucune « Dernière fois », même si l'exercice a été fait
// dans une autre séance (cas réel : « Crusify raise » d'ÉPAULES C à la 1re séance de ce type).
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
const names = ['normExerciseName', 'isUnilateralName', 'isUnilateralEx', 'isAssistedName', 'isAssistedEx', 'sessionVolumeOf', 'setDistanceM', 'cardioDistanceTotal', 'sameSessionHistory', 'buildLastExData', 'exerciseRecentPerfs', 'buildSessionComparison'];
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

test('1re séance de ce type : AUCUNE « Dernière fois », même si l\'exercice existe dans une autre séance', () => {
  const h = [
    sess('a', 'ÉPAULES A · FRONT', D1, [ex('Crusify raise', [S(8, 18), S(8, 17), S(8, 17)])]),
    sess('b', OLD, D2, [ex('Crusify raise', [S(9, 15)]), ex('Squat', [S(100, 5)])]),
  ];
  const m = f.buildLastExData(h, 'ÉPAULES C · LATÉRAUX + REAR DELT + DOS HAUT');
  assert.deepEqual(m, {}, 'aucune référence empruntée à une autre séance');
  assert.deepEqual(f.exerciseRecentPerfs(h, 'ÉPAULES C · LATÉRAUX + REAR DELT + DOS HAUT', 'Crusify raise'), [], 'ni dans « Dernières perf. »');
});

test('même séance : seule la perf de CETTE séance est reprise ; un exo ajouté à la séance n\'en a pas', () => {
  const C = 'ÉPAULES C · LATÉRAUX + REAR DELT + DOS HAUT';
  const h = [
    sess('a', 'épaules c · latéraux + rear delt + dos haut ', D1, [ex('Crusify raise', [S(8, 18)])]),
    sess('b', 'ÉPAULES A · FRONT', D2, [ex('Crusify raise', [S(12, 10)]), ex('Face pull', [S(20, 15)])]),
  ];
  const m = f.buildLastExData(h, C);
  assert.equal(m['crusify raise'].weight, 8, 'même séance (casse/espaces ignorés), pas la plus récente toutes séances');
  assert.equal(m['face pull'], undefined, 'exercice jamais fait dans CETTE séance : rien');
  assert.equal(f.exerciseRecentPerfs(h, C, 'Crusify raise').length, 1);
});

test('sans nom de séance : aucune référence', () => {
  const h = [sess('a', OLD, D1, [ex('Squat', [S(100, 5)])])];
  assert.deepEqual(f.buildLastExData(h, ''), {});
  assert.deepEqual(f.exerciseRecentPerfs(h, undefined, 'Squat'), []);
});

test('décharge toujours ignorée', () => {
  const h = [sess('a', NEW, D1, [ex('Squat', [S(100, 5)])]), sess('b', NEW, D2, [ex('Squat', [S(60, 5)])], { deload: true })];
  assert.equal(f.buildLastExData(h, NEW).squat.weight, 100);
});

test('perfs récentes d\'un exercice : même séance, 3 maximum', () => {
  const h = ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22'].map((d, i) => sess('s' + i, OLD, d + 'T10:00:00Z', [ex('Squat', [S(100 + i, 5)])]));
  const r = f.exerciseRecentPerfs(h, OLD, 'Squat');
  assert.equal(r.length, 3);
  assert.equal(r[0].sets[0].weight, 103, 'la plus récente d\'abord');
  assert.equal(f.exerciseRecentPerfs(h, NEW, 'Squat').length, 0, 'autre séance : rien');
});

test('récap : première séance d\'un nouveau programme (autre nom, mêmes exercices) → AUCUNE comparaison', () => {
  // Cas réel : « ÉPAULES A » (nouveau programme) reprenait l'ancienne séance du lundi → faux « Séance en recul ».
  const prev = sess('p', OLD, D1, [ex('Squat', [S(100, 5)]), ex('Presse', [S(200, 10)]), ex('Curl', [S(20, 10)])]);
  const cur = sess('c', NEW, D2, [ex('Squat', [S(50, 5)]), ex('Presse', [S(100, 10)]), ex('Curl', [S(10, 10)])]);
  const r = f.buildSessionComparison(cur, [prev], {});
  assert.equal(r.comp, null, 'pas de comparaison avec une séance d\'un autre nom');
  assert.equal(r.volumeVsPrev, null, 'ni de volume « vs la dernière fois »');
});

test('récap : sans rapport ou sans homonyme → toujours « première séance »', () => {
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
