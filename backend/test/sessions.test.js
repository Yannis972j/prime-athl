// Garantit que les sauvegardes de séance après validation sont opérationnelles :
// - une séance validée (POST /api/sessions) est bien persistée et relisible ;
// - la fourchette de reps cible (repsStr) est CONSERVÉE côté serveur (sert à la détection de
//   surcharge progressive) — régression : le sanitizer la strippait ;
// - une édition (PATCH /api/sessions/:id) conserve aussi la fourchette et met à jour la séance.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, MAIN_COACH_EMAIL, MAIN_COACH_PASSWORD } from './helpers/server.js';
import fs from 'node:fs';

let srv, token;
before(async () => {
  srv = await startServer();
  const login = await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } });
  token = login.body.token;
});
after(async () => { if (srv) await srv.stop(); });

const sessionBody = () => ({
  name: 'BAS DU CORPS 1',
  date: new Date().toISOString(),
  totalVolume: 90 * 12 + 90 * 12, // 2 séries de 90kg × 12
  rpe: 8,
  duration: 60,
  exercises: [{
    name: 'Hip Thrust', muscle: 'Fessiers', repsStr: '10-12',
    sets: [
      { weight: 90, reps: 12, done: true },
      { weight: 90, reps: 12, done: true },
    ],
  }],
});

test('une séance validée est persistée et relisible', async () => {
  const post = await api(srv.baseUrl, 'POST', '/api/sessions', { token, body: sessionBody() });
  assert.equal(post.status, 200, 'POST /api/sessions doit répondre 200');

  const get = await api(srv.baseUrl, 'GET', '/api/sessions', { token });
  assert.equal(get.status, 200);
  const sess = (get.body || []).find(s => s.name === 'BAS DU CORPS 1');
  assert.ok(sess, 'la séance validée doit être relisible');
  assert.equal(sess.totalVolume, 2160, 'le volume total doit être conservé');
  assert.equal(sess.rpe, 8, 'le RPE doit être conservé');
  assert.equal(sess.exercises.length, 1);
  assert.equal(sess.exercises[0].sets.length, 2, 'les 2 séries validées doivent être conservées');
  assert.equal(sess.exercises[0].sets[0].done, true, 'les séries validées portent done:true');
});

test('la fourchette de reps (repsStr) est conservée à la sauvegarde', async () => {
  await api(srv.baseUrl, 'POST', '/api/sessions', { token, body: sessionBody() });
  const get = await api(srv.baseUrl, 'GET', '/api/sessions', { token });
  const sess = (get.body || []).find(s => s.name === 'BAS DU CORPS 1');
  assert.ok(sess, 'séance présente');
  assert.equal(sess.exercises[0].repsStr, '10-12', 'la fourchette de reps doit survivre au sanitizer serveur');
});

// Régression : le drapeau `deload` était persisté mais ABSENT du sérialiseur de GET /api/sessions,
// donc l'historique relu croyait à une semaine normale et affichait une alerte de recul au lieu du
// bandeau neutre de décharge. Il doit faire l'aller-retour.
test('le drapeau deload survit à l\'aller-retour serveur', async () => {
  await api(srv.baseUrl, 'POST', '/api/sessions', { token, body: { ...sessionBody(), name: 'DELOAD ROUNDTRIP', deload: true } });
  const get = await api(srv.baseUrl, 'GET', '/api/sessions', { token });
  const sess = (get.body || []).find(s => s.name === 'DELOAD ROUNDTRIP');
  assert.ok(sess, 'séance de décharge présente');
  assert.equal(sess.deload, true, 'GET /api/sessions doit renvoyer deload:true (sinon le récap la traite comme une semaine normale)');
});

test('une séance normale ne porte pas deload à la relecture', async () => {
  await api(srv.baseUrl, 'POST', '/api/sessions', { token, body: { ...sessionBody(), name: 'NORMALE ROUNDTRIP' } });
  const get = await api(srv.baseUrl, 'GET', '/api/sessions', { token });
  const sess = (get.body || []).find(s => s.name === 'NORMALE ROUNDTRIP');
  assert.ok(sess, 'séance présente');
  assert.equal(sess.deload, false, 'une séance non-décharge doit revenir deload:false');
});

test('éditer une séance validée conserve la fourchette et met à jour la séance', async () => {
  const s2 = await startServer();
  try {
    const login = await api(s2.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } });
    const tk = login.body.token;
    await api(s2.baseUrl, 'POST', '/api/sessions', { token: tk, body: sessionBody() });
    let list = await api(s2.baseUrl, 'GET', '/api/sessions', { token: tk });
    const id = list.body[0].id;

    // Correction : on ajoute une 3e série (comme "ajouter une série oubliée").
    const patch = await api(s2.baseUrl, 'PATCH', `/api/sessions/${id}`, { token: tk, body: {
      exercises: [{
        name: 'Hip Thrust', muscle: 'Fessiers', repsStr: '10-12',
        sets: [
          { weight: 90, reps: 12, done: true },
          { weight: 90, reps: 12, done: true },
          { weight: 90, reps: 10, done: true },
        ],
      }],
      totalVolume: 90 * (12 + 12 + 10),
    }});
    assert.equal(patch.status, 200, 'PATCH doit répondre 200');

    list = await api(s2.baseUrl, 'GET', '/api/sessions', { token: tk });
    const sess = list.body.find(s => s.id === id);
    assert.equal(sess.exercises[0].sets.length, 3, 'la série ajoutée doit être persistée');
    assert.equal(sess.exercises[0].repsStr, '10-12', 'la fourchette doit survivre à l\'édition');
    assert.equal(sess.totalVolume, 3060, 'le volume doit être recalculé/conservé');
  } finally {
    await s2.stop();
  }
});

// Fusion feedback + charges montées : quand le coach valide une montée puis laisse un feedback sur
// la même séance, le pop-up feedback livre le texte ET le récap des charges (ancien → nouveau).
// L'ancien mécanisme coach-note séparé a été retiré.
test('le feedback pop-up embarque les charges montées sur la séance', async () => {
  const s = await startServer();
  try {
    const cl = await api(s.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } });
    const coachToken = cl.body.token;
    const created = await api(s.baseUrl, 'POST', '/api/coach/create-athlete', { token: coachToken, body: { email: 'fusion-athlete@test.local', password: 'longenough1' } });
    const athleteId = created.body?.athlete?.id || created.body?.id || created.body?.user?.id;
    assert.ok(athleteId, 'athlète créé');
    const al = await api(s.baseUrl, 'POST', '/api/auth/login', { body: { email: 'fusion-athlete@test.local', password: 'longenough1' } });
    const athleteToken = al.body.token;

    // L'athlète enregistre une séance.
    await api(s.baseUrl, 'POST', '/api/sessions', { token: athleteToken, body: { ...sessionBody(), name: 'HAUT DU CORPS : DOS' } });
    const list = await api(s.baseUrl, 'GET', '/api/sessions', { token: athleteToken });
    const sid = list.body[0].id;

    // Le coach monte le tirage — /overload stocke overloadUpdates sur la séance.
    const ov = await api(s.baseUrl, 'POST', `/api/coach/athletes/${athleteId}/overload`, { token: coachToken, body: {
      sessionId: sid,
      sessionName: 'HAUT DU CORPS : DOS',
      updates: [{ name: 'Tirage vertical', weight: 42.5, from: 40 }],
    }});
    assert.equal(ov.status, 200, 'overload sans note doit répondre 200');

    // Puis il laisse un feedback sur la même séance.
    const fb = await api(s.baseUrl, 'POST', `/api/coach/sessions/${sid}/feedback`, { token: coachToken, body: { feedback: 'Beau boulot, on monte le tirage cette semaine.' } });
    assert.equal(fb.status, 200);

    // Le pop-up feedback livre le texte ET les charges — plus besoin de deux pop-ups distincts.
    const prog = await api(s.baseUrl, 'GET', '/api/program', { token: athleteToken });
    assert.ok(prog.body.pendingCoachFeedback, 'feedback en attente livré');
    assert.equal(prog.body.pendingCoachFeedback.feedback, 'Beau boulot, on monte le tirage cette semaine.');
    assert.ok(Array.isArray(prog.body.pendingCoachFeedback.updates), 'updates présent dans le pop-up feedback');
    assert.equal(prog.body.pendingCoachFeedback.updates[0].from, 40, 'ancienne charge présente');
    assert.equal(prog.body.pendingCoachFeedback.updates[0].to, 42.5, 'nouvelle charge présente');

    // L'ancien coachNote et son endpoint /ack ne sont plus servis.
    assert.equal(prog.body.coachNote, undefined, 'ancien coachNote retiré du payload');
    const oldAck = await api(s.baseUrl, 'POST', '/api/my-coach-note/ack', { token: athleteToken });
    assert.equal(oldAck.status, 404, 'ancien endpoint /api/my-coach-note/ack retiré');
  } finally {
    await s.stop();
  }
});

// Feedback coach : quand le coach envoie un feedback sur une séance de l'athlète, il doit être
// livré comme pop-up en attente via /api/program (pendingCoachFeedback), avec le texte et la
// séance ciblée. L'ack l'efface (mais le feedback lui-même reste sur la séance).
test('le feedback coach est livré comme pop-up puis acquitté', async () => {
  const s = await startServer();
  try {
    const cl = await api(s.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } });
    const coachToken = cl.body.token;
    const created = await api(s.baseUrl, 'POST', '/api/coach/create-athlete', { token: coachToken, body: { email: 'feedback-athlete@test.local', password: 'longenough1' } });
    const athleteId = created.body?.athlete?.id || created.body?.id || created.body?.user?.id;
    assert.ok(athleteId, 'athlète créé');
    const al = await api(s.baseUrl, 'POST', '/api/auth/login', { body: { email: 'feedback-athlete@test.local', password: 'longenough1' } });
    const athleteToken = al.body.token;

    // L'athlète enregistre une séance.
    await api(s.baseUrl, 'POST', '/api/sessions', { token: athleteToken, body: { ...sessionBody(), name: 'LEGS FESSIERS' } });
    const list = await api(s.baseUrl, 'GET', '/api/sessions', { token: athleteToken });
    const sid = list.body[0].id;

    // Le coach envoie un feedback dessus.
    const fb = await api(s.baseUrl, 'POST', `/api/coach/sessions/${sid}/feedback`, { token: coachToken, body: { feedback: 'Beau boulot sur les hip thrust, garde la contraction en haut.' } });
    assert.equal(fb.status, 200);

    // L'athlète reçoit le pop-up en attente via /api/program.
    const prog = await api(s.baseUrl, 'GET', '/api/program', { token: athleteToken });
    assert.ok(prog.body.pendingCoachFeedback, 'feedback en attente livré');
    assert.equal(prog.body.pendingCoachFeedback.sessionId, sid);
    assert.equal(prog.body.pendingCoachFeedback.feedback, 'Beau boulot sur les hip thrust, garde la contraction en haut.');
    assert.equal(prog.body.pendingCoachFeedback.sessionName, 'LEGS FESSIERS');

    // Le feedback est aussi sur la séance dans l'historique.
    const list2 = await api(s.baseUrl, 'GET', '/api/sessions', { token: athleteToken });
    const sess = list2.body.find(x => x.id === sid);
    assert.equal(sess.coachFeedback, 'Beau boulot sur les hip thrust, garde la contraction en haut.');

    // L'athlète acquitte le pop-up → il disparaît, mais le feedback reste dans la séance.
    const ack = await api(s.baseUrl, 'POST', '/api/my-coach-feedback/ack', { token: athleteToken });
    assert.equal(ack.status, 200);
    const prog2 = await api(s.baseUrl, 'GET', '/api/program', { token: athleteToken });
    assert.equal(prog2.body.pendingCoachFeedback, null, 'après ack, plus de pop-up en attente');
    const list3 = await api(s.baseUrl, 'GET', '/api/sessions', { token: athleteToken });
    const sess2 = list3.body.find(x => x.id === sid);
    assert.equal(sess2.coachFeedback, 'Beau boulot sur les hip thrust, garde la contraction en haut.', 'le feedback reste dans la séance');
  } finally {
    await s.stop();
  }
});

test('coach : la liste des athlètes expose les feuilles/séances de la bibliothèque (nom du programme affiché même hors calendrier)', async () => {
  const login = await api(srv.baseUrl, 'POST', '/api/auth/login', { body: { email: MAIN_COACH_EMAIL, password: MAIN_COACH_PASSWORD } });
  const token = login.body.token;
  await api(srv.baseUrl, 'POST', '/api/coach/create-athlete', { token, body: { email: 'libname@test.local', password: 'longenough1' } });
  const list0 = await api(srv.baseUrl, 'GET', '/api/coach/athletes?limit=100', { token });
  const a = list0.body.athletes.find(x => x.email === 'libname@test.local');
  assert.deepEqual(a.libraryNames, []);
  assert.equal(a.librarySessions, 0);
  await api(srv.baseUrl, 'PUT', `/api/coach/session-library/${a.id}`, { token, body: { sessions: [
    { id: 'a', name: 'LUNDI', sheetName: 'PROGRAMME LAURA 3', exercises: [] },
    { id: 'b', name: 'MARDI', sheetName: 'PROGRAMME LAURA 3', exercises: [] },
  ] } });
  const list1 = await api(srv.baseUrl, 'GET', '/api/coach/athletes?limit=100', { token });
  const b = list1.body.athletes.find(x => x.email === 'libname@test.local');
  assert.deepEqual(b.libraryNames, ['PROGRAMME LAURA 3']);
  assert.equal(b.librarySessions, 2);
});


test('idempotence : deux POST /api/sessions avec le même clientId ne créent qu\'UNE séance (anti-doublon resync/retry)', async () => {
  const body = { clientId: 'cid-xyz-1', name: 'LEGS', date: new Date().toISOString(), totalVolume: 100, exercises: [{ name: 'Squat', sets: [{ weight: 100, reps: 5, done: true }] }] };
  const r1 = await api(srv.baseUrl, 'POST', '/api/sessions', { token, body });
  const r2 = await api(srv.baseUrl, 'POST', '/api/sessions', { token, body });
  assert.equal(r1.status, 200);
  assert.equal(r2.body.id, r1.body.id, 'même id renvoyé');
  assert.equal(r2.body.duplicate, true);
  const list = (await api(srv.baseUrl, 'GET', '/api/sessions', { token })).body;
  assert.equal(list.filter(s => s.id === r1.body.id).length, 1);
  // Sans clientId : comportement inchangé (deux POST = deux séances distinctes)
  const nb = { name: 'PULL', date: new Date().toISOString(), totalVolume: 50, exercises: [{ name: 'Row', sets: [{ weight: 60, reps: 8, done: true }] }] };
  const a = await api(srv.baseUrl, 'POST', '/api/sessions', { token, body: nb });
  const b = await api(srv.baseUrl, 'POST', '/api/sessions', { token, body: nb });
  assert.notEqual(a.body.id, b.body.id);
});

// Choix de Yannis (2026-12-03) : « Appliquer » sur la montée de charge n'envoie PLUS de notification
// push à l'élève. Il est prévenu une seule fois, par la notification du feedback, dont le pop-up
// affiche le récap des charges (couvert par le test « overload + feedback » ci-dessus).
test('la montée de charge (/overload) n\'envoie aucune notification push, le feedback oui', () => {
  const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const route = (start) => {
    const i = src.indexOf(start);
    assert.ok(i > 0, 'route trouvée : ' + start);
    return src.slice(i, src.indexOf('\n});\n', i));
  };
  const overload = route("app.post('/api/coach/athletes/:athleteId/overload'");
  assert.ok(!/pushToUser|sendPush/.test(overload), 'aucun push dans /overload');
  assert.match(overload, /emit\('program-updated'/, 'la mise à jour en direct du programme reste');
  const feedback = route("app.post('/api/coach/sessions/:sessionId/feedback'");
  assert.match(feedback, /pushToUser\(s\.userId/, 'le feedback garde sa notification');
});
