// Réglages machine du tableau (colonnes « RÉGLAGES — à noter à la 1re séance » : Siège, Dossier, Poulie / Rack,
// Pieds / Prise, Repère clé) : import, saisie des « Cran __ » par l'athlète (sauvegardée, rappelée, partagée entre
// séances), pastille sur le partenaire de superset, consultation côté coach.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';
const XLSX = createRequire(import.meta.url)('xlsx');

let srv, browser, coach, atok, aid, lib;
const PW = 'longenough1';
const SHOT = process.env.SHOT_DIR;
const HEAD = ['Jour', 'Style', 'Exercices', 'Muscles', 'Charge KG', 'Distance km', 'Vitesse', 'Inclinaison', 'Durée', 'Séries', 'Répétitions', 'Temps de repos', 'RÉGLAGES — à noter à la 1re séance', '', '', '', ''];
const SUB = ['', '', '', '', '', '', '', '', '', '', '', '', 'Siège', 'Dossier', 'Poulie / Rack', 'Pieds / Prise', 'Repère clé'];
const row = (style, name, muscle, sets, reps, rest, [seat, back, pulley, grip, cue], extra = {}) =>
  ['', style, name, muscle, '', extra.dist || '', extra.speed || '', extra.incl || '', extra.dur || '', sets, reps, rest, seat, back, pulley, grip, cue];
const rows = [
  ['BAS DU CORPS · TEST A'], HEAD, SUB,
  row('CLASSIQUE', 'Hip thrust', 'FESSIERS', 4, '8-10', "2'", ['—', '—', '—', 'Pieds à plat, tibias verticaux', 'Banc sous les omoplates']),
  row('CLASSIQUE', 'Leg press', 'JAMBES', 4, '10-12', "2'", ['—', 'Cran __', '—', 'Hauts, largeur bassin', 'Bassin collé au dossier, genoux ≤ 90°']),
  row('SUPERSET', 'Leg curl assis', 'ISCHIOS', 3, '12-15', "1'", ['—', 'Recul Cran __', '—', 'Rouleau au-dessus du talon', "Genou aligné sur l'axe"]),
  row('', 'Abduction machine', 'FESSIERS', '', '15-20', '', ['—', 'Cran __', '—', 'Coussins côté extérieur', 'Départ : écartement Cran __']),
  row('CARDIO', 'Tapis — marche', '', '', '', '', ['—', '—', '—', '—', 'Ne pas se tenir aux barres'], { speed: '5.0-5.5', incl: '6-8%', dur: "30'" }),
  [], [],
  ['BAS DU CORPS · TEST B'], HEAD, SUB,
  row('CLASSIQUE', 'Leg press', 'QUADRI', 3, '10-12', "2'", ['—', 'Cran __', '—', 'Milieu, largeur bassin', 'Bassin collé au dossier']),
  row('CLASSIQUE', 'Mollets debout', 'MOLLETS', 3, '15-20', "1'", ['Épaulières Cran __', '—', '—', 'Avant-pied sur la marche', 'Amplitude complète']),
  row('CLASSIQUE', 'Squat sans réglage', 'JAMBES', 3, '10', "1'", ['—', '—', '—', '—', '—']),
];

before(async () => {
  srv = await startServer({ PORT: '3001' });
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'DECEMBRE');
  const bytes = [...XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })];
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'mse@test.local', password: PW, firstName: 'Vera', lastName: 'Reglage' } });
  const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'mse@test.local', password: PW } })).body;
  atok = la.token; aid = la.user.id;
  await api(srv.baseUrl, 'POST', `/api/access/universes/${aid}`, { token: coach, body: { all: true } });
  browser = await launchBrowser();
  const p0 = await (await browser.newContext()).newPage();
  await p0.goto(srv.baseUrl + '/Muscu.html'); await p0.waitForTimeout(2500);
  const r = await p0.evaluate(async b => new Promise(res => parseYannisExcel(new File([new Uint8Array(b)], 'p.xlsx'), (p, w, l) => res({ lib: l }), e => res({ err: String(e) }))), bytes);
  assert.equal(r.err, undefined);
  lib = r.lib;
  await p0.close();
  await api(srv.baseUrl, 'PUT', `/api/coach/session-library/${aid}`, { token: coach, body: { sessions: lib.map((s, i) => ({ id: 'lib' + i, name: s.name, sheetName: 'DECEMBRE', category: s.category, exercises: s.exercises })) } });
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('import : colonnes Siège / Dossier / Poulie / Pieds / Repère clé lues, « — » ignoré, trous « __ » conservés', () => {
  assert.equal(lib.length, 2);
  const a = Object.fromEntries(lib[0].exercises.map(e => [e.name, e.setup]));
  assert.deepEqual(a['Hip thrust'], { grip: 'Pieds à plat, tibias verticaux', cue: 'Banc sous les omoplates' }, '« — » écartés');
  assert.deepEqual(a['Leg press'], { back: 'Cran __', grip: 'Hauts, largeur bassin', cue: 'Bassin collé au dossier, genoux ≤ 90°' });
  assert.equal(a['Leg curl assis'].back, 'Recul Cran __');
  assert.equal(a['Abduction machine'].cue, 'Départ : écartement Cran __', 'repère clé avec trou');
  assert.deepEqual(a['Tapis — marche'], { cue: 'Ne pas se tenir aux barres' });
  const b = Object.fromEntries(lib[1].exercises.map(e => [e.name, e.setup]));
  assert.equal(b['Mollets debout'].seat, 'Épaulières Cran __');
  assert.equal(b['Squat sans réglage'], undefined, 'rien à régler : pas de bloc setup');
  // le reste de l'import est inchangé
  assert.equal(lib[0].exercises.find(e => e.name === 'Leg press').sets.length, 4);
  assert.equal(lib[0].exercises.find(e => e.name === 'Abduction machine').style, 'SUPERSET');
});

test('serveur : la bibliothèque de l\'athlète garde les réglages', async () => {
  const g = await api(srv.baseUrl, 'GET', '/api/session-library', { token: atok });
  assert.equal(g.body.sessions[0].exercises.find(e => e.name === 'Leg press').setup.back, 'Cran __');
});

const login = async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(7000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', 'mse@test.local'); await pg.fill('input[type=password]', PW); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard', 'Coaching', 'Biblio']) await click(t, 1500);
  return { ctx, pg, click, errs };
};
const startSession = async (click, name) => { assert.ok(await click(name), name); await click('Commencer la séance'); await click("C'est parti", 1500); };

test('athlète (UI) : note le « Cran __ » du Leg press, retrouvé après rechargement, partagé avec l\'autre séance', async () => {
  let { ctx, pg, click, errs } = await login();
  await startSession(click, 'TEST A');
  // 1) Hip thrust : texte fixe seulement → carte repliée, rien à noter
  assert.equal(await pg.getByTestId('machine-setup-missing').count(), 0);
  assert.match(await pg.getByTestId('machine-setup').innerText(), /Pieds à plat/);
  // 2) Leg press : un trou à noter
  await click('Suivant');
  assert.match(await pg.getByTestId('machine-setup-missing').innerText(), /1 à noter/);
  assert.match(await pg.getByTestId('machine-cue').innerText(), /Bassin collé au dossier/);
  if (SHOT) await pg.screenshot({ path: `${SHOT}/ms-1-leg-press-a-noter.png` });
  await pg.getByTestId('ms-input-back-0').fill('5');
  await pg.waitForTimeout(1500);
  assert.match(await pg.getByTestId('machine-setup-done').innerText(), /Notés/);
  if (SHOT) await pg.screenshot({ path: `${SHOT}/ms-2-leg-press-note.png` });
  const srvSettings = (await api(srv.baseUrl, 'GET', '/api/machine-settings', { token: atok })).body.settings;
  assert.deepEqual(srvSettings['leg press'].fields, { back: ['5'] }, 'sauvegardé côté serveur');
  assert.deepEqual(errs, []);
  await ctx.close();

  // 3) autre séance contenant le même exercice : déjà noté, rien à ressaisir
  ({ ctx, pg, click, errs } = await login());
  await startSession(click, 'TEST B');
  assert.equal(await pg.getByTestId('machine-setup-missing').count(), 0, 'Leg press déjà noté (séance A)');
  assert.match(await pg.getByTestId('machine-setup-done').innerText(), /Notés/);
  await pg.getByTestId('machine-setup-toggle').click();
  assert.equal(await pg.getByTestId('ms-input-back-0').inputValue(), '5');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/ms-3-leg-press-autre-seance.png` });
  // l'exercice suivant (Mollets) a, lui, un réglage encore à noter
  await click('Suivant');
  assert.match(await pg.getByTestId('machine-setup-missing').innerText(), /1 à noter/);
  assert.deepEqual(errs, []);
  await ctx.close();
});

test('athlète (UI) : le partenaire d\'un superset signale ses réglages à noter', async () => {
  const { ctx, pg, click, errs } = await login();
  await startSession(click, 'TEST A');
  await click('Suivant'); await click('Suivant'); // Leg curl assis (superset) — partenaire : Abduction
  assert.match(await pg.getByTestId('partner-setup-missing').first().innerText(), /2 réglages à noter/, 'dossier + repère clé de l\'Abduction');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/ms-4-superset-partenaire.png` });
  assert.deepEqual(errs, []);
  await ctx.close();
});

test('coach (UI) : consulte les réglages notés par l\'athlète', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(7000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', MAIN_COACH_EMAIL); await pg.fill('input[type=password]', MAIN_COACH_PASSWORD); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3000);
  await pg.getByText('Vera', { exact: false }).first().click(); await pg.waitForTimeout(1500);
  const card = pg.getByTestId('coach-machine-settings');
  for (const tab of ['Profil', 'Fiche', 'Infos', 'Accès', 'Athlète']) { if (await card.count()) break; try { await pg.getByText(tab, { exact: true }).first().click({ timeout: 1200 }); await pg.waitForTimeout(600); } catch {} }
  await card.scrollIntoViewIfNeeded();
  await card.getByRole('button').first().click(); await pg.waitForTimeout(900);
  const rowEl = pg.getByTestId('coach-ms-row').first();
  assert.match(await rowEl.innerText(), /Leg press/);
  assert.equal(await rowEl.locator('input').first().inputValue(), '5');
  // le coach corrige : 5 → 6, l'athlète le voit
  await rowEl.locator('input').first().fill('6'); await rowEl.locator('input').first().blur(); await pg.waitForTimeout(900);
  assert.deepEqual((await api(srv.baseUrl, 'GET', '/api/machine-settings', { token: atok })).body.settings['leg press'].fields, { back: ['6'] });
  assert.match(await rowEl.innerText(), /Noté par toi/, 'auteur mis à jour après la correction');
  if (SHOT) await pg.screenshot({ path: `${SHOT}/ms-5-coach-reglages.png` });
  assert.deepEqual(errs, []);
  await ctx.close();
});
