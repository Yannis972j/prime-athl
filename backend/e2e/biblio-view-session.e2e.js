// « Ma bibliothèque » : une séance réalisée (programme pris dans la bibliothèque, donc sans programme
// importé) doit pouvoir être visionnée après validation, avec le même panneau que sur l'accueil :
// détail série par série, récap de progression, Modifier / PDF / Partager.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

let srv, browser, atok;
const EMAIL = 'e2e-biblio-view@test.local', PW = 'longenough1';
const SHOT = process.env.SHOT_DIR;
const pm = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1);
const day = d => `${pm.getFullYear()}-${String(pm.getMonth() + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const iso = d => `${day(d)}T12:00:00.000Z`;
const ex = (n, w, r) => ({ name: n, muscle: 'PEC', style: 'MUSCU', groupType: 'classic', sets: [1, 2, 3].map(() => ({ weight: w, reps: r, done: true })) });

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: EMAIL, password: PW, firstName: 'Yaya', lastName: 'B' } });
  const la = await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: EMAIL, password: PW } });
  atok = la.body.token;
  await api(srv.baseUrl, 'POST', `/api/access/grant/${la.body.user.id}`, { token: coach, body: { enabled: true } });
  // Séances validées par l'athlète lui-même (aucun programme importé : tout vient de la bibliothèque)
  const post = b => api(srv.baseUrl, 'POST', '/api/sessions', { token: atok, body: b });
  await post({ name: 'HAUT DU CORPS : PEC EPAULE', date: iso(3), exercises: [ex('Développé couché', 100, 8)], totalVolume: 2400 });
  await post({ name: 'HAUT DU CORPS : PEC EPAULE', date: iso(10), exercises: [ex('Développé couché', 110, 8)], totalVolume: 2640 });
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('bibliothèque : « Visionner » ouvre le détail + récap de la séance validée, comme sur l\'accueil', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', EMAIL); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  const click = async (t, to = 1500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Biblio']) await click(t);
  await pg.getByText('‹', { exact: true }).first().click(); await pg.waitForTimeout(600);
  await pg.locator(`[data-cal-date="${day(10)}"]`).click(); await pg.waitForTimeout(500);
  if (SHOT) await pg.screenshot({ path: `${SHOT}/biblio-1-calendrier.png` });
  await pg.getByTestId('biblio-view-session').first().click(); await pg.waitForTimeout(900);
  const txt = await pg.evaluate(() => document.body.innerText);
  assert.match(txt, /HAUT DU CORPS : PEC EPAULE/);
  assert.match(txt, /Développé couché/);
  assert.match(txt, /Modifier/); assert.match(txt, /PDF/); assert.match(txt, /Partager/);
  assert.match(txt, /RÉCAP DE SÉANCE/i, 'récap de progression comme sur l\'accueil');
  assert.match(txt, /Dernière fois/i, 'comparée à la séance précédente du même nom');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/biblio-2-visionner.png` });
  // fermeture : on retrouve le calendrier
  await pg.getByLabel('Fermer').first().click(); await pg.waitForTimeout(500);
  assert.equal(await pg.getByText('Partager', { exact: true }).count(), 0, 'panneau fermé');
  assert.equal(await pg.getByTestId('biblio-view-session').count() > 0, true, 'retour sur le calendrier');
  assert.deepEqual(errs, []);
});
