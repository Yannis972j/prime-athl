import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';

let srv, coach, ath, other;
const PW = 'longenough1';
before(async () => {
  srv = await startServer({});
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token: coach, body: { email: 'v1@test.local', password: PW, firstName: 'Vee', lastName: 'One' } });
  ath = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: 'v1@test.local', password: PW } })).body.token;
});
after(async () => { if (srv) await srv.stop(); });

test('le coach ajoute une vidéo, l\'athlète la reçoit (clé insensible à la casse, aux accents et à la posture)', async () => {
  const put = await api(srv.baseUrl, 'PUT', '/api/coach/exercise-videos', { token: coach, body: { name: 'Élévation latérale haltères', url: 'https://res.cloudinary.com/x/video/upload/a.mp4' } });
  assert.equal(put.status, 200);
  const g = await api(srv.baseUrl, 'GET', '/api/exercise-videos', { token: ath });
  assert.equal(g.status, 200);
  const key = Object.keys(g.body.videos)[0];
  assert.equal(key, 'elevation laterale halteres');
  assert.equal(g.body.videos[key].name, 'Élévation latérale haltères');
  // même clé avec une précision de posture → remplace, pas de doublon
  await api(srv.baseUrl, 'PUT', '/api/coach/exercise-videos', { token: coach, body: { name: 'ELEVATION LATERALE HALTERES (assis)', url: 'https://res.cloudinary.com/x/video/upload/b.mp4' } });
  const g2 = await api(srv.baseUrl, 'GET', '/api/exercise-videos', { token: ath });
  assert.equal(Object.keys(g2.body.videos).length, 1);
  assert.match(Object.values(g2.body.videos)[0].url, /b\.mp4$/);
});

test('validation : nom requis, URL https uniquement, réservé au coach', async () => {
  const bad = body => api(srv.baseUrl, 'PUT', '/api/coach/exercise-videos', { token: coach, body });
  assert.equal((await bad({ name: '', url: 'https://x.test/a.mp4' })).status, 400);
  assert.equal((await bad({ name: 'Squat', url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await bad({ name: 'Squat', url: 'http://x.test/a.mp4' })).status, 400);
  assert.equal((await api(srv.baseUrl, 'PUT', '/api/coach/exercise-videos', { token: ath, body: { name: 'Squat', url: 'https://x.test/a.mp4' } })).status, 403);
});

test('suppression', async () => {
  const d = await api(srv.baseUrl, 'DELETE', '/api/coach/exercise-videos?name=' + encodeURIComponent('Élévation latérale haltères'), { token: coach });
  assert.equal(d.status, 200);
  assert.deepEqual((await api(srv.baseUrl, 'GET', '/api/exercise-videos', { token: ath })).body.videos, {});
});

test('signature d\'envoi direct : 501 explicite sans Cloudinary, refusée aux athlètes', async () => {
  const r = await api(srv.baseUrl, 'GET', '/api/upload-signature', { token: coach });
  assert.equal(r.status, 501);
  assert.equal(r.body.error, 'cloudinary_not_configured');
  assert.equal((await api(srv.baseUrl, 'GET', '/api/upload-signature', { token: ath })).status, 403);
});

test('CSP : la lecture des vidéos Cloudinary et l\'envoi direct sont autorisés', async () => {
  const res = await fetch(srv.baseUrl + '/Muscu.html');
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /media-src[^;]*https:\/\/res\.cloudinary\.com/);
  assert.match(csp, /connect-src[^;]*https:\/\/api\.cloudinary\.com/);
});
