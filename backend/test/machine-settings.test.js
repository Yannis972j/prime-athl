// Réglages machine (Siège / Dossier / Poulie · Rack / Pieds · Prise / Repère clé) : l'athlète note ses « Cran __ » une fois,
// le coach les consulte / corrige pour SES athlètes, et rien ne fuit d'un athlète à l'autre.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';

let srv, coach, a1, a2;
const PW = 'longenough1';
const login = async email => (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email, password: PW } })).body;
const put = (token, body) => api(srv.baseUrl, 'PUT', '/api/machine-settings', { token, body });
const get = async token => (await api(srv.baseUrl, 'GET', '/api/machine-settings', { token })).body.settings;

before(async () => {
  srv = await startServer();
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  for (const [email, fn] of [['ms-a1@test.local', 'Ana'], ['ms-a2@test.local', 'Ben']])
    await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email, password: PW, firstName: fn, lastName: 'Test' } });
  a1 = await login('ms-a1@test.local'); a2 = await login('ms-a2@test.local');
});
after(async () => { if (srv) await srv.stop(); });

test('accès : connexion obligatoire', async () => {
  assert.equal((await api(srv.baseUrl, 'GET', '/api/machine-settings')).status, 401);
  assert.equal((await api(srv.baseUrl, 'PUT', '/api/machine-settings', { body: {} })).status, 401);
});

test('athlète : note un réglage, le retrouve, le corrige, l\'efface', async () => {
  let r = await put(a1.token, { key: 'leg press', name: 'Leg press', field: 'back', values: ['5'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.entry.fields, { back: ['5'] });
  assert.deepEqual((await get(a1.token))['leg press'].fields, { back: ['5'] });
  await put(a1.token, { key: 'leg press', field: 'seat', values: ['  3  ', '4'] });
  assert.deepEqual((await get(a1.token))['leg press'].fields, { back: ['5'], seat: ['3', '4'] }, 'espaces retirés, champs indépendants');
  await put(a1.token, { key: 'leg press', field: 'back', values: ['6'] });
  assert.deepEqual((await get(a1.token))['leg press'].fields.back, ['6'], 'remplacé, pas cumulé');
  await put(a1.token, { key: 'leg press', field: 'seat', values: ['', ''] });
  assert.equal((await get(a1.token))['leg press'].fields.seat, undefined, 'valeurs vides : champ effacé');
  await put(a1.token, { key: 'leg press', field: 'back', values: [''] });
  assert.equal((await get(a1.token))['leg press'], undefined, 'plus aucun champ : l\'exercice disparaît');
});

test('validation : champ, clé, valeurs, longueurs', async () => {
  assert.equal((await put(a1.token, { key: 'x', field: 'nope', values: ['1'] })).body.error, 'invalid_field');
  assert.equal((await put(a1.token, { field: 'back', values: ['1'] })).body.error, 'key_required');
  assert.equal((await put(a1.token, { key: 'x', field: 'back' })).body.error, 'values_required');
  assert.equal((await put(a1.token, { key: '__proto__', field: 'back', values: ['1'] })).body.error, 'invalid_key');
  assert.equal((await put(a1.token, { key: 'constructor', field: 'back', values: ['1'] })).body.error, 'invalid_key');
  const r = await put(a1.token, { key: 'k'.repeat(300), field: 'cue', values: ['v'.repeat(300), 'b', 'c', 'd', 'e', 'f', 'g', 'h'] });
  assert.equal(r.status, 200);
  const e = Object.values(await get(a1.token))[0];
  assert.equal(e.fields.cue.length, 6, '6 trous maximum');
  assert.equal(e.fields.cue[0].length, 40, 'valeur bornée à 40 caractères');
  assert.equal(Object.keys(await get(a1.token))[0].length, 80, 'clé bornée à 80 caractères');
  assert.equal(({}).polluted, undefined, 'prototype intact');
});

test('isolement : un athlète ne voit jamais les réglages d\'un autre', async () => {
  await put(a1.token, { key: 'squat', name: 'Squat', field: 'pulley', values: ['Cran 7'] });
  assert.equal((await get(a2.token)).squat, undefined);
  assert.deepEqual((await get(a1.token)).squat.fields, { pulley: ['Cran 7'] });
});

test('coach : lit et corrige les réglages de SON athlète ; athlète refusé sur la route coach ; athlète inconnu = 404', async () => {
  const id = a1.user.id;
  let r = await api(srv.baseUrl, 'GET', `/api/coach/athletes/${id}/machine-settings`, { token: coach });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.settings.squat.fields, { pulley: ['Cran 7'] });
  r = await api(srv.baseUrl, 'PUT', `/api/coach/athletes/${id}/machine-settings`, { token: coach, body: { key: 'squat', field: 'pulley', values: ['Cran 8'] } });
  assert.equal(r.status, 200);
  assert.equal(r.body.entry.by, 'coach');
  assert.deepEqual((await get(a1.token)).squat.fields, { pulley: ['Cran 8'] }, 'l\'athlète voit la correction du coach');
  assert.equal((await api(srv.baseUrl, 'GET', `/api/coach/athletes/${id}/machine-settings`, { token: a2.token })).status, 403);
  assert.equal((await api(srv.baseUrl, 'PUT', `/api/coach/athletes/${id}/machine-settings`, { token: a2.token, body: { key: 's', field: 'back', values: ['1'] } })).status, 403);
  assert.equal((await api(srv.baseUrl, 'GET', '/api/coach/athletes/inconnu/machine-settings', { token: coach })).status, 404);
});

test('programme / séance du coach : le bloc « setup » d\'un exercice planifié est conservé et nettoyé', async () => {
  const ex = { name: 'Leg press', muscle: 'JAMBES', groupType: 'classic', setup: { back: ' Cran __ ', grip: 'Hauts', cue: 'x'.repeat(400), seat: '', bogus: 'non', pulley: 12 }, sets: [{ weight: 0, reps: 10 }] };
  const r = await api(srv.baseUrl, 'POST', `/api/coach/athletes/${a1.user.id}/sessions`, { token: coach, body: { name: 'S', date: new Date().toISOString(), exercises: [ex] } });
  assert.equal(r.status, 200);
  const sid = r.body.session?.id || r.body.id;
  const s = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: a1.token })).body.find(x => x.id === sid);
  assert.deepEqual(Object.keys(s.exercises[0].setup).sort(), ['back', 'cue', 'grip']);
  assert.equal(s.exercises[0].setup.back, 'Cran __');
  assert.equal(s.exercises[0].setup.cue.length, 160);
});
