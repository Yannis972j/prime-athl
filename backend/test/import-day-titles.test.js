// Import Excel : chaque jour garde SON titre. Régression (séance de Michel) : un mercredi PEC / DOS sans ligne
// titre, ou avec un titre « MERCREDI PEC DOS » sans séparateur, héritait du titre du mardi (« JAMBES »). La
// séance faite s'appelait alors « JAMBES » et le récap la comparait aux séances jambes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');
const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/Muscu.html'), 'utf8');

const dep = name => {
  const i = html.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name);
  let d = 0, j = html.indexOf('{', i);
  for (; j < html.length; j++) { if (html[j] === '{') d++; if (html[j] === '}') { d--; if (!d) break; } }
  return html.slice(i, j + 1) + '\n';
};
const HELPERS = ['fixCardioVal', 'cardioHasVal', 'fixCardioDuree', 'cardioDureeLabel', 'cardioShowsSpeed', 'cardioSeconds',
  'parseRestDuration', 'isHoldExercise', 'fmtHoldDuration', 'isUnilateralName', 'isAssistedName', 'isSideHoldEx', 'sessionTitleFrom'].map(dep).join('');
const a = html.indexOf('function parseDureeSeconds');
const b = html.indexOf('function excelExport');
const factory = new Function('XLSX', 'FileReader', HELPERS + html.slice(a, b) + '\nreturn { parseYannisExcel, sessionTitleFrom };');

const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Series', 'Repetions', 'Temps de repos'];
const exo = (day, name, muscle, kg) => [day, 'CLASSIQUE', name, muscle, kg, '', '', '', '', 4, '8-10', "2'"];
function parse(rows) {
  const ws = XLSX.utils.aoa_to_sheet([HEAD, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'PROG');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  class FR { readAsArrayBuffer() { setTimeout(() => this.onload({ target: { result: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) } }), 0); } }
  const { parseYannisExcel, sessionTitleFrom } = factory(XLSX, FR);
  return new Promise((res, rej) => parseYannisExcel({}, (p, w) => res({ days: p.PROG, warnings: w || [], title: (d, n) => sessionTitleFrom(d, n) }), rej, {}));
}
const MARDI = [['JAMBES'], exo('MARDI', 'SQUAT', 'JAMBES', 140), exo('', 'LEG PRESS', 'JAMBES', 250)];
const MERCREDI = [exo('MERCREDI', 'DEVELOPPE COUCHE', 'PEC', 115), exo('', 'TRACTION', 'DOS', 0), exo('', 'DIPS', 'TRICEPS', 0)];

test('jour sans ligne titre : n\'hérite plus du titre du jour précédent, nommé d\'après ses muscles + avertissement', async () => {
  const { days, warnings, title } = await parse([...MARDI, ...MERCREDI]);
  assert.equal(days.MARDI.category, 'JAMBES');
  assert.equal(days.MERCREDI.category, '');
  assert.equal(title(days.MERCREDI, 'MERCREDI'), 'PEC / DOS / TRICEPS');
  assert.ok(warnings.some(w => /MERCREDI n'a pas de ligne titre/.test(w) && /PEC \/ DOS \/ TRICEPS/.test(w)), warnings.join('\n'));
});

test('titre « MERCREDI PEC DOS TRICEPS » (sans séparateur) : reconnu comme titre du mercredi', async () => {
  const { days, warnings } = await parse([...MARDI, ['MERCREDI PEC DOS TRICEPS'], ...MERCREDI]);
  assert.equal(days.MARDI.category, 'JAMBES');
  assert.equal(days.MERCREDI.category, 'PEC DOS TRICEPS');
  assert.equal(warnings.filter(w => /ligne titre/.test(w)).length, 0);
});

test('inchangé : « MERCREDI — PEC / DOS » et un titre seul (« PEC / DOS ») restent des titres', async () => {
  const sep = await parse([...MARDI, ['MERCREDI — PEC / DOS'], ...MERCREDI]);
  assert.equal(sep.days.MERCREDI.category, 'PEC / DOS');
  const plain = await parse([...MARDI, ['PEC / DOS'], ...MERCREDI]);
  assert.equal(plain.days.MERCREDI.category, 'PEC / DOS');
});

test('« LUNDI 12 MAI » n\'est pas pris pour un titre ; le muscle d\'un jour sans titre ne reprend pas le titre d\'un autre jour', async () => {
  const { days } = await parse([...MARDI, ['MERCREDI 12 MAI'], exo('MERCREDI', 'DEVELOPPE COUCHE', '', 115)]);
  assert.equal(days.MERCREDI.category, '');
  assert.equal(days.MERCREDI.exercises[0].muscle, '');
});
