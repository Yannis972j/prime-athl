// Exercice fait en gauche/droite la dernière fois, mais NON marqué « unilatéral » dans le programme (nom sans
// « unilatéral », programme réimporté) : la séance doit rester en mode G/D (deux compteurs, bouton VALIDER) et
// ne pas afficher un faux « SURCHARGE » (le total G+D 40/32 dépasse le haut de la fourchette 20, pas chaque côté).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
const XLSX = createRequire(import.meta.url)('xlsx');

let srv, browser, aid;
const PW = 'longenough1', THU = '2026-12-03';
const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Series', 'Repetions', 'Temps de repos'];

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const rows = [['JEUDI — ÉPAULES A · FORCE + MASSE'], HEAD,
    ['JEUDI', 'CLASSIQUE', 'Élévation latérale poulie', 'EPAULE', 7.5, '', '', '', '', 4, '12-20', "1'"]];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Feuille 1');
  const bytes = [...XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })];
  const coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'uh@test.local', password: PW, firstName: 'Yannis', lastName: 'Athlete' } });
  aid = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'uh@test.local', password: PW } })).body.user.id;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${aid}`, { token: coach, body: { all: true } });
  browser = await launchBrowser();
  const p0 = await (await browser.newContext()).newPage(); await p0.goto(srv.baseUrl + '/Muscu.html'); await p0.waitForTimeout(2500);
  const progs = await p0.evaluate(async bb => new Promise(res => parseYannisExcel(new File([new Uint8Array(bb)], 'p.xlsx'), p => res(p), e => res({ err: String(e) }))), bytes);
  await api(srv.baseUrl, 'PUT', `/api/coach/program/${aid}`, { token: coach, body: { data: progs, fileName: 'p.xlsx' } });
  const side = (l, r) => ({ weight: 7.5, repsL: l, repsR: r, reps: l + r, done: true });
  await api(srv.baseUrl, 'POST', `/api/coach/athletes/${aid}/sessions`, { token: coach, body: { name: 'ÉPAULES A · FORCE + MASSE', date: new Date('2026-11-26T09:00:00-04:00').toISOString(),
    exercises: [{ name: 'Élévation latérale poulie', muscle: 'EPAULE', groupType: 'classic', unilateral: true, sets: [side(20, 20), side(16, 16), side(16, 16), side(16, 16)] }] } });
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('G/D conservé (deux compteurs + VALIDER) et pas de faux « SURCHARGE »', async () => {
  const c = await browser.newContext({ viewport: { width: 390, height: 1200 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await c.clock.install({ time: new Date(THU + 'T10:00:00') });
  const pg = await c.newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'uh@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  await pg.locator(`[data-cal-date="${THU}"]`).click(); await pg.waitForTimeout(700);
  await click('Démarrer la séance', 3000); await click("C'est parti", 1500);
  await pg.waitForTimeout(1500);
  assert.ok(await pg.getByText('Dernière fois', { exact: false }).first().isVisible(), 'la dernière fois est affichée');
  assert.ok(await pg.getByText('VALIDER', { exact: true }).first().isVisible(), 'mode G/D : bouton VALIDER du layout unilatéral');
  assert.equal(await pg.getByText('SURCHARGE', { exact: false }).count(), 0, 'pas de faux signal de surcharge');
  if (process.env.SHOT_DIR) await pg.screenshot({ path: `${process.env.SHOT_DIR}/unilateral-history.png` });
});
