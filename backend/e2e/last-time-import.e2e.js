// « Dernière fois » après l'import d'un nouveau programme : la séance du jour porte un NOUVEAU nom
// (autre titre de bloc). Règle coach : la « Dernière fois » vient uniquement du même exercice dans la
// MÊME séance → 1re séance de ce type = aucune « Dernière fois », même si l'exercice a déjà été fait ailleurs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

let srv, browser, aid, coach, yesterday;
const PW = 'longenough1';
const SHOT = process.env.SHOT_DIR;
const DAY = ['DIMANCHE', 'LUNDI', 'MARDI', 'MERCREDI', 'JEUDI', 'VENDREDI', 'SAMEDI'][new Date().getDay()];
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

before(async () => {
  srv = await startServer({ PORT: '3001' });
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'lt@test.local', password: PW, firstName: 'Lou', lastName: 'Temps' } });
  const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'lt@test.local', password: PW } })).body;
  aid = la.user.id;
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

test('athlète (UI) : 1re séance de ce nom → AUCUNE « Dernière fois » (pas de perf empruntée à une autre séance)', async () => {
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
  assert.match(txt, /Rowing menton/i, 'exercice affiché');
  assert.doesNotMatch(txt, /derni[èe]re fois/i, 'aucune « Dernière fois » : 1re séance de ce type');
  assert.doesNotMatch(txt, /12\s*kg\s*×\s*10\s*reps/i, 'pas la perf de l\'ancienne séance (autre nom)');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/lt-1-derniere-fois.png` });
  assert.deepEqual(errs, []);
  await ctx.close();
});

test('récap : la 1re séance d\'un nouveau programme (autre nom de séance) n\'est PAS comparée à l\'ancien programme', async () => {
  // 1re séance du nouveau programme, déjà FAITE hier : mêmes exercices que l'ancienne séance, mais charges bien plus basses.
  yesterday = new Date(Date.now() - 86400000);
  await api(srv.baseUrl, 'POST', `/api/coach/athletes/${aid}/sessions`, { token: coach, body: {
    name: 'ÉPAULES B · VOLUME + MAINTIEN', date: yesterday.toISOString(),
    exercises: [{ name: 'Rowing menton', muscle: 'EPAULES', groupType: 'classic', sets: [1, 2, 3].map(() => ({ weight: 6, reps: 10, done: true })) }],
  } });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'lt@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  const want = new Date(ymd(yesterday) + 'T12:00:00');
  const [y, m] = await pg.evaluate(() => { const d = new Date(); return [d.getFullYear(), d.getMonth()]; });
  for (let i = 0; i < (y - want.getFullYear()) * 12 + m - want.getMonth(); i++) { await pg.getByText('‹', { exact: true }).first().click(); await pg.waitForTimeout(300); }
  await pg.locator(`[data-cal-date="${ymd(yesterday)}"]`).click(); await pg.waitForTimeout(600);
  await pg.getByText('Visionner séance', { exact: false }).first().click(); await pg.waitForTimeout(900);
  const txt = (await pg.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
  assert.match(txt, /ÉPAULES B/i);
  assert.match(txt, /Première séance/i, '1re séance du programme');
  // (le bandeau de motivation contient « la dernière fois » : on cible les messages du récap)
  assert.doesNotMatch(txt, /Séance en recul|exercices? en baisse|DÉTAIL PAR EXERCICE|vs la dernière/i, 'aucune comparaison avec l\'ancienne séance (12 kg → 6 kg = faux recul)');
  assert.match(txt, /pas encore de comparaison/i);
  if (SHOT) await pg.screenshot({ path: `${SHOT}/lt-3-recap-premiere-seance.png` });
  assert.deepEqual(errs, []);
  await ctx.close();
});
