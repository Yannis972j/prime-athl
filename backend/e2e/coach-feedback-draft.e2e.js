// Brouillon de feedback IA dans la fiche séance du coach : bouton « Proposer un feedback », prêt, en cours, en échec + relance, Modifier, Envoyer.
// L'API Anthropic est remplacée par un faux serveur local (ANTHROPIC_BASE_URL) : aucun appel réel.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

const PW = 'longenough1';
const SHOT = process.env.SHOT_DIR;
const DRAFT = 'Très bonne séance\n\nDéveloppé couché on passe à 42,5 kg💪🏽\n\nTirage vertical il fallait faire 10 au moins. Même poids, bats-toi pour faire 12 partout\n\nÉcarté haltères va me gratter quelques répétitions en plus\n\nCrunch à la poulie passe à 32,5 kg\n\nDonne tout pour cette séance';
const mock = { mode: 'ok', delayMs: 0, calls: 0 };
let mockSrv, srv, browser, coach, athlete, sid;

const mq = d => new Date(d.getTime() - 4 * 3600000);
const key = d => { const m = mq(d); return m.getUTCFullYear() + '-' + String(m.getUTCMonth() + 1).padStart(2, '0') + '-' + String(m.getUTCDate()).padStart(2, '0'); };
const sets = (w, reps) => reps.map(r => ({ weight: w, reps: r, done: true }));

before(async () => {
  await new Promise(resolve => {
    mockSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        mock.calls++;
        const reply = () => {
          if (mock.mode === '500') { res.writeHead(500, { 'content-type': 'application/json', 'x-should-retry': 'false' }); return res.end('{"type":"error","error":{"type":"api_error","message":"boom"}}'); }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: 'text', text: JSON.stringify({ feedback: DRAFT, a_verifier: ['Écarté haltères : 10 kg noté, vérifier si c\'est par main ou le total des deux haltères.'] }) }] }));
        };
        mock.delayMs ? setTimeout(reply, mock.delayMs) : reply();
      });
    }).listen(0, '127.0.0.1', resolve);
  });
  srv = await startServer({ PORT: '3001', ANTHROPIC_API_KEY: 'sk-test-fake', ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockSrv.address().port}` });
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'vanessa@test.local', password: PW, firstName: 'Vanessa', lastName: 'Test' } });
  athlete = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'vanessa@test.local', password: PW } })).body.token;
  sid = (await api(srv.baseUrl, 'POST', '/api/sessions', { token: athlete, body: { name: 'PECS · DOS', date: new Date().toISOString(), totalVolume: 4200, exercises: [
    { name: 'Développé couché', muscle: 'PECS', repsStr: '10-12', sets: sets(40, [12, 12, 12]) },
    { name: 'Tirage vertical', muscle: 'DOS', repsStr: '10-12', sets: sets(45, [12, 9, 9]) },
    { name: 'Écarté haltères', muscle: 'PECS', repsStr: '12-15', sets: sets(10, [12, 11, 10]) },
    { name: 'Rowing haltère', muscle: 'DOS', repsStr: '10-12', sets: [{ weight: 14, reps: 12, done: true }, { weight: 14, reps: 0, done: true }] },
    { name: 'Crunch à la poulie', muscle: 'ABDOS', style: 'ABDOS', repsStr: '12-15', sets: sets(30, [15, 15, 15]) },
  ] } })).body.id;
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); if (mockSrv) mockSrv.close(); });

test('fiche coach : « Proposer un feedback » → brouillon prêt → relance (en cours, échec, relance) → Modifier → Envoyer à Vanessa', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, timezoneId: 'America/Martinique' });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', MAIN_COACH_EMAIL); await pg.fill('input[type=password]', MAIN_COACH_PASSWORD); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(3500);
  for (const t of ['Vanessa', 'Séances']) { try { await pg.getByText(t, { exact: false }).first().click({ timeout: 2500 }); await pg.waitForTimeout(900); } catch {} }
  await pg.locator(`[data-cal-date="${key(new Date())}"]`).click(); await pg.waitForTimeout(800);
  await pg.getByTestId('day-feedback-pending').getByText('Commenter', { exact: true }).click(); await pg.waitForTimeout(1200);

  // Rien n'est généré à la validation : la fiche propose le bouton, le coach choisit.
  const gen = pg.getByTestId('ai-draft-generate');
  await gen.waitFor();
  assert.equal(mock.calls, 0, 'aucun appel au modèle avant le clic');
  assert.match(await gen.innerText(), /Proposer un feedback/);
  assert.ok((await gen.boundingBox()).height >= 44);
  if (SHOT) await pg.getByTestId('coach-feedback-box').screenshot({ path: `${SHOT}/0-bouton-proposer.png` });
  await gen.click();

  const card = pg.getByTestId('ai-draft');
  await pg.getByTestId('ai-draft-text').waitFor();
  assert.match(await card.innerText(), /Feedback proposé[\s\S]*Brouillon/);
  assert.equal(await pg.getByTestId('ai-draft-text').innerText(), DRAFT);
  const checks = await pg.getByTestId('ai-draft-checks').innerText();
  assert.match(checks, /Rowing haltère : 1 série à 0 rep/, 'point détecté par le code');
  assert.match(checks, /par main ou le total/, 'point signalé par le modèle');
  assert.match(await pg.getByTestId('ai-draft-send').innerText(), /Envoyer à Vanessa/);
  // ergonomie mobile : boutons d'au moins 44 px de haut, rien ne déborde horizontalement
  for (const b of ['ai-draft-edit', 'ai-draft-send']) assert.ok((await pg.getByTestId(b).boundingBox()).height >= 44, b);
  assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'pas de défilement horizontal');
  await card.scrollIntoViewIfNeeded();
  if (SHOT) await pg.getByTestId('coach-feedback-box').screenshot({ path: `${SHOT}/1-brouillon-pret.png` });

  // Relance lente → état « Rédaction… »
  mock.delayMs = 2500;
  await pg.getByTestId('ai-draft-regenerate').click();
  await pg.getByText('Rédaction…').waitFor();
  if (SHOT) await pg.getByTestId('ai-draft').screenshot({ path: `${SHOT}/2-redaction-en-cours.png` });
  await pg.getByTestId('ai-draft-text').waitFor({ timeout: 10000 });
  mock.delayMs = 0;

  // Échec → message + Relancer
  mock.mode = '500';
  await pg.getByTestId('ai-draft-regenerate').click();
  await pg.getByTestId('ai-draft-retry').waitFor({ timeout: 10000 });
  assert.match(await pg.getByTestId('ai-draft').innerText(), /momentanément indisponible[\s\S]*Relancer/);
  if (SHOT) await pg.getByTestId('ai-draft').screenshot({ path: `${SHOT}/3-echec-relancer.png` });
  mock.mode = 'ok';
  await pg.getByTestId('ai-draft-retry').click();
  await pg.getByTestId('ai-draft-text').waitFor({ timeout: 10000 });

  // Modifier → le brouillon passe dans la zone de saisie
  await pg.getByTestId('ai-draft-edit').click(); await pg.waitForTimeout(500);
  const ta = pg.getByTestId('coach-feedback-box').locator('textarea');
  assert.equal(await ta.inputValue(), DRAFT);
  // une seule version à l'écran : le brouillon se replie, son bouton « Envoyer à » disparaît
  await pg.getByTestId('ai-draft-editing').waitFor();
  assert.equal(await pg.getByTestId('ai-draft-send').count(), 0);
  const edited = DRAFT.replace('Très bonne séance', 'Très très bonne séance');
  await ta.fill(edited);
  const tb = await ta.evaluate(el => [el.scrollHeight, el.clientHeight]);
  assert.ok(tb[0] <= tb[1] + 4, 'la zone de saisie affiche tout le texte sans défiler');
  if (SHOT) await pg.getByTestId('coach-feedback-box').screenshot({ path: `${SHOT}/4-modifier.png` });

  // Rien n'est parti tant que le coach n'a pas envoyé
  let mine = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: athlete })).body.find(x => x.id === sid);
  assert.equal(mine.coachFeedback, undefined);

  // « Revoir » réaffiche le brouillon ; « Envoyer à Vanessa » l'envoie tel quel
  await pg.getByTestId('ai-draft-editing').getByText('Revoir').click();
  await pg.getByTestId('ai-draft-send').click(); await pg.waitForTimeout(1200);
  mine = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: athlete })).body.find(x => x.id === sid);
  assert.equal(mine.coachFeedback, DRAFT);
  assert.deepEqual(errs, []);
  await ctx.close();
});
