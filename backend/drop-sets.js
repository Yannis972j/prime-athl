// DROP SET (série dégressive) — regroupement des programmes DÉJÀ enregistrés.
// Avant la prise en charge du drop set, l'import Excel stockait « Élévation latérale — départ / — drop 1 / — drop 2 »
// comme 3 exercices séparés (avec leurs propres séries et repos). Ici on les recolle en UN exercice :
// { dropSet: true } dont `sets` liste à plat les paliers (dropStep 0 = départ, 1 = drop 1…), série après série.
// Idempotent : un exercice déjà regroupé (nom sans suffixe « départ / drop N ») n'est jamais retouché.

const STEP_RE = /^(.*?)\s*[—–\-:·]+\s*(d[ée]part|drop\s*(\d+)?)\b.*$/i;
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

function stepInfo(ex) {
  if (!ex || typeof ex.name !== 'string') return null;
  const m = ex.name.match(STEP_RE);
  if (!m) return null;
  const base = m[1].trim();
  if (!base) return null;
  return { base, key: norm(base), step: /^d[ée]part/i.test(m[2]) ? 0 : (parseInt(m[3]) || 1) };
}

function mergeGroup(group) {
  const first = group[0].ex, last = group[group.length - 1].ex;
  const n = Math.max(1, ...group.map(g => (g.ex.sets || []).length));
  const sets = [];
  for (let i = 0; i < n; i++) {
    group.forEach((g, k) => {
      const src = (g.ex.sets || [])[i] || (g.ex.sets || [])[0] || { weight: 0, reps: 0, done: false };
      sets.push({ ...src, dropStep: k });
    });
  }
  const reps = group.map(g => String(g.ex.repsStr || ''));
  return {
    ...first, name: group[0].base, style: 'CLASSIQUE', dropSet: true,
    weightStr: group.map(g => String(g.ex.weightStr || (g.ex.sets && g.ex.sets[0] ? g.ex.sets[0].weight : '') || '')).join(' → '),
    repsStr: reps.every(r => r === reps[0]) ? reps[0] : reps.join(' → '),
    rest: last.rest, restSeconds: last.restSeconds,
    sets,
  };
}

// Regroupe les paliers consécutifs d'une liste d'exercices. Renvoie { exercises, changed }.
export function regroupDropSets(exercises) {
  if (!Array.isArray(exercises)) return { exercises, changed: false };
  const out = [];
  let changed = false;
  for (let i = 0; i < exercises.length; i++) {
    const info = stepInfo(exercises[i]);
    if (!info || exercises[i].dropSet) { out.push(exercises[i]); continue; }
    const group = [{ ex: exercises[i], ...info }];
    let j = i + 1;
    while (j < exercises.length) {
      const nx = stepInfo(exercises[j]);
      if (!nx || exercises[j].dropSet || nx.key !== info.key || nx.step <= group[group.length - 1].step) break;
      group.push({ ex: exercises[j], ...nx });
      j++;
    }
    if (group.length < 2) { out.push(exercises[i]); continue; }
    out.push(mergeGroup(group));
    changed = true;
    i = j - 1;
  }
  return { exercises: out, changed };
}

// Programme : { feuille: { JOUR: { category, exercises: [...] } } }. Renvoie le nombre d'exercices regroupés.
export function regroupProgramData(data) {
  let n = 0;
  if (!data || typeof data !== 'object') return 0;
  for (const sheet of Object.values(data)) {
    if (!sheet || typeof sheet !== 'object') continue;
    for (const day of Object.values(sheet)) {
      if (!day || !Array.isArray(day.exercises)) continue;
      const before = day.exercises.length;
      const r = regroupDropSets(day.exercises);
      if (r.changed) { n += before - r.exercises.length; day.exercises = r.exercises; }
    }
  }
  return n;
}

// Tous les programmes déjà stockés (courants, programmés, archivés). Renvoie le nombre d'exercices regroupés.
export function migrateDropSets(DATA) {
  let n = 0;
  for (const p of Object.values(DATA.programs || {})) n += regroupProgramData(p && p.data);
  for (const p of Object.values(DATA.scheduledPrograms || {})) n += regroupProgramData(p && p.data);
  for (const list of Object.values(DATA.savedPrograms || {})) for (const p of (Array.isArray(list) ? list : [])) n += regroupProgramData(p && p.data);
  return n;
}
