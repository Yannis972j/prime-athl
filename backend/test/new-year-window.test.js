// Fenêtre du thème « Nouvel An » : 31 déc. → 2 janv. inclus ; l'année affichée est celle du 1er janvier.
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
const f = new Function(`${['nyWindow', 'nyYear'].map(extractFn).join('\n')}\nreturn { nyWindow, nyYear };`)();
const D = (y, m, j) => new Date(y, m - 1, j, 12);

test('fenêtre : 31 déc., 1er et 2 janv. inclus ; veille et lendemain exclus', () => {
  assert.equal(f.nyWindow(D(2026, 12, 31)), true);
  assert.equal(f.nyWindow(D(2027, 1, 1)), true);
  assert.equal(f.nyWindow(D(2027, 1, 2)), true);
  assert.equal(f.nyWindow(D(2026, 12, 30)), false);
  assert.equal(f.nyWindow(D(2027, 1, 3)), false);
  assert.equal(f.nyWindow(D(2026, 6, 15)), false);
});
test('année affichée : 2027 le 31 déc. 2026 ET les 1er/2 janv. 2027', () => {
  assert.equal(f.nyYear(D(2026, 12, 31)), 2027);
  assert.equal(f.nyYear(D(2027, 1, 1)), 2027);
  assert.equal(f.nyYear(D(2027, 1, 2)), 2027);
});
test('le script de pré-peinture et le thème existent', () => {
  assert.match(html, /nouvelan:\{/);
  assert.match(html, /_t=\(_w&&_o!==String\(_y\)\)\?'nouvelan'/);
});
