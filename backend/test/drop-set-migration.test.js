// Programmes importés AVANT la prise en charge du drop set : « départ / drop 1 / drop 2 » stockés en 3 exercices.
// Ils sont regroupés en UN exercice (au démarrage du serveur et à chaque import), sans toucher au reste.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { regroupDropSets, regroupProgramData, migrateDropSets } from '../drop-sets.js';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';

const step = (name, w, rest) => ({ id: name, name, muscle: 'EPAULES', style: 'DROP SET', weightStr: String(w), repsStr: '8', rest: "0'", restSeconds: rest,
  sets: [1, 2].map(() => ({ weight: w, reps: 0, done: false, target: 8, targetStr: '8' })) });
const old = () => [
  { id: 'a', name: 'Rowing menton', muscle: 'EPAULES', style: 'CLASSIQUE', weightStr: '10', repsStr: '15-20', restSeconds: 90, sets: [{ weight: 10, reps: 0, done: false }] },
  step('Élévation latérale haltères — départ', 10, 0),
  step('Élévation latérale haltères — drop 1', 7, 0),
  step('Élévation latérale haltères — drop 2', 5, 120),
  { id: 'b', name: 'Extension triceps nuque', muscle: 'TRICEPS', style: 'CLASSIQUE', weightStr: '30', repsStr: '15-20', restSeconds: 60, sets: [{ weight: 30, reps: 0, done: false }] },
];

test('3 exercices « départ / drop 1 / drop 2 » → 1 exercice, 2 séries × 3 paliers, repos du dernier', () => {
  const { exercises, changed } = regroupDropSets(old());
  assert.equal(changed, true);
  assert.deepEqual(exercises.map(e => e.name), ['Rowing menton', 'Élévation latérale haltères', 'Extension triceps nuque']);
  const d = exercises[1];
  assert.equal(d.dropSet, true);
  assert.deepEqual(d.sets.map(s => s.dropStep), [0, 1, 2, 0, 1, 2]);
  assert.deepEqual(d.sets.map(s => s.weight), [10, 7, 5, 10, 7, 5]);
  assert.equal(d.weightStr, '10 → 7 → 5');
  assert.equal(d.repsStr, '8');
  assert.equal(d.restSeconds, 120);
  assert.equal(d.style, 'CLASSIQUE');
  assert.equal(exercises[0].dropSet, undefined);
});

test('idempotent, et un seul palier ou des noms sans lien ne sont pas regroupés', () => {
  const once = regroupDropSets(old()).exercises;
  assert.equal(regroupDropSets(once).changed, false);
  const seul = [step('Curl — départ', 10, 90)];
  assert.equal(regroupDropSets(seul).changed, false);
  const mix = [step('Curl — départ', 10, 0), step('Extension — drop 1', 7, 90)];
  assert.equal(regroupDropSets(mix).changed, false, 'exercices différents');
});

test('migration de tous les programmes stockés (courant, programmé, archivé)', () => {
  const prog = () => ({ data: { 'Feuille 1': { JEUDI: { category: 'ÉPAULES B', exercises: old() } } } });
  const DATA = { programs: { u1: prog() }, scheduledPrograms: { u1: prog() }, savedPrograms: { u1: [prog()] } };
  assert.equal(migrateDropSets(DATA), 6, '2 exercices en moins × 3 programmes');
  assert.equal(DATA.programs.u1.data['Feuille 1'].JEUDI.exercises.length, 3);
  assert.equal(migrateDropSets(DATA), 0, 'déjà fait');
});

test('serveur : un import au format ancien est regroupé à l\'enregistrement', async () => {
  const srv = await startServer();
  try {
    const coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
    await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'mg@test.local', password: 'longenough1', firstName: 'Mia', lastName: 'Migre' } });
    const la = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'mg@test.local', password: 'longenough1' } })).body;
    const put = await api(srv.baseUrl, 'PUT', `/api/coach/program/${la.user.id}`, { token: coach, body: { data: { 'Feuille 1': { JEUDI: { category: 'X', exercises: old() } } }, fileName: 'p.xlsx' } });
    assert.equal(put.status, 200);
    const g = await api(srv.baseUrl, 'GET', '/api/program', { token: la.token });
    const ex = g.body.data['Feuille 1'].JEUDI.exercises;
    assert.equal(ex.length, 3);
    assert.deepEqual(ex[1].sets.map(s => s.dropStep), [0, 1, 2, 0, 1, 2]);
  } finally { await srv.stop(); }
});
