// Drop set : total de reps par série (athlète : bande « Σ TOTAL SÉRIE », comparaison à la dernière fois,
// charges proposées ; coach : « Σ TOTAL PAR SÉRIE » dans « Corriger la séance »).
// Horloge figée (jeudi 3 déc. 2026, jeudi précédent = 26 nov.) : le test ne dépend pas du jour d'exécution.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
const XLSX = createRequire(import.meta.url)('xlsx');

let srv, browser, coach, aid, bytes;
const PW = 'longenough1', THU = '2026-12-03', PREV = '2026-11-26';
const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Series', 'Repetions', 'Temps de repos'];
const drop = (n, w, rest, first) => [first ? 'JEUDI' : '', 'DROP SET', `Élévation latérale haltères — ${n}`, 'EPAULES', String(w), '', '', '', '', 2, '8-12', rest];

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const rows = [['JEUDI — ÉPAULES B · VOLUME'], HEAD,
    ['JEUDI', 'CLASSIQUE', 'Développé incliné haltères', 'PEC', 44, '', '', '', '', 2, '8-10', "2'"],
    drop('départ', 12, "0'"), drop('drop 1', 9, "0'"), drop('drop 2', 6, "2'")];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Feuille 1');
  bytes = [...XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })];
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'dtot@test.local', password: PW, firstName: 'Yannis', lastName: 'Athlete' } });
  aid = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'dtot@test.local', password: PW } })).body.user.id;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${aid}`, { token: coach, body: { all: true } });
  browser = await launchBrowser();
  const p0 = await (await browser.newContext()).newPage(); await p0.goto(srv.baseUrl + '/Muscu.html'); await p0.waitForTimeout(2500);
  const progs = await p0.evaluate(async bb => new Promise(res => parseYannisExcel(new File([new Uint8Array(bb)], 'p.xlsx'), p => res(p), e => res({ err: String(e) }))), bytes);
  await api(srv.baseUrl, 'PUT', `/api/coach/program/${aid}`, { token: coach, body: { data: progs, fileName: 'p.xlsx' } });
  const sets = [[12, 0, 12], [9, 1, 10], [6, 2, 6], [12, 0, 12], [9, 1, 8], [6, 2, 7]].map(([weight, dropStep, reps]) => ({ weight, reps, done: true, dropStep }));
  await api(srv.baseUrl, 'POST', `/api/coach/athletes/${aid}/sessions`, { token: coach, body: { name: 'ÉPAULES B · VOLUME', date: new Date(PREV + 'T09:00:00-04:00').toISOString(),
    exercises: [{ name: 'Élévation latérale haltères', muscle: 'EPAULES', groupType: 'classic', dropSet: true, sets }] } });
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

const ctxAt = async () => {
  const c = await browser.newContext({ viewport: { width: 390, height: 1200 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await c.clock.install({ time: new Date(THU + 'T10:00:00') });
  return c;
};

test('athlète : total de la série vs dernière fois (+6) et charges proposées (départ au haut de la fourchette)', async () => {
  const pg = await (await ctxAt()).newPage(); pg.setDefaultTimeout(8000);
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'dtot@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  await pg.locator(`[data-cal-date="${THU}"]`).click(); await pg.waitForTimeout(700);
  await click('Démarrer la séance', 3000); await click("C'est parti", 1500);
  const banner = pg.locator('[data-testid="drop-step"]');
  for (let g = 0; g < 60 && !(await banner.count()); g++) {
    await pg.evaluate(() => { const ok = [...document.querySelectorAll('button')].find(b => b.style.width === '38px' && b.style.height === '38px' && /gradient/.test(b.style.background)); const nx = [...document.querySelectorAll('button')].find(b => /^Suivant/.test(b.innerText.trim())); if (ok) ok.click(); else if (nx) nx.click(); });
    await pg.waitForTimeout(450);
  }
  assert.ok(await banner.count(), 'le drop set est atteint');
  assert.equal(await pg.locator('[data-testid="drop-total"]').count(), 0, 'pas de total avant la fin de la série');
  // AVANT de commencer la série : la dernière fois (total à battre + paliers) est déjà affichée.
  const pre = (await pg.locator('[data-testid="drop-prev-total"]').first().innerText()).replace(/\s+/g, ' ');
  assert.match(pre, /Dernière fois · série 1/i);
  assert.match(pre, /28\s*reps à battre/i);
  assert.match(pre, /12 kg × 12\s*→\s*9 kg × 10\s*→\s*6 kg × 6/);
  for (const reps of [12, 10, 12]) {
    const inp = pg.locator('[data-testid="drop-step"]').locator('xpath=..').locator('input').nth(1);
    await inp.fill(String(reps)); await inp.blur(); await pg.waitForTimeout(300);
    await pg.evaluate(() => { const card = document.querySelector('[data-testid="drop-step"]').parentElement; const ok = [...card.querySelectorAll('button')].find(b => b.style.width === '38px' && b.style.height === '38px'); if (ok) ok.click(); });
    await pg.waitForTimeout(700);
  }
  const total = pg.locator('[data-testid="drop-total"]').first();
  const txt = (await total.innerText()).replace(/\s+/g, ' ');
  assert.match(txt, /TOTAL SÉRIE 1\s*34\s*reps/i);
  assert.match(txt, /\+6/);
  assert.match(txt, /dernière fois 28/i);
  assert.match(await pg.locator('[data-testid="drop-next"]').innerText(), /13 → 10 → 6.5 kg/);
  if (process.env.SHOT_DIR) await pg.screenshot({ path: `${process.env.SHOT_DIR}/drop-total-athlete.png` });
});

test('coach : « Corriger la séance » affiche le total par série', async () => {
  const pc = await (await ctxAt()).newPage(); pc.setDefaultTimeout(8000);
  await pc.goto(srv.baseUrl + '/Muscu.html');
  await pc.fill('input[type=email]', MAIN_COACH_EMAIL); await pc.fill('input[type=password]', MAIN_COACH_PASSWORD); await pc.keyboard.press('Enter'); await pc.waitForTimeout(3500);
  const ck = async (t, to = 2500) => { try { await pc.getByText(t, { exact: false }).first().click({ timeout: to }); await pc.waitForTimeout(800); return true; } catch { return false; } };
  await ck('Yannis'); await ck('Séances');
  await pc.getByText('‹', { exact: true }).first().click(); await pc.waitForTimeout(500);
  await pc.locator(`[data-cal-date="${PREV}"]`).click(); await pc.waitForTimeout(700);
  await pc.getByText('Corriger', { exact: false }).first().click(); await pc.waitForTimeout(900);
  const txt = (await pc.locator('[data-testid="edit-drop-total"]').first().innerText()).replace(/\s+/g, ' ');
  assert.match(txt, /S1\s*28\s*reps/i);
  assert.match(txt, /S2\s*27\s*reps/i);
  assert.match(txt, /= 55/);
});
