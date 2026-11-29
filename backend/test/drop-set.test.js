// Drop set : le serveur conserve le rang de chaque palier (dropStep) et le drapeau dropSet, dans les séances de
// l'athlète et dans celles que le coach crée / corrige — sans quoi les paliers redeviennent des séries banales.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';

let srv, coach, ath, aid;
const PW = 'longenough1';
const drop = () => ({
  name: 'Élévation latérale haltères', muscle: 'EPAULES', dropSet: true, groupType: 'classic', restSeconds: 120,
  sets: [[10, 0], [7, 1], [5, 2], [10, 0], [7, 1], [5, 2]].map(([weight, dropStep]) => ({ weight, reps: 8, done: true, dropStep })),
});

before(async () => {
  srv = await startServer();
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'dt@test.local', password: PW, firstName: 'Dan', lastName: 'Drop' } });
  const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'dt@test.local', password: PW } })).body;
  ath = la.token; aid = la.user.id;
});
after(async () => { if (srv) await srv.stop(); });

test('séance de l\'athlète : dropSet et dropStep conservés', async () => {
  const r = await api(srv.baseUrl, 'POST', '/api/sessions', { token: ath, body: { name: 'JEUDI', exercises: [drop()], clientId: 'ds-1' } });
  assert.equal(r.status, 200);
  const s = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: ath })).body.find(x => x.id === r.body.id);
  assert.equal(s.exercises[0].dropSet, true);
  assert.deepEqual(s.exercises[0].sets.map(x => x.dropStep), [0, 1, 2, 0, 1, 2]);
  assert.deepEqual(s.exercises[0].sets.map(x => x.weight), [10, 7, 5, 10, 7, 5]);
});

test('séance du coach (création puis correction) : paliers conservés, exercice classique inchangé', async () => {
  const classic = { name: 'Curl', muscle: 'BICEPS', groupType: 'classic', sets: [{ weight: 20, reps: 10, done: true }] };
  const c = await api(srv.baseUrl, 'POST', `/api/coach/athletes/${aid}/sessions`, { token: coach, body: { name: 'JEUDI B', date: new Date().toISOString(), exercises: [drop(), classic] } });
  assert.equal(c.status, 200);
  const sid = c.body.session?.id || c.body.id;
  let s = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: ath })).body.find(x => x.id === sid);
  assert.deepEqual(s.exercises[0].sets.map(x => x.dropStep), [0, 1, 2, 0, 1, 2]);
  assert.equal(s.exercises[1].dropSet, undefined);
  assert.equal(s.exercises[1].sets[0].dropStep, undefined, 'pas de dropStep sur une série classique');
  // correction : on retire la 2e série (3 paliers) — les rangs restent cohérents
  const ex = JSON.parse(JSON.stringify(s.exercises)); ex[0].sets = ex[0].sets.slice(0, 3);
  const p = await api(srv.baseUrl, 'PATCH', `/api/coach/sessions/${sid}`, { token: coach, body: { exercises: ex, totalVolume: 0 } });
  assert.equal(p.status, 200);
  s = (await api(srv.baseUrl, 'GET', '/api/sessions', { token: ath })).body.find(x => x.id === sid);
  assert.deepEqual(s.exercises[0].sets.map(x => x.dropStep), [0, 1, 2]);
  assert.equal(s.exercises[0].dropSet, true);
});
