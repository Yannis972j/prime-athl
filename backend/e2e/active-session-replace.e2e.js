// Démarrer une 2e séance alors qu'une séance est en cours (écran quitté sans la terminer).
// Bug réel (séance de Michel, 2 déc.) : l'écran de séance restait monté avec SES exercices et SON chrono,
// seul le NOM changeait → séance enregistrée « JAMBES » avec les exercices PEC/DOS, comparée aux séances jambes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
let srv, browser, athleteToken;
const EMAIL = 'mi@test.local', PASSWORD = 'longenough1';
before(async () => {
  srv = await startServer({ PORT: '3001' });
  const coachToken = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coachToken, body: { email: EMAIL, password: PASSWORD, firstName: 'Michel', lastName: 'T' } });
  const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } })).body;
  athleteToken = la.token;
  await api(srv.baseUrl, 'POST', `/api/access/grant/${la.user.id}`, { token: coachToken, body: { enabled: true } });
  const set = (w, r) => ({ weight: w, reps: r, done: false, target: r, targetStr: String(r) });
  await api(srv.baseUrl, 'PUT', `/api/coach/session-library/${la.user.id}`, { token: coachToken, body: { sessions: [
    { id: 'p1', name: 'PEC DOS', sheetName: 'BIB', category: 'PEC', exercises: [
      { name: 'Developpe couche', muscle: 'PEC', style: 'CLASSIQUE', restSeconds: 5, sets: [set(115, 8), set(115, 8)] },
      { name: 'Traction', muscle: 'PEC / DOS', style: 'CLASSIQUE', restSeconds: 5, sets: [set(0, 10), set(0, 10)] } ] },
    { id: 'j1', name: 'JAMBES', sheetName: 'BIB', category: 'JAMBES', exercises: [
      { name: 'Squat', muscle: 'JAMBES', style: 'CLASSIQUE', restSeconds: 5, sets: [set(140, 8)] } ] },
  ] } });
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

async function run(acceptReplace) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  const dialogs = [];
  pg.on('dialog', d => { dialogs.push(d.message()); acceptReplace ? d.accept() : d.dismiss(); });
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', EMAIL); await pg.fill('input[type=password]', PASSWORD); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  const click = async t => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: 3000 }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  const validateAll = async () => { for (let g = 0; g < 40; g++) {
    const r = await pg.evaluate(() => {
      const ok = [...document.querySelectorAll('button')].find(b => b.style.width === '38px' && b.style.height === '38px' && b.parentElement.querySelector('button[style*="26px"]'));
      if (ok) { ok.click(); return 'set'; }
      const nx = [...document.querySelectorAll('button')].find(b => /^Suivant/.test(b.innerText.trim()) && !b.disabled);
      if (nx) { nx.click(); return 'next'; } return 'end'; });
    await pg.waitForTimeout(350); if (r === 'end') break; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Biblio', 'BIB', 'PEC DOS', 'Commencer la séance', "C'est parti"]) await click(t);
  await validateAll();
  // Sortie de l'écran de séance SANS la terminer, puis démarrage de la séance JAMBES.
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => b.style.minWidth === '44px' || (b.style.width === '38px' && b.style.borderRadius === '19px')); b && b.click(); });
  await pg.waitForTimeout(800);
  for (const t of ['Biblio', 'BIB', 'JAMBES', 'Commencer la séance', "C'est parti"]) await click(t);
  const screen = (await pg.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
  await validateAll();
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => /(Terminer|Valider) la séance/.test(b.innerText)); if (b) b.click(); });
  await pg.waitForTimeout(1500);
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Passer'); if (b) b.click(); });
  await pg.waitForTimeout(3000);
  const list = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: athleteToken })).body;
  await ctx.close();
  return { errs, dialogs, screen, list };
}

test('séance en cours + « OK » : la nouvelle séance JAMBES démarre avec SES exercices (plus de nom JAMBES sur des exos pecs)', async () => {
  const r = await run(true);
  assert.deepEqual(r.errs, []);
  assert.equal(r.dialogs.length, 1, 'une question est posée');
  assert.match(r.dialogs[0], /PEC DOS.*JAMBES/s);
  assert.match(r.screen, /Squat/i, 'l\'écran montre les exercices de JAMBES');
  const s = r.list.find(x => x.name === 'JAMBES');
  assert.ok(s, 'séance JAMBES enregistrée');
  assert.deepEqual(s.exercises.map(e => e.name), ['Squat']);
});

test('séance en cours + « Annuler » : on reprend la séance PEC DOS, enregistrée sous son propre nom', async () => {
  const r = await run(false);
  assert.deepEqual(r.errs, []);
  assert.equal(r.dialogs.length, 1);
  assert.doesNotMatch(r.screen, /Squat/i, 'la séance JAMBES n\'a pas démarré');
  const all = r.list.filter(x => x.exercises.some(e => e.name === 'Developpe couche'));
  assert.ok(all.length >= 1);
  assert.ok(all.every(x => x.name === 'PEC DOS'), 'les exercices pecs ne sont jamais enregistrés sous « JAMBES » : ' + JSON.stringify(r.list.map(x => x.name)));
});
