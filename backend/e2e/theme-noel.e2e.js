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

// theme = thème ENREGISTRÉ dans le navigateur (null = aucun) ; off = l'utilisateur a choisi un autre thème PENDANT les fêtes.
async function home(theme, day = DAYD, off = false) {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await c.clock.install({ time: new Date(day + 'T10:00:00') });
  // Ce script s'exécute APRÈS celui de browser.js (qui pose « dark » + refus de Noël pour rendre la suite indépendante de la date).
  // Une seule fois par onglet (sessionStorage survit au rechargement) : sinon il effacerait un choix fait pendant le test.
  await c.addInitScript(([t, o]) => { try {
    if (sessionStorage.getItem('__seeded')) return; sessionStorage.setItem('__seeded', '1');
    if (t) localStorage.setItem('prime-theme', t); else localStorage.removeItem('prime-theme');
    if (o) localStorage.setItem('prime-xmas-off', String(new Date().getFullYear())); else localStorage.removeItem('prime-xmas-off');
  } catch {} }, [theme, off]);
  const pg = await c.newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'tn@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2000) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(600); } catch {} };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  await pg.waitForTimeout(800);
  return pg;
}
const brand = pg => pg.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim());
const decor = pg => pg.locator('[data-testid="xmas-decor"]').count();

test('thème Noël : décor, Père Noël, vœux, repères 24/25 déc., couleur de marque rouge', async () => {
  const pg = await home('noel');
  assert.equal(await decor(pg), 1);
  assert.equal(await pg.locator('[data-testid="xmas-decor"] .xmas-flake').count(), 24);
  assert.equal(await pg.locator('[data-testid="xmas-santa"]').count(), 1, 'le Père Noël est là');
  assert.match(await pg.locator('body').innerText(), /JOYEUSES FÊTES/i);
  assert.match(await pg.locator('body').innerText(), /🎅/);
  assert.equal(await pg.locator('[data-testid="xmas-day"]').count(), 2, '24 et 25 décembre repérés');
  assert.equal(await brand(pg), '#E2474C');
  // Le décor (flocons, guirlande, traîneau) ne doit jamais intercepter un tap.
  assert.equal(await pg.locator('[data-testid="xmas-decor"]').evaluate(e => getComputedStyle(e).pointerEvents), 'none');
});

test('DIRECTEMENT, sans rien sélectionner (aucun thème enregistré, 24 déc.) : Noël', async () => {
  const pg = await home(null, '2026-12-24');
  assert.equal(await decor(pg), 1);
  assert.equal(await brand(pg), '#E2474C');
  assert.match(await pg.locator('body').innerText(), /JOYEUSES FÊTES/i);
});

test('même avec un autre thème DÉJÀ enregistré (GTA VI) : Noël s\'affiche directement pendant les fêtes', async () => {
  const pg = await home('gta6', '2026-12-24');
  assert.equal(await decor(pg), 1);
  assert.equal(await brand(pg), '#E2474C');
  assert.equal(await pg.evaluate(() => localStorage.getItem('prime-theme')), 'gta6', 'le thème enregistré n\'est pas écrasé');
});

test('le 27 déc., l\'utilisateur retrouve SON thème enregistré (GTA VI) ; sans thème : le thème habituel', async () => {
  const a = await home('gta6', '2026-12-27');
  assert.equal(await decor(a), 0);
  assert.equal(await brand(a), '#FF4FB8');
  const b = await home(null, '2026-12-27');
  assert.equal(await decor(b), 0);
  assert.equal(await brand(b), '#BFA060');
});

test('bornes incluses (20 et 26 déc.) : Noël ; hors fenêtre (19 déc., 2 janv., juin) : thème habituel', async () => {
  for (const d of ['2026-12-20', '2026-12-26']) assert.equal(await decor(await home(null, d)), 1, d);
  for (const d of ['2026-12-19', '2027-01-02', '2026-06-15']) {
    const pg = await home(null, d);
    assert.equal(await decor(pg), 0, d);
    assert.equal(await brand(pg), '#BFA060', d);
  }
});

test('choisir un autre thème PENDANT les fêtes (sélecteur) le garde ; rechoisir « Noël » le remet', async () => {
  const pg = await home(null, '2026-12-24');
  assert.equal(await decor(pg), 1);
  await pg.evaluate(() => setAppTheme('gta6'));
  await pg.reload(); await pg.waitForTimeout(3000);
  assert.equal(await pg.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim()), '#FF4FB8', 'GTA VI conservé après rechargement');
  assert.equal(await decor(pg), 0);
  await pg.evaluate(() => setAppTheme('noel'));
  await pg.reload(); await pg.waitForTimeout(3000);
  assert.equal(await decor(pg), 1, 'Noël de retour');
  assert.equal(await pg.evaluate(() => localStorage.getItem('prime-xmas-off')), null, 'refus effacé');
});

test('refus enregistré pendant les fêtes : thème « dark » conservé', async () => {
  const pg = await home('dark', '2026-12-24', true);
  assert.equal(await decor(pg), 0);
  assert.equal(await pg.locator('[data-testid="xmas-day"]').count(), 0);
  assert.doesNotMatch(await pg.locator('body').innerText(), /JOYEUSES FÊTES/i);
  assert.equal(await brand(pg), '#BFA060');
});
