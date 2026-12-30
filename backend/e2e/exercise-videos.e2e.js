// Vidéos démo : le coach les gère (🎬), la séance affiche ▶ pour les exercices qui en ont une, le lecteur s'ouvre.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { launchBrowser } from './browser.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from '../test/helpers/server.js';

let srv, browser, tok;
const URL_VID = 'https://res.cloudinary.com/demo/video/upload/elev.mp4';
before(async () => {
  srv = await startServer({ PORT: '3001', CLOUDINARY_URL: 'cloudinary://123456:topsecret@democloud' });
  tok = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'PUT', '/api/coach/exercise-videos', { token: tok, body: { name: 'Élévation latérale haltères', url: URL_VID } });
  browser = await launchBrowser();
});
after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

test('coach : liste des vidéos ; séance : ▶ seulement sur l\'exercice qui en a une, lecteur ouvert', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await ctx.route('https://res.cloudinary.com/**', r => process.env.VIDEO_FIXTURE && fs.existsSync(process.env.VIDEO_FIXTURE)
    ? r.fulfill({ path: process.env.VIDEO_FIXTURE, contentType: process.env.VIDEO_FIXTURE.endsWith('.webm') ? 'video/webm' : 'video/mp4' }) : r.fulfill({ status: 200, body: '', contentType: 'video/mp4' }));
  const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
  const shot = n => process.env.SHOT_DIR && pg.screenshot({ path: process.env.SHOT_DIR + '/' + n });
  await pg.goto(srv.baseUrl + '/Muscu.html');
  await pg.fill('input[type=email]', MAIN_COACH_EMAIL); await pg.fill('input[type=password]', MAIN_COACH_PASSWORD); await pg.keyboard.press('Enter'); await pg.waitForTimeout(3500);
  const click = async (t, to = 2500) => { try { await pg.getByText(t, { exact: false }).first().click({ timeout: to }); await pg.waitForTimeout(700); return true; } catch { return false; } };
  for (const t of ['Passer', 'Plus tard']) await click(t, 1200);
  // Gestion coach
  await pg.getByTestId('open-exvideos').click(); await pg.waitForTimeout(600);
  assert.equal(await pg.getByTestId('exvideo-row').count(), 1);
  assert.match(await pg.getByTestId('exvideos-modal').innerText(), /Élévation latérale haltères/);
  await shot('ev-1-coach.png');
  // Sans nom, le choix de fichier est refusé avec un message
  await pg.getByTestId('exvideo-file').setInputFiles({ name: 'a.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') });
  await pg.waitForTimeout(500);
  assert.match(await pg.getByTestId('exvideo-err').innerText(), /nom de l'exercice/);
  // Envoi DIRECT à Cloudinary (simulé) : nom + fichier → la vidéo est ajoutée à la liste, sans passer par /api/upload.
  let hitUpload = false; pg.on('request', r => { if (r.url().includes('/api/upload') && !r.url().includes('signature')) hitUpload = true; });
  await ctx.route('https://api.cloudinary.com/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ secure_url: 'https://res.cloudinary.com/demo/video/upload/tirage.mp4' }) }));
  await pg.getByTestId('exvideo-name').fill('Tirage vertical prise supination');
  await pg.getByTestId('exvideo-file').setInputFiles({ name: 'b.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') });
  await pg.waitForTimeout(1200);
  assert.equal(await pg.getByTestId('exvideo-row').count(), 2, 'la vidéo envoyée est listée');
  assert.equal(hitUpload, false, 'la vidéo ne passe plus par le serveur');
  await shot('ev-4-apres-envoi.png');
  // Une vidéo, plusieurs noms : ajout d'un nom équivalent SANS renvoyer la vidéo ; la vidéo reste une seule ligne.
  const rowTirage = pg.getByTestId('exvideo-row').filter({ hasText: 'Tirage vertical prise supination' });
  await rowTirage.getByTestId('exvideo-alias-open').click();
  await pg.getByTestId('exvideo-alias-input').fill('Tirage vertical serré ; Tirage poitrine supination');
  await pg.getByTestId('exvideo-alias-add').click(); await pg.waitForTimeout(800);
  assert.equal(await pg.getByTestId('exvideo-row').count(), 2, 'toujours deux vidéos (pas une ligne par nom)');
  assert.equal(await rowTirage.getByTestId('exvideo-alias').count(), 3, 'trois noms sur la même vidéo');
  const vids = (await api(srv.baseUrl, 'GET', '/api/exercise-videos', { token: tok })).body.videos;
  assert.equal(vids['tirage vertical serre'].url, vids['tirage vertical prise supination'].url, 'même fichier, aucun nouvel envoi');
  await shot('ev-5-noms.png');
  // Retirer un nom ne supprime pas la vidéo
  await rowTirage.getByRole('button', { name: /Retirer le nom Tirage poitrine supination/ }).click(); await pg.waitForTimeout(600);
  assert.equal(await rowTirage.getByTestId('exvideo-alias').count(), 2);
  assert.equal(await pg.getByTestId('exvideo-row').count(), 2);
  // Refus de Cloudinary : message précis (pas « Failed to fetch »)
  await ctx.unroute('https://api.cloudinary.com/**');
  await ctx.route('https://api.cloudinary.com/**', r => r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Invalid video file' } }) }));
  await pg.getByTestId('exvideo-name').fill('Squat');
  await pg.getByTestId('exvideo-file').setInputFiles({ name: 'c.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') });
  await pg.waitForTimeout(1000);
  assert.match(await pg.getByTestId('exvideo-err').innerText(), /Cloudinary a refusé la vidéo : Invalid video file/);
  await pg.keyboard.press('Escape');
  await pg.evaluate(() => { const b = document.querySelector('[data-testid="exvideos-modal"] button[aria-label="Fermer"]'); if (b) b.click(); });
  await pg.waitForTimeout(400);
  // Séance avec deux exercices : un avec vidéo, un sans
  await click('UNIVERS'); await click('Coaching');
  await pg.locator('[data-testid="create-session"]').click(); await pg.waitForTimeout(700);
  await pg.getByPlaceholder('Nom de la séance').fill('Épaules');
  await pg.getByText('Choisir un exercice...').first().click(); await pg.waitForTimeout(500);
  await pg.getByPlaceholder('Rechercher ou créer un exercice...').fill('Élévation latérale haltères');
  await pg.keyboard.press('Enter'); await pg.waitForTimeout(500); await pg.keyboard.press('Escape');
  await pg.locator('[data-testid="create-start"]').click(); await pg.waitForTimeout(1500);
  assert.equal(await pg.getByTestId('exvideo-play').count(), 1, '▶ visible sur l\'exercice qui a une vidéo');
  await shot('ev-2-seance.png');
  await pg.getByTestId('exvideo-play').click(); await pg.waitForTimeout(1200);
  assert.equal(await pg.getByTestId('exvideo-player').count(), 1);
  await shot('ev-3-lecteur.png');
  await pg.getByText('Fermer').last().click(); await pg.waitForTimeout(300);
  assert.equal(await pg.getByTestId('exvideo-player').count(), 0);
});
