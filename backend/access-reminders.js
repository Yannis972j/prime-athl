// Rappels d'expiration d'accès (athlète) : J-3, J-2, J-1.
// Le coach voit dans son interface « Rappels automatiques à l'athlète à J-3, J-2 et J-1 » : jusqu'ici ils
// n'existaient que sous forme de pop-up à l'OUVERTURE de l'app — un athlète qui ne l'ouvre pas ne
// recevait rien. Ce module décide, de façon pure et testable, qui doit recevoir une notification push.

// Jours restants (arrondi au supérieur, comme le pop-up du front). null = pas d'expiration / exempté.
//
// L'« accès complet » (fullAccess) ne dispense PAS de la durée : il déverrouille les univers, la durée fixée
// par le coach (accessExpiresAt) s'applique toujours — avant, un athlète en accès complet affichait
// « 6 jours restants » mais n'était ni prévenu ni bloqué à la date de fin.
export function accessDaysLeft(u, now = Date.now()) {
  if (!u || u.role === 'coach' || !u.accessExpiresAt) return null;
  const t = new Date(u.accessExpiresAt).getTime();
  if (isNaN(t)) return null;
  return Math.ceil((t - now) / 86400000);
}

// Liste des rappels à envoyer maintenant : un par athlète actif dont il reste 1 à 3 jours, une seule
// fois par palier et par date d'expiration (u.accessReminded[palier] === accessExpiresAt → déjà fait ;
// si le coach prolonge l'accès, la date change et les paliers repartent à zéro).
export function dueAccessReminders(users, now = Date.now()) {
  const due = [];
  for (const u of Object.values(users || {})) {
    if (!u || u.role !== 'athlete' || u.status !== 'active') continue;
    const d = accessDaysLeft(u, now);
    if (d == null || d < 1 || d > 3) continue;
    if (u.accessReminded && u.accessReminded[d] === u.accessExpiresAt) continue;
    due.push({ userId: u.id, palier: d, expiresAt: u.accessExpiresAt });
  }
  return due;
}

export function accessReminderPayload(palier, coachName) {
  const when = palier <= 1 ? 'dans moins de 24 h' : `dans ${palier} jours`;
  return {
    title: `⏳ Ton accès se termine ${when}`,
    body: `${coachName || 'Ton coach'} peut le prolonger : écris-lui avant la fin pour ne pas être bloqué.`,
    url: '/Muscu.html',
  };
}

// ── Alerte COACH : un athlète arrive en fin d'accès ─────────────────────────────────────────────
// Paliers : J-7, J-3, J-1 et jour de l'expiration (0 = échue depuis moins de 24 h). Un envoi par palier
// et par date d'expiration (u.coachAccessAlerted[palier] === accessExpiresAt) ; une prolongation change
// la date → les paliers repartent. Regroupé par coach (une seule notification par coach et par jour).
export const COACH_ALERT_PALIERS = [7, 3, 1, 0];
export function dueCoachAccessAlerts(users, now = Date.now()) {
  const byCoach = {};
  for (const u of Object.values(users || {})) {
    if (!u || u.role !== 'athlete' || u.status !== 'active' || !u.coachId) continue;
    const raw = accessDaysLeft(u, now);
    const d = raw == null ? null : raw + 0; // +0 : Math.ceil(-0.3) vaut -0
    if (d == null || !COACH_ALERT_PALIERS.includes(d)) continue;
    // palier le plus proche déjà atteint : si un palier plus lointain n'a pas été envoyé (app éteinte), on ne rattrape pas.
    if (u.coachAccessAlerted && u.coachAccessAlerted[d] === u.accessExpiresAt) continue;
    (byCoach[u.coachId] = byCoach[u.coachId] || []).push({ userId: u.id, palier: d, expiresAt: u.accessExpiresAt });
  }
  return byCoach;
}

export function coachAccessAlertPayload(items, nameOf) {
  const label = it => {
    const n = nameOf(it.userId) || 'Un athlète';
    return it.palier === 0 ? `${n} (expiré)` : it.palier === 1 ? `${n} (demain)` : `${n} (J-${it.palier})`;
  };
  const list = items.map(label);
  const expired = items.some(it => it.palier === 0);
  const title = items.length === 1
    ? (expired ? '⛔ Accès expiré' : '⏳ Accès bientôt expiré')
    : `⏳ ${items.length} accès arrivent à expiration`;
  return { title, body: `${list.join(', ')} — prolonge l'accès pour éviter qu'il soit bloqué.`, url: '/Muscu.html' };
}

// Fenêtre d'accès écoulée ? Jamais pour un coach / le coach principal, jamais sans date (= illimité).
export function isAccessExpiredFor(u, now = Date.now(), mainCoachEmail = '') {
  if (!u) return false;
  if (u.role === 'coach' || (mainCoachEmail && u.email === mainCoachEmail)) return false;
  if (!u.accessExpiresAt) return false;
  const t = new Date(u.accessExpiresAt).getTime();
  return !isNaN(t) && t <= now;
}
