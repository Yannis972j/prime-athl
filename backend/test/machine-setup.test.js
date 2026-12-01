// Réglages machine du tableau : lecture des cellules (« — », « Cran __ »), découpage en trous, comptage des réglages
// restant à noter. Fonctions pures du front (Muscu.html), exécutées ici sans navigateur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/Muscu.html'), 'utf8');
const start = html.indexOf('const SETUP_FIELDS = [');
const end = html.indexOf('// ── DROP SET (série dégressive)');
assert.ok(start > 0 && end > start, 'bloc des réglages machine introuvable');
const ctx = {}; vm.createContext(ctx);
vm.runInContext(html.slice(start, end) + '\nthis.f = { cleanSetupCell, splitSetupText, setupBlankCount, setupFilledText, hasSetup, setupMissing, SETUP_FIELDS };', ctx);
const f = ctx.f;
const plain = v => JSON.parse(JSON.stringify(v)); // sortie d'un autre contexte vm : on compare des valeurs, pas des prototypes

test('cellule : « — » et vide = sans objet ; trous normalisés', () => {
  for (const v of ['—', '–', '-', ' — ', '', null, undefined, '  ', '..']) assert.equal(f.cleanSetupCell(v), '', JSON.stringify(v));
  assert.equal(f.cleanSetupCell('Cran __'), 'Cran __');
  assert.equal(f.cleanSetupCell('Cran ____'), 'Cran __', 'trou long normalisé');
  assert.equal(f.cleanSetupCell('Cran …'), 'Cran __');
  assert.equal(f.cleanSetupCell('  Recul   Cran __  '), 'Recul Cran __', 'espaces compactés');
  assert.equal(f.cleanSetupCell('Haute'), 'Haute');
  assert.equal(f.cleanSetupCell('x'.repeat(500)).length, 160);
});

test('découpage en morceaux de texte et trous', () => {
  assert.deepEqual(plain(f.splitSetupText('Plastron Cran __')), [{ text: 'Plastron Cran ' }, { blank: 0 }]);
  assert.deepEqual(plain(f.splitSetupText('Haute')), [{ text: 'Haute' }]);
  assert.deepEqual(plain(f.splitSetupText('__ puis __ !')), [{ blank: 0 }, { text: ' puis ' }, { blank: 1 }, { text: ' !' }]);
  assert.deepEqual(plain(f.splitSetupText('')), []);
  assert.equal(f.setupBlankCount('A __ B __'), 2);
  assert.equal(f.setupBlankCount('Haute'), 0);
});

test('texte avec les valeurs notées (les trous vides restent « __ »)', () => {
  assert.equal(f.setupFilledText('Cran __', ['5']), 'Cran 5');
  assert.equal(f.setupFilledText('Cran __', []), 'Cran __');
  assert.equal(f.setupFilledText('A __ B __', ['1']), 'A 1 B __');
  assert.equal(f.setupFilledText('Haute', ['9']), 'Haute');
});

test('présence de réglages et nombre de trous à noter', () => {
  assert.equal(f.hasSetup(null), false);
  assert.equal(f.hasSetup({ setup: {} }), false);
  assert.equal(f.hasSetup({ setup: { cue: 'Dos plat' } }), true);
  const ex = { setup: { back: 'Cran __', seat: 'Recul Cran __', grip: 'Hauts', cue: 'Départ : écartement Cran __' } };
  assert.equal(f.setupMissing(ex, null), 3, 'dossier + siège + repère clé');
  assert.equal(f.setupMissing(ex, { fields: { back: ['5'] } }), 2);
  assert.equal(f.setupMissing(ex, { fields: { back: ['5'], seat: ['3'], cue: [' '] } }), 1, 'espaces seuls = pas noté');
  assert.equal(f.setupMissing(ex, { fields: { back: ['5'], seat: ['3'], cue: ['12'] } }), 0);
  assert.equal(f.setupMissing({ setup: { grip: 'Hauts' } }, null), 0, 'texte fixe : rien à noter');
  assert.equal(f.setupMissing({}, null), 0);
});
