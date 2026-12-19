// Univers perso (coach ou athlète) : « Créer une séance » → éditeur (nom, exercice choisi/créé, séries) → « Démarrer »
// lance la séance ; terminée, elle est enregistrée sous le nom choisi.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

let srv, browser, coachTok;
before(async () => {
  srv = await startServer({ PORT: '3001' });
  coachTok = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('coach, univers « Coaching » : créer une séance à la main, la démarrer, la terminer', async () => {
  const pg = await (await browser.newContext({ viewport: { width: 390, height: 1300 }, isMobile: true, hasTouch: true })).newPage();
  pg.setDefaultTimeout(8000);
  pg.on('dialog', d => d.accept());
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', MAIN_COACH_EMAIL); await pg.fill('input[type=password]', MAIN_COACH_PASSWORD); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard']) await click(t, 1200);
  await click('UNIVERS'); await click('Coaching');
  if (process.env.SHOT_DIR) await pg.screenshot({ path: process.env.SHOT_DIR + '/cs-1-univers.png' });
  await pg.locator('[data-testid="create-session"]').click(); await pg.waitForTimeout(700);
  assert.match(await pg.locator('body').innerText(), /Nouvelle séance/);
  if (process.env.SHOT_DIR) await pg.screenshot({ path: process.env.SHOT_DIR + '/cs-2-editeur.png' });
  // « Démarrer » sans exercice choisi : refusé (message), on reste dans l'éditeur.
  await pg.locator('[data-testid="create-start"]').click(); await pg.waitForTimeout(500);
  assert.match(await pg.locator('body').innerText(), /Nouvelle séance/, 'pas de démarrage sans exercice nommé');
  await pg.getByPlaceholder('Nom de la séance').fill('Séance libre bras');
  await pg.getByText('Choisir un exercice...').first().click(); await pg.waitForTimeout(500);
  await pg.getByPlaceholder('Rechercher ou créer un exercice...').fill('Curl biceps haltères');
  await pg.keyboard.press('Enter'); await pg.waitForTimeout(500);
  await pg.keyboard.press('Escape');
  if (process.env.SHOT_DIR) await pg.screenshot({ path: process.env.SHOT_DIR + '/cs-3-editeur-rempli.png' });
  await pg.locator('[data-testid="create-start"]').click(); await pg.waitForTimeout(1500);
  const body = await pg.locator('body').innerText();
  assert.match(body, /Curl biceps haltères/);
  assert.match(body, /Séance libre bras/i);
  if (process.env.SHOT_DIR) await pg.screenshot({ path: process.env.SHOT_DIR + '/cs-4-seance.png' });
  // Saisir 12 reps sur la 1re série (champ « reps » = 2e champ de la carte), la valider, puis terminer la séance.
  const ins = pg.locator('input:visible'); await ins.nth(1).fill('12'); await ins.nth(1).press('Tab'); await pg.waitForTimeout(400);
  await pg.evaluate(() => { const ok = [...document.querySelectorAll('button')].find(b => !b.innerText.trim() && b.querySelector('svg') && /gradient/.test(b.style.background) && b.getBoundingClientRect().width > 30 && b.getBoundingClientRect().height > 30); if (ok) ok.click(); });
  await pg.waitForTimeout(800);
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => /(Terminer|Valider) la séance/.test(b.innerText)); if (b) b.click(); });
  await pg.waitForTimeout(1500);
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Passer'); if (b) b.click(); });
  await pg.waitForTimeout(3000);
  const list = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: coachTok })).body;
  const arr = Array.isArray(list) ? list : (list.sessions || []);
  assert.ok(arr.some(s => s.name === 'Séance libre bras' && (s.exercises || []).some(e => e.name === 'Curl biceps haltères')), 'la séance est enregistrée sous le nom choisi');
});
