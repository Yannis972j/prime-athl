// DROP SET (série dégressive) : import Excel (lignes « départ / drop 1 / drop 2 » regroupées en UN exercice),
// titre « JEUDI — ÉPAULES B » (le jeudi gardait le titre du mercredi), repos « 45'' » = 45 secondes, puis
// séance athlète : paliers enchaînés sans repos, repos après le dernier palier, enregistrement des paliers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
const XLSX = createRequire(import.meta.url)('xlsx');

let srv, browser, coach, atok, aid, bytes, parsed;
const PW = 'longenough1';
const SHOT = process.env.SHOT_DIR;
const DAY = ['DIMANCHE', 'LUNDI', 'MARDI', 'MERCREDI', 'JEUDI', 'VENDREDI', 'SAMEDI'][new Date().getDay()];
const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Series', 'Repetions', 'Temps de repos'];
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const rows = [
    [`${DAY} — ÉPAULES B · VOLUME + MAINTIEN`], HEAD,
    [DAY, 'CLASSIQUE', 'Rowing menton', 'EPAULES', 10, '', '', '', '', 3, '15-20', "1'30"],
    ['', 'DROP SET', 'Élévation latérale haltères — départ', 'EPAULES', '10', '', '', '', '', 2, '8', "0'"],
    ['', 'DROP SET', 'Élévation latérale haltères — drop 1 (sans repos)', 'EPAULES', '7', '', '', '', '', 2, '8', "0'"],
    ['', 'DROP SET', 'Élévation latérale haltères — drop 2 (sans repos)', 'EPAULES', '5', '', '', '', '', 2, '8', "2'"],
    ['', 'ABDOS', 'Crunch à la poulie', 'ABDOS', 52, '', '', '', '', 3, '15-20', "45''"],
  ];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Feuille 1');
  bytes = [...XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })];
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'ds@test.local', password: PW, firstName: 'Dora', lastName: 'Drop' } });
  const la = await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'ds@test.local', password: PW } });
  atok = la.body.token; aid = la.body.user.id;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${aid}`, { token: coach, body: { all: true } });
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('import : les paliers deviennent UN exercice, le titre du jour est lu, « 45\'\' » = 45 s', async () => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(srv.baseUrl + '/Muscu.html'); await page.waitForTimeout(2500);
  const r = await page.evaluate(async b => new Promise(res => parseYannisExcel(new File([new Uint8Array(b)], 'p.xlsx'), progs => res(progs), e => res({ err: String(e) }))), bytes);
  assert.equal(r.err, undefined);
  parsed = r;
  const day = r['Feuille 1'][DAY];
  assert.equal(day.category, 'ÉPAULES B · VOLUME + MAINTIEN', 'titre « JOUR — TITRE » lu');
  assert.deepEqual(day.exercises.map(e => e.name), ['Rowing menton', 'Élévation latérale haltères', 'Crunch à la poulie'], '3 exercices, pas 5');
  const d = day.exercises[1];
  assert.equal(d.dropSet, true);
  assert.deepEqual(d.sets.map(s => s.dropStep), [0, 1, 2, 0, 1, 2], '2 séries × 3 paliers');
  assert.deepEqual(d.sets.map(s => s.weight), [10, 7, 5, 10, 7, 5]);
  assert.equal(d.restSeconds, 120, 'repos du dernier palier');
  assert.equal(d.weightStr, '10 → 7 → 5');
  assert.equal(d.repsStr, '8');
  assert.equal(day.exercises[2].restSeconds, 45, "45'' = 45 secondes (et non 45 minutes)");
  assert.equal(day.exercises[0].dropSet, undefined);
  await page.close();
});

test('serveur : le programme garde les paliers (dropSet / dropStep)', async () => {
  const put = await api(srv.baseUrl, 'PUT', `/api/coach/program/${aid}`, { token: coach, body: { data: parsed, fileName: 'p.xlsx' } });
  assert.equal(put.status, 200);
  const g = await api(srv.baseUrl, 'GET', '/api/program', { token: atok });
  const ex = g.body.data['Feuille 1'][DAY].exercises.find(e => e.dropSet);
  assert.ok(ex, 'exercice drop set conservé');
  assert.deepEqual(ex.sets.map(s => s.dropStep), [0, 1, 2, 0, 1, 2]);
});

test('athlète (UI) : Départ → Drop 1 → Drop 2 sans repos, repos après le dernier palier, séance enregistrée', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'ds@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Séances']) await click(t, 1500);
  await pg.locator(`[data-cal-date="${ymd(new Date())}"]`).click(); await pg.waitForTimeout(700);
  assert.ok(await click('Démarrer la séance', 3000), 'séance du jour démarrable');
  await click("C'est parti", 1500);
  // 1er exercice (classique) : on le passe en validant ses 3 séries, puis « Suivant ».
  const stepLoc = pg.locator('[data-testid="drop-step"],[data-testid="drop-step-focus"]');
  const step = async () => ((await stepLoc.count()) ? (await stepLoc.first().innerText()).replace(/\s+/g, ' ') : '');
  for (let g = 0; g < 40 && !(await step()); g++) {
    const done = await pg.evaluate(() => {
      const nx = [...document.querySelectorAll('button')].find(b => /^Suivant/.test(b.innerText.trim()) && !b.disabled);
      const ok = [...document.querySelectorAll('button')].find(b => b.style.width === '38px' && b.style.height === '38px' && /gradient/.test(b.style.background));
      if (ok && !document.querySelector('[data-testid="drop-step"]')) { ok.click(); return 'set'; }
      if (nx) { nx.click(); return 'next'; }
      return 'none';
    });
    await pg.waitForTimeout(done === 'set' ? 400 : 700);
  }
  const labels = [];
  for (let i = 0; i < 6; i++) {
    const t = await step(); labels.push(t);
    if (i === 0 && SHOT) await pg.screenshot({ path: `${SHOT}/ds-3-athlete-depart.png` });
    if (i === 1 && SHOT) await pg.screenshot({ path: `${SHOT}/ds-4-athlete-drop1.png` });
    await pg.evaluate(() => { const card = document.querySelector('[data-testid="drop-step"]').parentElement; const ok = [...card.querySelectorAll('button')].find(b => b.style.width === '38px' && b.style.height === '38px'); if (ok) ok.click(); });
    await pg.waitForTimeout(700);
    if (process.env.DBG) { console.log('DBG', i, JSON.stringify((await pg.evaluate(() => document.body.innerText)).replace(/\s+/g,' ').slice(0,260))); if (SHOT) await pg.screenshot({ path: `${SHOT}/dbg-${i}.png` }); }
    const resting = await pg.evaluate(() => [...document.querySelectorAll('span,div')].some(e => e.children.length === 0 && e.textContent.trim() === 'Repos'));
    if (i === 0 || i === 1) assert.equal(resting, false, 'pas de repos entre deux paliers (palier ' + i + ')');
    if (i === 2) {
      // fin de la 1re série : le repos démarre (chrono visible), pas avant
      if (SHOT) await pg.screenshot({ path: `${SHOT}/ds-5-athlete-repos.png` });
      assert.ok(resting, 'repos après le dernier palier');
      if (SHOT) await pg.screenshot({ path: `${SHOT}/ds-5-athlete-repos.png` });
      await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => /Passer|Skip|Ignorer/.test(b.innerText)); if (b) b.click(); });
      await pg.waitForTimeout(500);
    }
  }
  assert.match(labels[0], /départ/i); assert.match(labels[1], /Drop 1/i); assert.match(labels[2], /Drop 2/i);
  assert.match(labels[3], /départ/i); assert.match(labels[4], /Drop 1/i); assert.match(labels[5], /Drop 2/i);
  // Fin de séance : les 6 paliers sont enregistrés avec leur rang.
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => /(Terminer|Valider) la séance/.test(b.innerText)); if (b) b.click(); });
  await pg.waitForTimeout(1500);
  await pg.evaluate(() => { const b = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Passer'); if (b) b.click(); });
  await pg.waitForTimeout(3000);
  const sess = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: atok })).body;
  assert.equal(sess.length, 1, 'une séance enregistrée');
  const ex = sess[0].exercises.find(e => e.dropSet);
  assert.ok(ex, 'exercice drop set enregistré');
  assert.deepEqual(ex.sets.map(x => x.dropStep), [0, 1, 2, 0, 1, 2]);
  assert.deepEqual(ex.sets.map(x => x.weight), [10, 7, 5, 10, 7, 5]);
  assert.deepEqual(errs, []);
  await ctx.close();
});
