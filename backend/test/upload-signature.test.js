import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';

let srv, coach;
before(async () => {
  srv = await startServer({ CLOUDINARY_URL: 'cloudinary://123456:topsecret@democloud' });
  coach = (await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } })).body.token;
});
after(async () => { if (srv) await srv.stop(); });

test('signature Cloudinary valide, sans jamais exposer le secret', async () => {
  const r = await api(srv.baseUrl, 'GET', '/api/upload-signature', { token: coach });
  assert.equal(r.status, 200);
  const { cloudName, apiKey, timestamp, folder, signature } = r.body;
  assert.equal(cloudName, 'democloud'); assert.equal(apiKey, '123456'); assert.equal(folder, 'prime-athl');
  const expected = crypto.createHash('sha1').update(`folder=${folder}&timestamp=${timestamp}topsecret`).digest('hex');
  assert.equal(signature, expected);
  assert.ok(!JSON.stringify(r.body).includes('topsecret'));
});
