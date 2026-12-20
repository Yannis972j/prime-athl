// Surcharge appliquée d'office quand il n'y a PAS de coach pour la valider (ex. l'univers du coach lui-même) :
// haut de la fourchette atteint partout la dernière fois → la charge prévue passe directement à « dernière max + 1 kg ».
// Avec un coach, rien ne change (c'est lui qui valide la montée) ; sans haut de fourchette atteint, rien non plus.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
const XLSX = createRequire(import.meta.url)('xlsx');

let srv, browser, coachTok, athId, athTok, progs;
const PW = 'longenough1', THU = '2026-12-03', PREV = '2026-11-26';
const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Series', 'Repetions', 'Temps de repos'];
const SESSION = 'ÉPAULES A · FORCE + MASSE';
const side = (w, r) => ({ weight: w, reps: r, done: true });
const histBody = () => ({ name: SESSION, date: new Date(PREV + 'T09:00:00-04:00').toISOString(), exercises: [
  { name: 'Développé militaire haltères', muscle: 'EPAULE', groupType: 'classic', repsStr: '8-10', sets: [side(34, 10), side(34, 10), side(34, 10), side(34, 10)] },
  { name: 'Rowing menton poulie', muscle: 'EPAULES', groupType: 'classic', repsStr: '12-15', sets: [side(25, 12), side(25, 12), side(25, 11)] }] });

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const rows = [[`JEUDI — ${SESSION}`], HEAD,
    ['JEUDI', 'CLASSIQUE', 'Développé militaire haltères', 'EPAULE', 32, '', '', '', '', 4, '8-10', "2'"],
    ['', 'CLASSIQUE', 'Rowing menton poulie', 'EPAULES', 25, '', '', '', '', 3, '12-15', "1'30"]];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Feuille 1');
  const bytes = [...XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })];
  coachTok = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coachTok, body: { email: 'ao@test.local', password: PW, firstName: 'Anthony', lastName: 'Athlete' } });
  const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'ao@test.local', password: PW } })).body;
  athId = la.user.id; athTok = la.token;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${athId}`, { token: coachTok, body: { all: true } });
  browser = await launchBrowser();
  const p0 = await (await browser.newContext()).newPage(); await p0.goto(srv.baseUrl + '/Muscu.html'); await p0.waitForTimeout(2500);
  progs = await p0.evaluate(async bb => new Promise(res => parseYannisExcel(new File([new Uint8Array(bb)], 'p.xlsx'), p => res(p), e => res({ err: String(e) }))), bytes);
  // Sans coach : le coach, dans SON univers (programme + historique personnels).
  await api(srv.baseUrl, 'PUT', '/api/my-program', { token: coachTok, body: { data: progs, fileName: 'p.xlsx' } });
  await api(srv.baseUrl, 'POST', '/api/sessions', { token: coachTok, body: histBody() });
  // Avec coach : l'athlète du coach, mêmes données.
  await api(srv.baseUrl, 'PUT', `/api/coach/program/${athId}`, { token: coachTok, body: { data: progs, fileName: 'p.xlsx' } });
  await api(srv.baseUrl, 'POST', `/api/coach/athletes/${athId}/sessions`, { token: coachTok, body: histBody() });
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

async function openSession(email, password, viaUniverse) {
  const c = await browser.newContext({ viewport: { width: 390, height: 1300 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await c.clock.install({ time: new Date(THU + 'T10:00:00') });
  const pg = await c.newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', email); await pg.fill('input[type=password]', password); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard']) await click(t, 1200);
  if (viaUniverse) { await click('UNIVERS'); await click('Coaching'); } else { for (const t of ['Coaching', 'Séances']) await click(t, 1500); }
  await pg.locator(`[data-cal-date="${THU}"]`).click(); await pg.waitForTimeout(800);
  await click('Démarrer la séance', 3000); await click("C'est parti", 1500); await pg.waitForTimeout(1500);
  return pg;
}

test('sans coach : la charge passe directement à 35 kg (34 kg la dernière fois, haut de fourchette atteint), pas sur le rowing', async () => {
  const pg = await openSession(MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD, true);
  const badge = await pg.locator('[data-testid="overload-badge"]').first().innerText();
  assert.match(badge, /Surcharge\s*→\s*35 kg/i);
  const kg = await pg.locator('input:visible').nth(0).inputValue();
  assert.equal(kg, '35', 'charge de la série en cours mise à jour');
  if (process.env.SHOT_DIR) await pg.screenshot({ path: `${process.env.SHOT_DIR}/auto-overload.png` });
  // Rowing (12 / 12 / 11 reps, haut = 15) : pas de surcharge → charge du programme inchangée (25 kg).
  assert.equal(await pg.getByText('Surcharge →', { exact: false }).count(), 1, 'une seule surcharge appliquée (développé militaire)');
});

test('avec un coach : rien n\'est modifié d\'office (le coach valide la montée) — charge du programme conservée', async () => {
  const pg = await openSession('ao@test.local', PW, false);
  assert.equal(await pg.getByText('Surcharge →', { exact: false }).count(), 0, 'pas de montée automatique');
  const kg = await pg.locator('input:visible').nth(0).inputValue();
  assert.equal(kg, '32', 'charge du programme conservée');
});
