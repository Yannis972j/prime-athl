// « Dernière fois » après l'import d'un nouveau programme : la séance du jour porte un NOUVEAU nom
// (autre titre de bloc), mais l'exercice garde le même nom — sa dernière perf doit s'afficher quand même.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

let srv, browser;
const PW = 'longenough1';
const SHOT = process.env.SHOT_DIR;
const DAY = ['DIMANCHE', 'LUNDI', 'MARDI', 'MERCREDI', 'JEUDI', 'VENDREDI', 'SAMEDI'][new Date().getDay()];
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'lt@test.local', password: PW, firstName: 'Lou', lastName: 'Temps' } });
  const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'lt@test.local', password: PW } })).body;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${la.user.id}`, { token: coach, body: { all: true } });
  // Historique : séance de l'ANCIEN programme (ancien nom de séance).
  await api(srv.baseUrl, 'POST', `/api/coach/athletes/${la.user.id}/sessions`, { token: coach, body: {
    name: 'LEGS · QUADRICEPS / FORCE', date: new Date(Date.now() - 3 * 86400000).toISOString(),
    exercises: [{ name: 'Rowing menton', muscle: 'EPAULES', groupType: 'classic', sets: [1, 2, 3].map(() => ({ weight: 12, reps: 10, done: true })) }],
  } });
  // Nouveau programme importé : même exercice, mais séance du jour au NOUVEAU nom.
  const ex = { name: 'Rowing menton', muscle: 'EPAULES', style: 'CLASSIQUE', restSeconds: 60, weightStr: '10', repsStr: '15-20', sets: [1, 2, 3].map(() => ({ weight: 10, reps: 0, done: false, target: 15, targetStr: '15-20' })) };
  await api(srv.baseUrl, 'PUT', `/api/coach/program/${la.user.id}`, { token: coach, body: { data: { 'Feuille 1': { [DAY]: { category: 'ÉPAULES B · VOLUME + MAINTIEN', exercises: [ex] } } }, fileName: 'p.xlsx' } });
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('athlète (UI) : le « Dernière fois » est retrouvé malgré le nouveau nom de séance', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'lt@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  await pg.locator(`[data-cal-date="${ymd(new Date())}"]`).click(); await pg.waitForTimeout(700);
  assert.ok(await click('Démarrer la séance', 3000), 'séance du jour démarrable');
  await click("C'est parti", 1500);
  await pg.waitForTimeout(800);
  const txt = (await pg.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
  assert.match(txt, /ÉPAULES B/i, 'séance au nouveau nom');
  assert.match(txt, /derni[èe]re fois/i, '« Dernière fois » affiché');
  assert.match(txt, /12 kg × 10 reps/, 'avec la perf de l\'ancienne séance');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/lt-1-derniere-fois.png` });
  assert.deepEqual(errs, []);
  await ctx.close();
});
