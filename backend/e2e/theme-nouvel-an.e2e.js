// Thème « Nouvel An » : actif tout seul du 31 déc. au 2 janv. (confettis, étincelles, feux d'artifice, vœux sur l'accueil).
// Hors fenêtre, ou si l'utilisateur a choisi un autre thème PENDANT la fenêtre, rien de tout ça.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

let srv, browser;
const PW = 'longenough1', SHOT = process.env.SHOT_DIR;
before(async () => {
  srv = await startServer({ PORT: '3001' });
  const coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'ny@test.local', password: PW, firstName: 'Noa', lastName: 'T' } });
  const aid = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'ny@test.local', password: PW } })).body.user.id;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${aid}`, { token: coach, body: { all: true } });
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

// theme = thème ENREGISTRÉ (null = aucun) ; off = année du refus enregistré (null = aucun refus).
async function home(theme, day, off = null) {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await c.clock.install({ time: new Date(day + 'T10:00:00') });
  // S'exécute APRÈS le script de browser.js ; une seule fois par onglet (sessionStorage survit au rechargement).
  await c.addInitScript(([t, o]) => { try {
    if (sessionStorage.getItem('__seeded')) return; sessionStorage.setItem('__seeded', '1');
    if (t) localStorage.setItem('prime-theme', t); else localStorage.removeItem('prime-theme');
    if (o) localStorage.setItem('prime-ny-off', o); else localStorage.removeItem('prime-ny-off');
  } catch {} }, [theme, off]);
  const pg = await c.newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'ny@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2000) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(600); } catch {} };
  for (const t of ['Passer', 'Plus tard', 'Coaching']) await click(t, 1500);
  await pg.waitForTimeout(800);
  return pg;
}
const brand = pg => pg.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim());
const decor = pg => pg.locator('[data-testid="ny-decor"]').count();
const GOLD = '#E8C872', DARK = '#BFA060';

test('31 déc., SANS rien sélectionner : thème Nouvel An, décor, vœux « Bonne année 2027 », couleur or', async () => {
  const pg = await home(null, '2026-12-31');
  assert.equal(await decor(pg), 1);
  assert.equal(await pg.locator('[data-testid="ny-decor"] .ny-bit').count(), 26, 'confettis');
  assert.equal(await pg.locator('[data-testid="ny-burst"]').count(), 2, 'feux d\'artifice');
  assert.match(await pg.locator('body').innerText(), /BONNE ANNÉE 2027/i);
  assert.match(await pg.locator('body').innerText(), /🥂/);
  assert.equal(await brand(pg), GOLD);
  // Le décor ne doit jamais intercepter un tap.
  assert.equal(await pg.locator('[data-testid="ny-decor"]').evaluate(e => getComputedStyle(e).pointerEvents), 'none');
  assert.equal(await pg.locator('[data-testid="ny-greet"]').count(), 1, 'vœux animés (reflet doré)');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/ny-accueil.png` });
});

test('toucher l\'écran fait jaillir de petites étincelles qui disparaissent ; le toucher reste utilisable', async () => {
  const pg = await home(null, '2026-12-31');
  assert.equal(await pg.locator('[data-testid="ny-tap"]').count(), 0);
  await pg.touchscreen.tap(200, 500);
  await pg.waitForTimeout(150);
  assert.equal(await pg.locator('[data-testid="ny-tap"]').count(), 1, 'étincelles au toucher');
  assert.equal(await pg.locator('[data-testid="ny-tap"] i').count(), 7);
  await pg.waitForTimeout(1200);
  assert.equal(await pg.locator('[data-testid="ny-tap"]').count(), 0, 'elles disparaissent');
});

test('animations coupées si l\'utilisateur réduit les animations : aucune étincelle au toucher', async () => {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  await c.clock.install({ time: new Date('2026-12-31T10:00:00') });
  await c.addInitScript(() => { try { if (sessionStorage.getItem('__s')) return; sessionStorage.setItem('__s', '1'); localStorage.removeItem('prime-theme'); localStorage.removeItem('prime-ny-off'); } catch {} });
  const pg = await c.newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'ny@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  assert.equal(await pg.locator('[data-testid="ny-decor"]').count(), 1);
  await pg.touchscreen.tap(200, 500); await pg.waitForTimeout(150);
  assert.equal(await pg.locator('[data-testid="ny-tap"]').count(), 0);
});

test('1er janv. : toujours « Bonne année 2027 » (l\'année ne retombe pas à 2026)', async () => {
  const pg = await home(null, '2027-01-01');
  assert.equal(await decor(pg), 1);
  assert.match(await pg.locator('body').innerText(), /BONNE ANNÉE 2027/i);
});

test('même avec un autre thème DÉJÀ enregistré (GTA VI) : Nouvel An directement ; le thème enregistré n\'est pas écrasé', async () => {
  const pg = await home('gta6', '2026-12-31');
  assert.equal(await decor(pg), 1);
  assert.equal(await brand(pg), GOLD);
  assert.equal(await pg.evaluate(() => localStorage.getItem('prime-theme')), 'gta6');
});

test('bornes incluses (31 déc., 2 janv.) : Nouvel An ; hors fenêtre (30 déc., 3 janv., juin) : thème habituel', async () => {
  for (const d of ['2026-12-31', '2027-01-02']) assert.equal(await decor(await home(null, d)), 1, d);
  for (const d of ['2026-12-30', '2027-01-03', '2026-06-15']) {
    const pg = await home(null, d);
    assert.equal(await decor(pg), 0, d);
    assert.equal(await brand(pg), DARK, d);
    assert.doesNotMatch(await pg.locator('body').innerText(), /BONNE ANNÉE/i, d);
  }
});

test('choisir un autre thème PENDANT la fenêtre le garde ; rechoisir « Nouvel An » le remet', async () => {
  const pg = await home(null, '2026-12-31');
  assert.equal(await decor(pg), 1);
  await pg.evaluate(() => setAppTheme('gta6'));
  await pg.reload(); await pg.waitForTimeout(3000);
  assert.equal(await brand(pg), '#FF4FB8', 'GTA VI conservé après rechargement');
  assert.equal(await decor(pg), 0);
  await pg.evaluate(() => setAppTheme('nouvelan'));
  await pg.reload(); await pg.waitForTimeout(3000);
  assert.equal(await decor(pg), 1, 'Nouvel An de retour');
  assert.equal(await pg.evaluate(() => localStorage.getItem('prime-ny-off')), null, 'refus effacé');
});

test('un choix fait EN DEHORS de la fenêtre (15 déc.) n\'empêche pas le Nouvel An le 31', async () => {
  const pg = await home(null, '2026-12-15');
  await pg.evaluate(() => setAppTheme('light'));
  assert.equal(await pg.evaluate(() => localStorage.getItem('prime-ny-off')), null, 'aucun refus posé hors fenêtre');
});

test('refus enregistré pendant la fenêtre : thème conservé, pas de décor', async () => {
  const pg = await home('dark', '2026-12-31', '2027');
  assert.equal(await decor(pg), 0);
  assert.doesNotMatch(await pg.locator('body').innerText(), /BONNE ANNÉE/i);
  assert.equal(await brand(pg), DARK);
});
