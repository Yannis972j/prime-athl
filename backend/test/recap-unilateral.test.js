// Récap d'une séance terminée : un exercice unilatéral saisi en « total » (reps sans repsL/repsR) ne doit pas
// s'afficher « G0 D0 » à côté d'un volume calculé sur ce total (cas réel : « Tirage unilatéral banc milieu »).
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
const f = new Function(`${['isUnilateralName', 'isUnilateralEx', 'showsSplitLR'].map(extractFn).join('\n')}\nreturn { showsSplitLR };`)();
const uni = { name: 'Tirage unilatéral banc milieu' };

test('unilatéral saisi en total : on affiche le total, pas « G0 D0 »', () => {
  assert.equal(f.showsSplitLR(uni, { weight: 52, reps: 24 }), false);
});
test('unilatéral saisi par côté : G/D', () => {
  assert.equal(f.showsSplitLR(uni, { weight: 52, repsL: 12, repsR: 12, reps: 24 }), true);
  assert.equal(f.showsSplitLR(uni, { weight: 52, repsL: 0, repsR: 10, reps: 10 }), true);
});
test('unilatéral sans aucune rep : G/D (0/0)', () => {
  assert.equal(f.showsSplitLR(uni, { weight: 52, reps: 0 }), true);
});
test('exercice non unilatéral : jamais G/D', () => {
  assert.equal(f.showsSplitLR({ name: 'Squat' }, { weight: 100, reps: 5 }), false);
});
