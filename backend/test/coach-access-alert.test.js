import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueCoachAccessAlerts, coachAccessAlertPayload } from '../access-reminders.js';

const NOW = Date.parse('2026-12-23T08:00:00Z');
const day = n => new Date(NOW + n * 86400000 - 3600000).toISOString(); // un peu avant « maintenant + n j » → ceil = n
const mk = (id, over) => ({ id, role: 'athlete', status: 'active', coachId: 'c1', accessExpiresAt: day(7), ...over });

test('alerte coach : paliers 7/3/1/0 uniquement, regroupée par coach', () => {
  const users = {
    a: mk('a', { accessExpiresAt: day(7) }), b: mk('b', { accessExpiresAt: day(3) }),
    c: mk('c', { accessExpiresAt: day(1) }), d: mk('d', { accessExpiresAt: day(0) }),
    e: mk('e', { accessExpiresAt: day(5) }), f: mk('f', { accessExpiresAt: null }),
    g: mk('g', { coachId: 'c2', accessExpiresAt: day(3) }),
  };
  const r = dueCoachAccessAlerts(users, NOW);
  assert.deepEqual(r.c1.map(x => x.userId).sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual(r.c2.map(x => x.userId), ['g']);
  assert.equal(r.c1.find(x => x.userId === 'd').palier, 0);
});

test('alerte coach : un seul envoi par palier et par date, repart après prolongation', () => {
  const u = mk('a', { accessExpiresAt: day(3) });
  assert.equal(Object.keys(dueCoachAccessAlerts({ a: u }, NOW)).length, 1);
  u.coachAccessAlerted = { 3: u.accessExpiresAt };
  assert.equal(Object.keys(dueCoachAccessAlerts({ a: u }, NOW)).length, 0);
  u.accessExpiresAt = day(7); // prolongé
  assert.equal(dueCoachAccessAlerts({ a: u }, NOW).c1[0].palier, 7);
});

test('alerte coach : ignore les athlètes inactifs, sans coach, et les coachs', () => {
  const users = { a: mk('a', { status: 'pending' }), b: mk('b', { coachId: null }), c: mk('c', { role: 'coach' }) };
  assert.deepEqual(dueCoachAccessAlerts(users, NOW), {});
});

test('payload coach : libellés', () => {
  const nameOf = id => ({ a: 'Léïna', b: 'Marc' })[id];
  const one = coachAccessAlertPayload([{ userId: 'a', palier: 0 }], nameOf);
  assert.equal(one.title, '⛔ Accès expiré');
  assert.match(one.body, /Léïna \(expiré\)/);
  const two = coachAccessAlertPayload([{ userId: 'a', palier: 1 }, { userId: 'b', palier: 7 }], nameOf);
  assert.match(two.title, /2 accès/);
  assert.match(two.body, /Léïna \(demain\), Marc \(J-7\)/);
});
