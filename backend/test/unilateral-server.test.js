// Exercice « unilatéral » (nom) enregistré sans le marquage : les reps par côté (G/D) doivent être conservées
// et `reps` = G + D, au lieu d'afficher « G0 D0 » à côté d'un volume calculé sur le total.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';

let srv, coach, atok, id;
const PW = 'longenough1';
before(async () => {
  srv = await startServer();
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'uni@test.local', password: PW, firstName: 'Uni', lastName: 'T' } });
  const la = await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'uni@test.local', password: PW } });
  id = la.body.user.id; atok = la.body.token;
});
after(async () => { if (srv) await srv.stop(); });

const find = (list, name) => list.find(s => s.name === name);

test('athlète : exercice « unilatéral » sans marquage → G/D conservés, reps = G + D, marquage posé', async () => {
  const r = await api(srv.baseUrl, 'POST', '/api/sessions', { token: atok, body: { name: 'UNI ATHLETE', date: new Date().toISOString(), exercises: [
    { name: 'Tirage unilatéral banc milieu', muscle: 'DOS', sets: [{ weight: 52, repsL: 12, repsR: 11, reps: 0, done: true }] },
  ] } });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  const s = find((await api(srv.baseUrl, 'GET', '/api/sessions', { token: atok })).body, 'UNI ATHLETE');
  const ex = s.exercises[0];
  assert.equal(ex.unilateral, true);
  assert.deepEqual([ex.sets[0].repsL, ex.sets[0].repsR, ex.sets[0].reps], [12, 11, 23]);
});

test('coach : même règle sur une séance créée pour l\'athlète', async () => {
  const r = await api(srv.baseUrl, 'POST', `/api/coach/athletes/${id}/sessions`, { token: coach, body: { name: 'UNI COACH', date: new Date().toISOString(), exercises: [
    { name: 'Rowing unilatéral haltère', muscle: 'DOS', sets: [{ weight: 30, repsL: 12, repsR: 12 }] },
  ] } });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  const s = find((await api(srv.baseUrl, 'GET', '/api/sessions', { token: atok })).body, 'UNI COACH');
  const set = s.exercises[0].sets[0];
  assert.deepEqual([set.repsL, set.repsR, set.reps], [12, 12, 24]);
});

test('ancien format (total seulement) : le total est conservé, rien n\'est inventé', async () => {
  await api(srv.baseUrl, 'POST', '/api/sessions', { token: atok, body: { name: 'UNI TOTAL', date: new Date().toISOString(), exercises: [
    { name: 'Tirage unilatéral banc milieu', muscle: 'DOS', sets: [{ weight: 52, reps: 24, done: true }] },
  ] } });
  const s = find((await api(srv.baseUrl, 'GET', '/api/sessions', { token: atok })).body, 'UNI TOTAL');
  const set = s.exercises[0].sets[0];
  assert.deepEqual([set.repsL, set.repsR, set.reps], [0, 0, 24]);
});

test('exercice classique : inchangé (pas de G/D)', async () => {
  await api(srv.baseUrl, 'POST', '/api/sessions', { token: atok, body: { name: 'CLASSIC', date: new Date().toISOString(), exercises: [
    { name: 'Squat', muscle: 'JAMBES', sets: [{ weight: 100, repsL: 5, repsR: 5, reps: 8, done: true }] },
  ] } });
  const s = find((await api(srv.baseUrl, 'GET', '/api/sessions', { token: atok })).body, 'CLASSIC');
  assert.equal(s.exercises[0].unilateral, undefined);
  assert.equal(s.exercises[0].sets[0].repsL, undefined);
  assert.equal(s.exercises[0].sets[0].reps, 8);
});
