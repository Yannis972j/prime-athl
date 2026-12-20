// Thème « Noël » : décor (guirlande + flocons), vœux sur l'accueil, repères 24/25 déc. au calendrier.
// Le thème par défaut (« dark ») n'affiche rien de tout ça.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
const XLSX = createRequire(import.meta.url)('xlsx');

let srv, browser;
const PW = 'longenough1', DAYD = '2026-12-24';
const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Series', 'Repetions', 'Temps de repos'];

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const rows = [['JEUDI — PUSH'], HEAD, ['JEUDI', 'CLASSIQUE', 'Développé couché', 'PEC', 100, '', '', '', '', 3, '8-10', "2'"]];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Feuille 1');
  const bytes = [...XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })];
  const coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'tn@test.local', password: PW, firstName: 'Noa', lastName: 'T' } });
  const aid = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'tn@test.local', password: PW } })).body.user.id;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${aid}`, { token: coach, body: { all: true } });
  browser = await launchBrowser();
  const p0 = await (await browser.newContext()).newPage(); await p0.goto(srv.baseUrl + '/Muscu.html'); await p0.waitForTimeout(2500);
  const progs = await p0.evaluate(async bb => new Promise(res => parseYannisExcel(new File([new Uint8Array(bb)], 'p.xlsx'), p => res(p), e => res({ err: String(e) }))), bytes);
  await api(srv.baseUrl, 'PUT', `/api/coach/program/${aid}`, { token: coach, body: { data: progs, fileName: 'p.xlsx' } });
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

// theme = nom de thème imposé, ou null = AUCUN choix de l'utilisateur (c'est le défaut de l'app qui s'applique).
async function home(theme, day = DAYD) {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await c.clock.install({ time: new Date(day + 'T10:00:00') });
  // Ce script s'exécute APRÈS celui de browser.js (qui pose « dark » par défaut pour rendre la suite indépendante de la date).
  await c.addInitScript(t => { try { if (t) localStorage.setItem('prime-theme', t); else localStorage.removeItem('prime-theme'); } catch {} }, theme);
  const pg = await c.newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'tn@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2000) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(600); } catch {} };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  await pg.waitForTimeout(800);
  return pg;
}
const brand = pg => pg.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim());

test('thème Noël choisi : décor, Père Noël, vœux, repères 24/25 déc., couleur de marque rouge', async () => {
  const pg = await home('noel');
  assert.equal(await pg.locator('[data-testid="xmas-decor"]').count(), 1);
  assert.equal(await pg.locator('[data-testid="xmas-decor"] .xmas-flake').count(), 24);
  assert.equal(await pg.locator('[data-testid="xmas-santa"]').count(), 1, 'le Père Noël est là');
  assert.match(await pg.locator('body').innerText(), /JOYEUSES FÊTES/i);
  assert.match(await pg.locator('body').innerText(), /🎅/);
  assert.equal(await pg.locator('[data-testid="xmas-day"]').count(), 2, '24 et 25 décembre repérés');
  assert.equal(await brand(pg), '#E2474C');
  // Le décor (flocons, guirlande, traîneau) ne doit jamais intercepter un tap.
  assert.equal(await pg.locator('[data-testid="xmas-decor"]').evaluate(e => getComputedStyle(e).pointerEvents), 'none');
});

test('SANS choix de thème, pendant les fêtes (24 déc.) : Noël par défaut', async () => {
  const pg = await home(null, '2026-12-24');
  assert.equal(await pg.locator('[data-testid="xmas-decor"]').count(), 1);
  assert.equal(await brand(pg), '#E2474C');
  assert.match(await pg.locator('body').innerText(), /JOYEUSES FÊTES/i);
});

test('SANS choix de thème, bornes incluses (20 et 26 déc.) : Noël ; hors fenêtre (19 déc., 27 déc., 2 janv., juin) : thème habituel', async () => {
  for (const d of ['2026-12-20', '2026-12-26']) assert.equal(await (await home(null, d)).locator('[data-testid="xmas-decor"]').count(), 1, d);
  for (const d of ['2026-12-19', '2026-12-27', '2027-01-02', '2026-06-15']) {
    const pg = await home(null, d);
    assert.equal(await pg.locator('[data-testid="xmas-decor"]').count(), 0, d);
    assert.equal(await brand(pg), '#BFA060', d);
  }
});

test('un thème CHOISI par l\'utilisateur est respecté même pendant les fêtes', async () => {
  const pg = await home('dark', '2026-12-24');
  assert.equal(await pg.locator('[data-testid="xmas-decor"]').count(), 0);
  assert.equal(await pg.locator('[data-testid="xmas-day"]').count(), 0);
  assert.doesNotMatch(await pg.locator('body').innerText(), /JOYEUSES FÊTES/i);
  assert.equal(await brand(pg), '#BFA060');
});
