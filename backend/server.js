// Prime Athl backend — Express + JSON file storage + Socket.IO
// Pure-JS, zero native deps. Run: npm install && npm start
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import path from 'path';
import http from 'http';
import fs from 'fs';
import crypto from 'crypto';
import cookieParser from 'cookie-parser';
import cookie from 'cookie';
import helmet from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { fileURLToPath } from 'url';
import { Server as SocketIOServer } from 'socket.io';
import webpush from 'web-push';
import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import XLSX from 'xlsx';
import { dueAccessReminders, accessReminderPayload, isAccessExpiredFor, dueCoachAccessAlerts, coachAccessAlertPayload } from './access-reminders.js';
import { zonedParts, shouldSendMotivation, MOTIVATION_TZ, MOTIVATION_HOUR } from './motivation.js';
import { feedbackStats, pendingFeedbackSessions } from './athlete-activity.js';
import { universeOverride, applyUniverseChange, cleanUniverseAccess } from './universe-access.js';
import { validCatalogPriceCents } from './catalog-price.js';
import { applyMove, cancelMove } from './schedule-moves.js';
import { toValidDateMs, sessionDateISO, strictSessionDate, entryDateMs, validWeightKg, repairStoredDates } from './dates.js';
import { regroupProgramData, migrateDropSets } from './drop-sets.js';
import { sanitizePhrases, seedSwimPhrases } from './personal-mindset.js';
import { shouldSendActivityNotif, activitySummary, tomorrowPlan, pickDailyMessage, postSessionSendAt, weeklyCadence, toneLimits, pickPostSessionMessage, POST_SESSION_CATCHUP_MS, eligibleForActivityNotifs, wantsEveningNudge } from './daily-activity.js';
import { createDraftService } from './feedback-draft.js';
import { pgEnabled, pgInit, pgLoad, pgSave, pgBackup, pgListBackups, pgGetBackup, pgRotateBackups } from './db.js';
let Stripe; try { Stripe = (await import('stripe')).default; } catch(e) { console.warn('[stripe] package not available:', e.message); }

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const PORT             = process.env.PORT       || 3001;
const NODE_ENV         = process.env.NODE_ENV   || 'development';
const IS_PROD          = NODE_ENV === 'production';
// JWT_SECRET : obligatoire en prod, sinon on refuse de démarrer (sécurité)
if (IS_PROD && !process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET env var required in production');
  process.exit(1);
}
const JWT_SECRET       = process.env.JWT_SECRET || 'dev-secret-' + Math.random().toString(36).slice(2);
// Origines autorisées pour CORS (séparées par virgule). Wildcard si non défini (dev uniquement).
const PUBLIC_URL       = process.env.PUBLIC_URL || 'https://prime-athl.onrender.com';
let CORS_ORIGINS       = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
if (IS_PROD && CORS_ORIGINS.length === 0) {
  // Pas de CORS_ORIGINS explicite en prod : on se limite à PUBLIC_URL plutôt que d'autoriser
  // n'importe quelle origine (le middleware cors ci-dessous traiterait sinon CORS_ORIGINS.length===0
  // comme "wildcard", ce qui n'est censé arriver qu'en dev).
  CORS_ORIGINS = [PUBLIC_URL];
  console.warn(`[config] CORS_ORIGINS non défini en production — restreint par défaut à ${PUBLIC_URL}. Définis CORS_ORIGINS (séparées par virgule) si d'autres domaines doivent appeler l'API.`);
}
if (IS_PROD && !PUBLIC_URL.startsWith('https://')) {
  console.error('[config] FATAL: PUBLIC_URL doit commencer par https:// en production — les liens emails seront cassés.');
  process.exit(1);
}
if (!IS_PROD && !PUBLIC_URL.startsWith('http')) {
  console.warn('[config] WARNING: PUBLIC_URL invalide — les liens emails ne fonctionneront pas.');
}

// ── Validation des variables d'environnement optionnelles ───────────────────
// Ces features sont désactivées silencieusement si les vars manquent.
// On log un avertissement clair au boot pour éviter les surprises.
if (!process.env.ANTHROPIC_API_KEY) {
  console.warn('[config] ANTHROPIC_API_KEY non défini — génération IA désactivée (/api/ai/*)');
}
if (!process.env.CLOUDINARY_URL) {
  console.warn('[config] CLOUDINARY_URL non défini — upload photos limité à 500KB (base64 fallback)');
}
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  console.warn('[config] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY non définis — notifications push désactivées');
}
if (!process.env.RESEND_API_KEY) {
  console.warn('[config] RESEND_API_KEY non défini — envoi d\'emails désactivé (reset password, vérification)');
}
const RESEND_API_KEY   = process.env.RESEND_API_KEY || '';
const RESEND_FROM      = process.env.RESEND_FROM || 'Prime Athl <onboarding@resend.dev>';
if (RESEND_API_KEY && /onboarding@resend\.dev/i.test(RESEND_FROM)) {
  console.warn('[config] RESEND_FROM utilise le domaine sandbox "onboarding@resend.dev" : Resend refuse alors l\'envoi vers toute adresse autre que celle du compte Resend (les athlètes ne recevront ni email de réinitialisation de mot de passe, ni notification). Vérifie un domaine sur resend.com/domains puis configure RESEND_FROM avec une adresse de ce domaine.');
}
// Cloudinary — stockage photos. Env var: CLOUDINARY_URL (copie depuis dashboard Cloudinary)
if (process.env.CLOUDINARY_URL) {
  cloudinary.config({ cloudinary_url: process.env.CLOUDINARY_URL });
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
// Liste blanche déclarée ici (pas au niveau de la route /api/upload) pour pouvoir l'utiliser dans
// le fileFilter ci-dessous : rejeter un mauvais type de fichier PENDANT le stream multer, avant
// que le fichier entier ait été buffériser en mémoire — plutôt qu'après coup dans le handler.
const ALLOWED_UPLOAD_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo'];
const VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo']);
// 200 Mo entièrement bufférisés en RAM (memoryStorage) par upload, sans aucune limite de
// concurrence, était un vecteur de crash mémoire (OOM) trivial sur l'offre Render gratuite
// (512 Mo de RAM, DATA déjà chargée en mémoire en plus). 50 Mo laisse largement la place à
// quelques minutes de vidéo mobile compressée (le cas d'usage réel : vidéos de suivi de
// progression) tout en réduisant nettement l'exposition.
const uploadMedia = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_UPLOAD_MIMES.includes(file.mimetype)),
});

// Documents partageables (PowerPoint / PDF / Word) attachés au plan nutrition d'un athlète —
// visionnés dans l'app via un <iframe> (rendu natif pour le PDF, visionneuse Office en ligne
// pour ppt/pptx/doc/docx). 20 Mo couvre largement un support de coaching avec quelques images.
const ALLOWED_DOC_MIMES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'application/vnd.ms-powerpoint', // .ppt
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/msword', // .doc
];
const uploadDoc = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_DOC_MIMES.includes(file.mimetype)),
});

// VAPID keys pour Web Push. Génère-les une fois avec: node -e "const wp=await import('web-push'); console.log(JSON.stringify(wp.generateVAPIDKeys()))"
// Puis mets VAPID_PUBLIC_KEY et VAPID_PRIVATE_KEY en env vars sur Render.
const MAIN_COACH_EMAIL = (process.env.MAIN_COACH_EMAIL || 'yannisgym972@gmail.com').toLowerCase();

// ── Stripe ───────────────────────────────────────────
const STRIPE_SECRET_KEY      = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET  = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_PRICE_EXPLORER          = process.env.STRIPE_PRICE_EXPLORER || '';          // 4,99€/mois
const STRIPE_PRICE_IA                = process.env.STRIPE_PRICE_IA || '';                // 14,99€/mois
const STRIPE_PRICE_COACHING          = process.env.STRIPE_PRICE_COACHING || '';          // 150€/mois  (Coaching Online)
const STRIPE_PRICE_COACHING_COMPLET  = process.env.STRIPE_PRICE_COACHING_COMPLET || '';  // 249€/mois  (Coaching Complet)
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY, { apiVersion: '2024-06-20' }) : null;
if (!STRIPE_SECRET_KEY) {
  console.warn('[config] STRIPE_SECRET_KEY non défini — paiements désactivés (abonnements ET achat de programmes), /api/stripe/* et /api/training-programs/:id/purchase renverront stripe_not_configured');
}

// Mapping price_id → plan slug
const PRICE_TO_PLAN = {};
if (STRIPE_PRICE_EXPLORER)         PRICE_TO_PLAN[STRIPE_PRICE_EXPLORER]         = 'explorer';
if (STRIPE_PRICE_IA)               PRICE_TO_PLAN[STRIPE_PRICE_IA]               = 'ia';
if (STRIPE_PRICE_COACHING)         PRICE_TO_PLAN[STRIPE_PRICE_COACHING]         = 'coaching';
if (STRIPE_PRICE_COACHING_COMPLET) PRICE_TO_PLAN[STRIPE_PRICE_COACHING_COMPLET] = 'coaching_complet';

// Accès par plan (cascade) : coaching/coaching_complet > ia > explorer
const PLAN_UNIVERSES = {
  explorer:          ['explorer'],
  ia:                ['explorer', 'ia'],
  coaching:          ['explorer', 'ia', 'coach'],
  coaching_complet:  ['explorer', 'ia', 'coach'],
};

// Prénom affiché pour un coach (feedbacks, notifs). Coach principal sans prénom → « Yannis » ;
// autre coach sans prénom → « Ton coach » (T majuscule : c'est en début de libellé).
function coachDisplayName(c) {
  const fn = typeof c?.firstName === 'string' ? c.firstName.trim() : '';
  if (fn) return fn;
  if (c && (c.isMainCoach || c.email === MAIN_COACH_EMAIL)) return 'Yannis';
  return 'Ton coach';
}

function userHasAccess(u, universe) {
  if (!u) return false;
  if (u.email === MAIN_COACH_EMAIL) return true;
  if (u.role === 'coach') return true;
  // Choix explicite du coach (case cochée / décochée) : prioritaire sur tout le reste.
  const ov = universeOverride(u, universe);
  if (ov !== undefined) return ov;
  if (universe === 'programmes') return true; // Catalogue : ouvert à tous sauf décision contraire du coach
  if (u.fullAccess) return true;
  if (u.stripeStatus === 'active' && u.stripePlan) {
    return (PLAN_UNIVERSES[u.stripePlan] || []).includes(universe);
  }
  return false;
}

// Accès à durée limitée fixé par le coach (accessExpiresAt). Renvoie true quand la fenêtre
// d'accès de l'athlète est écoulée → l'app le bloque (écran « contacte ton coach »).
// Jamais pour un coach / le coach principal, et jamais quand aucune date n'est posée (= illimité).
// L'accès complet (fullAccess) ne dispense PAS de la durée (cf. access-reminders.js).
function isAccessExpired(u) {
  return isAccessExpiredFor(u, Date.now(), MAIN_COACH_EMAIL);
}
// Middleware : refuse l'écriture quand l'accès de l'athlète est expiré (défense côté serveur,
// en plus du blocage UI). L'athlète garde la lecture de /api/me (pour afficher l'écran de fin).
const accessActive = (req, res, next) => {
  const u = DATA.users[req.user.id];
  if (isAccessExpired(u)) return res.status(403).json({ error: 'access_expired' });
  next();
};
const VAPID_PUBLIC_KEY  = process.env.VAPID_PUBLIC_KEY  || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(`mailto:${MAIN_COACH_EMAIL}`, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}
const DB_PATH          = process.env.DB_PATH    || path.join(__dirname, 'data.json');
// Try multiple frontend paths (local dev, Render deploy)
const FRONTEND_CANDIDATES = [
  path.join(__dirname, 'public'),         // bundled inside backend (prod)
  path.join(__dirname, '..', 'muscu'),    // local dev (sibling folder)
];
const FRONTEND         = FRONTEND_CANDIDATES.find(p => fs.existsSync(p)) || FRONTEND_CANDIDATES[0];

// ── DB en mémoire : Postgres = source de vérité, fichier local = cache de secours ──
const DEFAULT_DB = { broadcasts: {}, users: {}, programs: {}, sessions: {}, invites: {}, nutritionPrograms: {}, nutritionLogs: {}, weightLogs: {}, messages: {}, messageReads: {}, progressPhotos: {}, pushSubscriptions: {}, savedPrograms: {}, premiumCodes: {}, freeFoodLogs: {}, customFoods: {}, sessionLibrary: {}, myLibrary: {}, plannedSessions: {}, pendingSessions: {}, trainingPrograms: {}, userPurchasedPrograms: {}, scheduleMoves: {}, sharedSessions: {}, scheduledPrograms: {}, feedbackDrafts: {}, exerciseVideos: {} };

// Reconstruit un objet DATA complet à partir d'un backup, en dérivant la liste des clés
// de DEFAULT_DB (source unique de vérité) plutôt que de les recopier à la main à chaque
// endpoint de restauration — évite les clés oubliées qui plantent au premier accès après
// une restauration (voir historique : plannedSessions/trainingPrograms/userPurchasedPrograms
// avaient été omis d'une recopie manuelle).
function buildDataFromBackup(body) {
  const restored = {};
  for (const key of Object.keys(DEFAULT_DB)) {
    restored[key] = body[key] || structuredClone(DEFAULT_DB[key]);
  }
  return restored;
}

// Boot : Postgres > fichier local
let DATA = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    for (const k of Object.keys(DEFAULT_DB)) if (!raw[k]) raw[k] = structuredClone(DEFAULT_DB[k]);
    return raw;
  } catch { return structuredClone(DEFAULT_DB); }
})();

const USE_PG = pgEnabled();
if (IS_PROD && !USE_PG && !DB_PATH.startsWith('/data')) {
  console.error('[DATA] ⚠️ Production SANS Postgres ni disque persistant : les données sont stockées sur un disque éphémère et seront PERDUES au prochain déploiement. Définis DATABASE_URL (Postgres) dans les variables d\'environnement.');
}
if (USE_PG) {
  try {
    await pgInit();
    const pgData = await pgLoad();
    if (pgData && Object.keys(pgData.users || {}).length > 0) {
      DATA = pgData;
      for (const k of Object.keys(DEFAULT_DB)) if (!DATA[k]) DATA[k] = structuredClone(DEFAULT_DB[k]);
      console.log('[boot] Loaded from Postgres :', Object.keys(DATA.users).length, 'users');
    } else if (Object.keys(DATA.users).length > 0) {
      await pgSave(DATA);
      console.log('[boot] Migrated local data to Postgres');
    } else {
      console.log('[boot] Postgres empty, starting fresh');
    }
  } catch (e) {
    console.error('[boot] Postgres init failed:', e.message);
  }
}

// ── Main-coach bootstrap ───────────────────────────
// Garantit que le compte coach principal existe TOUJOURS avec un accès total.
// Mot de passe par défaut si aucune variable d'env n'est définie.
// Garantit que le compte coach principal a TOUJOURS un accès total, même après
// un redéploiement sur disque éphémère (Render free tier).
// Pas de mot de passe par défaut connu publiquement : si MAIN_COACH_PASSWORD n'est pas
// défini, on génère une valeur aléatoire à ce démarrage (affichée une seule fois dans les
// logs) plutôt qu'un mot de passe fixe qui serait visible dans l'historique du dépôt.
// Cette valeur aléatoire ne sert QUE si le compte n'existe pas encore en base (voir
// ensureMainCoach ci-dessous) — elle ne remplace jamais un mot de passe déjà en place.
const MAIN_COACH_PASSWORD = process.env.MAIN_COACH_PASSWORD
  || ('temp-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2));
if (!process.env.MAIN_COACH_PASSWORD) {
  console.warn(`[SECURITY] MAIN_COACH_PASSWORD non défini — mot de passe temporaire généré pour ce démarrage : ${MAIN_COACH_PASSWORD}`);
  console.warn('[SECURITY] Ce mot de passe change à chaque redémarrage. Définis MAIN_COACH_PASSWORD dans les variables d\'environnement pour un accès stable et sécurisé.');
}
async function ensureMainCoach() {
  let main = Object.values(DATA.users).find(u => (u.email || '').toLowerCase() === MAIN_COACH_EMAIL);
  if (!main) {
    // Aucun compte → on le crée avec le mot de passe (env ou défaut).
    const id = 'main-coach-' + Math.random().toString(36).slice(2, 8);
    const hash = await bcrypt.hash(MAIN_COACH_PASSWORD, 10);
    main = {
      id, email: MAIN_COACH_EMAIL, passwordHash: hash,
      role: 'coach', coachId: null,
      firstName: 'Yannis', lastName: '', height: '', weight: '', objective: '',
      prSquat: '', prBench: '', prDeadlift: '',
      createdAt: Date.now(), status: 'active', isMainCoach: true,
      tokenVersion: 0,
    };
    DATA.users[id] = main;
    console.log('[bootstrap] Main coach CREATED with full access:', MAIN_COACH_EMAIL);
  } else {
    // Le compte existe → on garantit l'accès total. On ne réécrit le mot de passe
    // QUE si MAIN_COACH_PASSWORD est explicitement défini en env (pour ne pas
    // écraser un mot de passe choisi par l'utilisateur via l'app).
    if (process.env.MAIN_COACH_PASSWORD) {
      main.passwordHash = await bcrypt.hash(process.env.MAIN_COACH_PASSWORD, 10);
      console.log('[bootstrap] Main coach password REFRESHED from env:', MAIN_COACH_EMAIL);
    }
    main.role = 'coach';
    main.status = 'active';
    main.isMainCoach = true;
    if (!String(main.firstName || '').trim()) main.firstName = 'Yannis';
    // Débloquer le verrou de tentatives à chaque boot
    main.loginFails = [];
    main.lockedUntil = null;
    console.log('[bootstrap] Main coach access ENSURED:', MAIN_COACH_EMAIL);
  }
  try { fs.writeFileSync(DB_PATH, JSON.stringify(DATA, null, 2)); } catch {}
}
await ensureMainCoach();

// ── Seed aliments créoles (Martinique) — exécuté une seule fois ──────────────
// Valeurs nutritionnelles approximatives basées sur CIQUAL / FoodData / sources publiques.
// Tous marqués is_public=true (accessibles à tous les coachs et athlètes).
function seedCreoleFoods() {
  const seeded = Object.values(DATA.customFoods).some(f => f.isSeed);
  if (seeded) return;
  const CREOLE_FOODS = [
    { name: 'Colombo de poulet',   kcal: 165, p: 14, c: 8,  f: 8,  unit: 'g' },
    { name: 'Accras de morue',     kcal: 280, p: 11, c: 25, f: 16, unit: 'g' },
    { name: 'Boudin créole',       kcal: 295, p: 14, c: 5,  f: 25, unit: 'g' },
    { name: 'Christophine',        kcal: 19,  p: 0.8, c: 4.5, f: 0.1, unit: 'g' },
    { name: 'Ti-nain (banane verte cuite)', kcal: 122, p: 1.3, c: 28, f: 0.4, unit: 'g' },
    { name: 'Fruit à pain cuit',   kcal: 105, p: 1.1, c: 27, f: 0.2, unit: 'g' },
    { name: 'Lambis (chair cuite)', kcal: 137, p: 26, c: 2.4, f: 1.2, unit: 'g' },
    { name: 'Igname cuite',        kcal: 116, p: 1.5, c: 27, f: 0.2, unit: 'g' },
    { name: 'Giraumon (potiron antillais)', kcal: 26, p: 1, c: 6, f: 0.1, unit: 'g' },
    { name: 'Dachine (madère cuite)', kcal: 142, p: 2, c: 34, f: 0.1, unit: 'g' },
    { name: 'Riz collé pois rouges', kcal: 145, p: 5, c: 26, f: 1.5, unit: 'g' },
    { name: 'Bokit (pain frit)',   kcal: 380, p: 9, c: 45, f: 18, unit: 'g' },
    { name: 'Court-bouillon de poisson', kcal: 110, p: 18, c: 3, f: 3, unit: 'g' },
    { name: 'Sauce chien',         kcal: 60,  p: 1, c: 4, f: 5, unit: 'g' },
    { name: 'Plantain mûr poêlé',  kcal: 165, p: 1.3, c: 36, f: 3, unit: 'g' },
  ];
  const mkId = () => Math.random().toString(36).slice(2,10) + Date.now().toString(36);
  for (const f of CREOLE_FOODS) {
    const id = mkId();
    DATA.customFoods[id] = {
      id,
      coachId: null,            // null = aliment système (créole ou OFF)
      name: f.name,
      nameNormalized: f.name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''),
      kcalPer100g: f.kcal,
      pPer100g:    f.p,
      cPer100g:    f.c,
      fPer100g:    f.f,
      isPublic: true,
      isSeed: true,
      source: 'creole',
      createdAt: Date.now(),
    };
  }
  console.log(`[seed] ${CREOLE_FOODS.length} aliments créoles ajoutés`);
}
seedCreoleFoods();

let saveTimer = null;
let pgSaveTimer = null;
let saving = false;
// État des dernières sauvegardes : une écriture qui échoue ne doit plus passer inaperçue (avant : simple console.error,
// invisible pour le coach). Exposé par /api/admin/health et affiché dans Profil → Sauvegarde.
const saveStatus = { localOkAt: null, pgOkAt: null, error: null, errorAt: null, errorCount: 0 };
const noteSaveOk = kind => { saveStatus[kind + 'OkAt'] = Date.now(); if (saveStatus.error && saveStatus.error.kind === kind) { saveStatus.error = null; saveStatus.errorAt = null; } };
const noteSaveError = (kind, e) => { saveStatus.errorCount++; saveStatus.errorAt = Date.now(); saveStatus.error = { kind, message: String((e && e.message) || e).slice(0, 160) }; };
async function flushLocal() {
  // Une sauvegarde précédente est encore en cours (disque lent / DATA volumineux) : on
  // réessaie bientôt au lieu d'abandonner l'écriture, sinon ce snapshot de DATA n'est
  // jamais flushé sur disque si aucune requête ultérieure ne rappelle persist() avant
  // un crash/redémarrage.
  if (saving) { saveTimer = setTimeout(flushLocal, 50); return; }
  saving = true;
  try {
    const tmp = DB_PATH + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(DATA));
    await fs.promises.rename(tmp, DB_PATH);
    noteSaveOk('local');
  } catch (e) { console.error('persist error:', e); noteSaveError('local', e); } finally { saving = false; }
}
// Sous forte activité continue (plusieurs athlètes actifs en même temps, ex: séance de groupe),
// chaque appel à persist() réarme le timer avant qu'il ait pu se déclencher — un debounce classique
// repousse alors l'écriture indéfiniment. firstDirtyAt mémorise depuis quand des données sont en
// attente, pour forcer un flush au bout de MAX_DEBOUNCE_MS même si persist() ne s'arrête jamais.
let firstDirtyAt = null;
const LOCAL_DEBOUNCE_MS = 200;
const PG_DEBOUNCE_MS = 500;
const MAX_DEBOUNCE_MS = 2000;
function persist() {
  const now = Date.now();
  if (firstDirtyAt === null) firstDirtyAt = now;
  const elapsed = now - firstDirtyAt;
  // Sauvegarde fichier local (rapide, sync-safe)
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { firstDirtyAt = null; flushLocal(); }, Math.max(0, Math.min(LOCAL_DEBOUNCE_MS, MAX_DEBOUNCE_MS - elapsed)));
  // Postgres : debounce 500ms (aligné proche du local pour réduire la fenêtre d'inconsistance)
  if (USE_PG) {
    if (pgSaveTimer) clearTimeout(pgSaveTimer);
    pgSaveTimer = setTimeout(() => {
      pgSave(DATA).then(() => noteSaveOk('pg')).catch(e => { console.error('[pg] save error:', e.message); noteSaveError('pg', e); });
    }, Math.max(0, Math.min(PG_DEBOUNCE_MS, MAX_DEBOUNCE_MS - elapsed)));
  }
}

// NB : il n'y a volontairement AUCUNE migration qui efface les dates de fin d'accès au démarrage.
// Une ancienne migration le faisait à CHAQUE démarrage pour les athlètes en accès complet : après un
// redémarrage / redéploiement, un accès arrivé à son terme redevenait illimité (plus aucun blocage).
// Dates invalides déjà stockées (séances / pesées / photos) : elles faisaient planter l'appli (« Invalid time value »).
// Drop set : les programmes importés avant sa prise en charge (3 exercices « départ / drop 1 / drop 2 ») sont regroupés.
try { const g = migrateDropSets(DATA); if (g) { console.log(`[migration] ${g} palier(s) de drop set regroupé(s)`); persist(); } } catch (e) { console.error('[migration drop set]', e.message); }
try { const fixed = repairStoredDates(DATA); if (fixed) { console.log(`[migration] ${fixed} date(s) invalide(s) réparée(s)`); persist(); } } catch (e) { console.error('[migration dates]', e.message); }
// Feedbacks en attente enregistrés avec le repli « Ton coach » : on remet le vrai prénom du coach.
try {
  let n = 0;
  for (const u of Object.values(DATA.users)) {
    const coach = u.coachId && DATA.users[u.coachId];
    if (!coach) continue;
    const name = coachDisplayName(coach);
    if (name === 'Ton coach') continue;
    for (const f of (Array.isArray(u.pendingCoachFeedbacks) ? u.pendingCoachFeedbacks : [])) {
      if (f && (!f.coachName || f.coachName === 'Ton coach')) { f.coachName = name; n++; }
    }
    if (u.pendingCoachFeedback && (!u.pendingCoachFeedback.coachName || u.pendingCoachFeedback.coachName === 'Ton coach')) u.pendingCoachFeedback.coachName = name;
  }
  if (n) { console.log(`[migration] ${n} feedback(s) en attente : prénom du coach rétabli`); persist(); }
} catch (e) { console.error('[migration feedback]', e.message); }
// Citations de natation d'Inaya : posées une seule fois sur son compte (cf. personal-mindset.js). Après persist().
{
  const r = seedSwimPhrases(DATA.users);
  if (r.changed) { persist(); console.log('[mindset] citations de natation posées sur le compte', r.userId); }
  else if (r.count > 1) console.warn('[mindset] plusieurs athlètes prénommés Inaya : citations de natation non posées (à assigner par le coach)');
}

// ── Daily auto-backup (Postgres uniquement) ─────────
if (USE_PG) {
  const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // 1 backup par 24h
  const KEEP_BACKUPS = 30; // 30 jours d'historique
  const runBackup = async () => {
    try {
      const b = await pgBackup(DATA, 'auto-daily');
      await pgRotateBackups(KEEP_BACKUPS);
      console.log('[backup] Snapshot taken id=' + (b && b.id) + ' (keep last ' + KEEP_BACKUPS + ')');
    } catch (e) { console.error('[backup] error:', e.message); }
  };
  setInterval(runBackup, BACKUP_INTERVAL_MS);
  setTimeout(runBackup, 5 * 60 * 1000); // 1er backup 5 min après le boot (le temps que le serveur soit stable)
}

// DATA.userPurchasedPrograms est indexé par purchaseId (uid), PAS par userId — un
// `delete DATA.userPurchasedPrograms[userId]` est donc un no-op silencieux qui laissait les achats
// orphelins s'accumuler à chaque suppression d'utilisateur. Ce helper purge par userId correctement.
function purgeUserPurchases(userId) {
  const store = DATA.userPurchasedPrograms;
  if (!store) return;
  for (const pid of Object.keys(store)) {
    if (store[pid]?.userId === userId) delete store[pid];
  }
}

// ── Nettoyage mémoire périodique ─────────────────────
setInterval(() => {
  const mb = v => Math.round(v / 1024 / 1024);
  const mem = process.memoryUsage();
  console.log(`[mem] rss=${mb(mem.rss)}MB heap=${mb(mem.heapUsed)}/${mb(mem.heapTotal)}MB`);

  // Purge nutritionLogs > 90 jours
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const cutoffStr = new Date(cutoff).toISOString().slice(0, 10);
  let removedNutrition = 0;
  for (const uid of Object.keys(DATA.nutritionLogs || {})) {
    for (const dateKey of Object.keys(DATA.nutritionLogs[uid] || {})) {
      if (dateKey < cutoffStr) { delete DATA.nutritionLogs[uid][dateKey]; removedNutrition++; }
    }
  }

  // Purge freeFoodLogs > 90 jours
  let removedFreeFoodLogs = 0;
  for (const uid of Object.keys(DATA.freeFoodLogs || {})) {
    for (const dateKey of Object.keys(DATA.freeFoodLogs[uid] || {})) {
      if (dateKey < cutoffStr) { delete DATA.freeFoodLogs[uid][dateKey]; removedFreeFoodLogs++; }
    }
  }

  // Supprime les comptes pending > 30 jours (inscrits mais jamais approuvés)
  const PENDING_TTL = 30 * 24 * 60 * 60 * 1000;
  let removedPending = 0;
  for (const u of Object.values(DATA.users)) {
    if (u.status === 'pending' && Date.now() - (u.createdAt || 0) > PENDING_TTL) {
      delete DATA.users[u.id];
      delete DATA.programs[u.id];
      delete DATA.savedPrograms[u.id];
      delete DATA.myLibrary[u.id];
      delete DATA.scheduledPrograms[u.id];
      // Un compte pending peut avoir accumulé des données via des routes coach qui ne
      // vérifient que coachId (pas le statut pending) — les purger aussi, sinon elles restent
      // orphelines indéfiniment une fois l'utilisateur supprimé (aucune autre route ne
      // les nettoie après coup).
      delete DATA.plannedSessions[u.id];
      delete DATA.pendingSessions?.[u.id];
      delete DATA.nutritionPrograms[u.id];
      delete DATA.scheduleMoves[u.id];
      delete DATA.nutritionLogs?.[u.id];
      delete DATA.freeFoodLogs?.[u.id];
      delete DATA.weightLogs?.[u.id];
      delete DATA.progressPhotos?.[u.id];
      delete DATA.sessionLibrary?.[u.id];
      delete DATA.pushSubscriptions?.[u.id];
      delete DATA.messageReads?.[u.id];
      purgeUserPurchases(u.id);
      for (const chatId of Object.keys(DATA.messages || {})) {
        if (chatId.includes(u.id)) delete DATA.messages[chatId];
      }
      for (const sid of Object.keys(DATA.sessions || {})) {
        if (DATA.sessions[sid].userId === u.id) delete DATA.sessions[sid];
      }
      for (const token of Object.keys(DATA.sharedSessions || {})) {
        if (DATA.sharedSessions[token].ownerId === u.id) delete DATA.sharedSessions[token];
      }
      removedPending++;
    }
  }
  if (removedPending > 0) console.log(`[cleanup] ${removedPending} compte(s) pending expirés supprimés`);

  // Active les programmes programmés à l'avance dont la date est atteinte (ex: programme de
  // septembre préparé en août — s'active tout seul le jour venu sans action du coach)
  const activatedPrograms = activateScheduledPrograms();
  if (activatedPrograms > 0) console.log(`[schedule] ${activatedPrograms} programme(s) programmé(s) activé(s)`);

  // Purge les push subscriptions expirées (endpoint invalide depuis > 7 jours)
  // Elles sont marquées .invalidatedAt lors d'une erreur 410/404 webpush
  const PUSH_STALE_TTL = 7 * 24 * 60 * 60 * 1000;
  let removedPush = 0;
  for (const [userId, entry] of Object.entries(DATA.pushSubscriptions || {})) {
    if (entry?.devices) {
      // Multi-device : purger les appareils expirés
      const before = entry.devices.length;
      entry.devices = entry.devices.filter(d => !d.invalidatedAt || Date.now() - d.invalidatedAt < PUSH_STALE_TTL);
      removedPush += before - entry.devices.length;
      if (!entry.devices.length) delete DATA.pushSubscriptions[userId];
    } else if (entry && entry.invalidatedAt && Date.now() - entry.invalidatedAt > PUSH_STALE_TTL) {
      delete DATA.pushSubscriptions[userId];
      removedPush++;
    }
  }
  if (removedPush > 0) console.log(`[cleanup] ${removedPush} push subscription(s) expirées supprimées`);

  if (removedPending > 0 || removedPush > 0 || removedNutrition > 0 || removedFreeFoodLogs > 0) persist();
}, 60 * 60 * 1000); // toutes les heures
// Vérifie aussi une fois au démarrage — sinon un programme dont la date d'activation est
// passée pendant que le serveur était éteint attendrait jusqu'à 1h avant de s'activer
setTimeout(() => {
  const n = activateScheduledPrograms();
  if (n > 0) console.log(`[schedule] ${n} programme(s) programmé(s) activé(s) au démarrage`);
}, 3000);

// ── Notification quotidienne de motivation (athlètes + coachs) ───────
// Demande de Yannis : un message de motivation envoyé chaque jour, aux athlètes puis aussi
// aux coachs. N'atteint que ceux ayant activé les notifications push dans leur profil (case
// déjà existante) — sinon pushToUser no-op silencieusement, comme le reste des notifs de l'app.
const MOTIVATION_MESSAGES = [
  "Une nouvelle journée, une nouvelle occasion de progresser.",
  "Ton objectif ne se rapprochera pas tout seul. À toi de jouer.",
  "Chaque séance compte, même les petites. Fais-en une aujourd'hui.",
  "Le meilleur moment pour s'entraîner, c'est maintenant.",
  "Ta seule limite est celle que tu t'imposes. Dépasse-la aujourd'hui.",
  "Un entraînement de plus vers la meilleure version de toi-même.",
  "La régularité bat le talent. Reste régulier aujourd'hui.",
  "Le corps que tu veux se construit séance après séance.",
  "Personne ne le fera à ta place. Aujourd'hui, c'est ton jour.",
  "Petite victoire du jour : se bouger. Le reste suit.",
];
// Fuseau/heure d'envoi : voir motivation.js (MOTIVATION_TZ = America/Martinique, UTC-4 toute l'année).
function sendDailyMotivation() {
  const recipients = Object.values(DATA.users).filter(u => (u.role === 'athlete' || u.role === 'coach') && u.status === 'active');
  if (!recipients.length) return;
  const msg = MOTIVATION_MESSAGES[Math.floor(Math.random() * MOTIVATION_MESSAGES.length)];
  for (const u of recipients) {
    pushToUser(u.id, { title: '💪 Prime Athl', body: msg, url: '/Muscu.html' });
  }
  const nAthletes = recipients.filter(u => u.role === 'athlete').length;
  const nCoaches = recipients.length - nAthletes;
  console.log(`[motivation] Notification envoyée à ${nAthletes} athlète(s) et ${nCoaches} coach(s)`);
}

// Vérification chaque minute, mais l'envoi est « rattrapable » (cf. motivation.js) : un tick manqué ou
// un redémarrage serveur ne fait plus perdre la notification du jour. La date du dernier envoi est
// PERSISTÉE (DATA.meta) pour ne pas renvoyer après un redéploiement.
setInterval(() => {
  const parts = zonedParts(new Date(), MOTIVATION_TZ);
  const last = DATA.meta?.motivationLastSent || null;
  if (shouldSendMotivation(parts, last, MOTIVATION_HOUR)) {
    DATA.meta = DATA.meta || {};
    DATA.meta.motivationLastSent = parts.dateStr;
    persist();
    sendDailyMotivation();
  }
  // Rappels d'expiration d'accès (J-3/J-2/J-1) : même créneau quotidien, un envoi par palier.
  const lastAccess = DATA.meta?.accessRemindersLastRun || null;
  if (shouldSendMotivation(parts, lastAccess, MOTIVATION_HOUR)) {
    DATA.meta = DATA.meta || {};
    DATA.meta.accessRemindersLastRun = parts.dateStr;
    sendAccessReminders();
    persist();
  }
  // Message du SOIR : prépare l'athlète à la séance de demain + félicitation / relance selon son activité (20 h → 23 h).
  const act = shouldSendActivityNotif(Date.now(), DATA.meta?.activityNotifLastRun || null);
  if (act.due) {
    DATA.meta = DATA.meta || {};
    DATA.meta.activityNotifLastRun = act.dateStr;
    persist();
    sendDailyActivity();
  }
  // Message APRÈS la séance : envoyé à l'heure qui suit la fin de séance (18 h / 20 h / 1 h après), cf. daily-activity.js.
  sendPostSessionNotifications();
}, 60 * 1000);

// Message envoyé À CEUX QUI SE SONT ENTRAÎNÉS aujourd'hui, après leur séance : 18 h si séance le matin (avant 12 h),
// 20 h si séance entre 12 h et 18 h, 1 h après si séance entre 20 h et 23 h. Choisi parmi 5 messages selon l'activité et
// la régularité. Une seule fois par jour et par athlète (date persistée), rattrapable jusqu'à minuit.
function sendPostSessionNotifications() {
  const now = Date.now();
  const lt = zonedParts(new Date(now), MOTIVATION_TZ);
  if (lt.hour < 18) return; // aucun envoi possible avant 18 h : on évite de parcourir les séances toute la journée
  const byUser = {};
  for (const s of Object.values(DATA.sessions)) { if (s && s.userId) (byUser[s.userId] = byUser[s.userId] || []).push(s); }
  let changed = false;
  for (const u of Object.values(DATA.users)) {
    if (!eligibleForActivityNotifs(u) || isAccessExpired(u)) continue;
    if (u.postSessionNotified === lt.dateStr || toneLimits(u).tooMany) continue;
    const sum = activitySummary(byUser[u.id] || [], now);
    if (!sum.todaySessions.length) continue;
    const sendAt = postSessionSendAt(sum.lastTodayAt);
    if (sendAt === null || now < sendAt || now - sendAt > POST_SESSION_CATCHUP_MS) continue;
    const data = { programs: DATA.programs, scheduleMoves: DATA.scheduleMoves, plannedSessions: DATA.plannedSessions };
    const plan = tomorrowPlan(data, u.id, sum.today);
    const msg = pickPostSessionMessage(sum, u, plan, { cadence: weeklyCadence(u, data) });
    u.postSessionNotified = lt.dateStr;
    changed = true;
    pushToUser(u.id, { title: msg.title, body: msg.body, url: msg.url, tag: msg.tag });
    console.log(`[activity] message après séance → ${u.id} (message ${msg.idx + 1}, demain : ${msg.plan})`);
  }
  if (changed) persist();
}

// Un message par athlète actif : annonce la séance de demain (ou le jour de repos) avec une consigne de préparation
// mentale, et reconnaît ce qu'il a fait (ou pas) aujourd'hui : félicitation si séance du jour / objectif de la
// semaine atteint, relance bienveillante sinon. Pas d'envoi aux coachs, ni à un athlète dont l'accès a
// expiré (il est déjà prévenu par les rappels d'accès, et une relance « entraîne-toi » serait absurde).
function sendDailyActivity() {
  const now = Date.now();
  const byUser = {};
  for (const s of Object.values(DATA.sessions)) { if (s && s.userId) (byUser[s.userId] = byUser[s.userId] || []).push(s); }
  const counts = {};
  let n = 0;
  for (const u of Object.values(DATA.users)) {
    if (!eligibleForActivityNotifs(u) || isAccessExpired(u)) continue;
    const sum = activitySummary(byUser[u.id] || [], now);
    if (!wantsEveningNudge(u, sum.total)) continue;
    // Séance faite aujourd'hui → il reçoit le message « après séance » (horaire propre) ; « trop de messages » → rien.
    if (sum.todaySessions.length || toneLimits(u).tooMany) continue;
    const plan = tomorrowPlan({ programs: DATA.programs, scheduleMoves: DATA.scheduleMoves, plannedSessions: DATA.plannedSessions }, u.id, sum.today);
    const msg = pickDailyMessage(sum, u, now, plan);
    pushToUser(u.id, { title: msg.title, body: msg.body, url: msg.url, tag: msg.tag });
    const ck = msg.plan + '/' + msg.kind;
    counts[ck] = (counts[ck] || 0) + 1;
    n++;
  }
  if (n) console.log(`[activity] message quotidien envoyé à ${n} athlète(s) :`, JSON.stringify(counts));
}

function sendAccessReminders() {
  const due = dueAccessReminders(DATA.users);
  for (const r of due) {
    const u = DATA.users[r.userId];
    const coachName = coachDisplayName(u.coachId && DATA.users[u.coachId]);
    pushToUser(u.id, accessReminderPayload(r.palier, coachName));
    u.accessReminded = { ...(u.accessReminded || {}), [r.palier]: r.expiresAt };
  }
  if (due.length) console.log(`[access] ${due.length} rappel(s) d'expiration d'accès envoyé(s)`);
  // Alerte au COACH (J-7, J-3, J-1, jour J), une notification groupée par coach.
  const byCoach = dueCoachAccessAlerts(DATA.users);
  for (const [coachId, items] of Object.entries(byCoach)) {
    if (!DATA.users[coachId]) continue;
    const nameOf = id => { const a = DATA.users[id]; return a && (a.firstName || a.name || '').trim(); };
    pushToUser(coachId, coachAccessAlertPayload(items, nameOf));
    for (const it of items) {
      const a = DATA.users[it.userId];
      a.coachAccessAlerted = { ...(a.coachAccessAlerted || {}), [it.palier]: it.expiresAt };
    }
  }
}

// ── Helpers ─────────────────────────────────────────
const uid        = () => crypto.randomBytes(8).toString('hex') + Date.now().toString(36);
// 5 octets aléatoires = 40 bits d'entropie (10 caractères hex), au lieu de 24 bits auparavant
// (4 octets tronqués à 6 caractères) — rend le brute-force/collision négligeable.
const inviteCode = () => 'PA-' + crypto.randomBytes(5).toString('hex').toUpperCase();

// Empêche la pollution de prototype : refuse toute clé destinée à indexer dynamiquement un
// objet DATA.xxx[userId][CLEF_UTILISATEUR] (ex: DATA.freeFoodLogs[u.id][date][mealId] = ...).
// Sans ce filtre, une clé comme "__proto__" ou "constructor" permet d'écrire directement sur
// Object.prototype (ex: {mealId:"fullAccess"} rend TOUT utilisateur fullAccess) voire de
// planter le process entier (ex: {mealId:"toString"} casse String(x) pour tout le monde).
const safeLightReason = v => (v === 'session' || v === 'menstrual') ? v : null;
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function isSafeObjectKey(k) {
  return typeof k === 'string' && k.length > 0 && k.length <= 60 && !DANGEROUS_OBJECT_KEYS.has(k);
}
const sign       = p => jwt.sign(p, JWT_SECRET, { expiresIn: '60d' });
const verify     = t => jwt.verify(t, JWT_SECRET);
// Signe un token incluant la version du token (pour invalidation à la déconnexion)
const signForUser = u => sign({ id: u.id, role: u.role, tv: u.tokenVersion || 0 });

// Relation/ton/réactions coaching : multi-select (array). Migre une ancienne valeur string
// unique en [string] pour que l'API renvoie toujours un array exploitable côté client.
const cpMulti = v => Array.isArray(v) ? v : (v ? [v] : []);
const profileOf = u => u && {
  id: u.id, email: u.email, role: u.role, coachId: u.coachId,
  firstName: u.firstName || '', lastName: u.lastName || '',
  gender: u.gender || '',   // 'h' | 'f' | '' (non précisé) — accord grammatical des messages
  height: u.height || '', weight: u.weight || '', objective: u.objective || '',
  // Fiche « Mes objectifs » — sert à personnaliser les pop-ups d'inactivité/régularité + les
  // messages de récap (mindset, congrats). Tous optionnels, sans blocage à l'inscription.
  goalMotivation: u.goalMotivation || '',
  goalDeadline: u.goalDeadline || '',     // 'YYYY-MM-DD' (échéance auto-calculée en semaines côté client)
  goalWeeklyTarget: u.goalWeeklyTarget || 0, // 2..6 séances/semaine (0 = non défini)
  goalStyle: u.goalStyle || '',           // hypertrophy|powerlifting|wellness|functional|hybrid
  // Fiche « Mon Profil Coaching » — personnalisation poussée des messages/pop-ups
  cpPersonality: u.cpPersonality || [],       // tags personnalité (array de strings)
  cpDescribeMe: u.cpDescribeMe || '',         // "3 mots de tes proches"
  cpCoachStyle: u.cpCoachStyle || [],         // style de coach préféré
  cpBanterLevel: u.cpBanterLevel ?? null,     // 0-5 acceptation des taquineries
  cpHumor: u.cpHumor || [],                   // types d'humour
  cpFunnyPhrase: u.cpFunnyPhrase || '',       // phrase qui fait rire
  cpDrives: u.cpDrives || [],                 // ce qui pique / pousse à se dépasser
  cpPressurePhrase: u.cpPressurePhrase || '', // phrase qui met la pression
  cpDontDo: u.cpDontDo || [],                 // ce que le coach ne doit PAS faire
  cpAvoidTopics: u.cpAvoidTopics || '',       // sujets à éviter
  cpLevers: u.cpLevers || {},                 // leviers de motivation {lever: score 1-5}
  cpRelation: cpMulti(u.cpRelation),          // type(s) de relation souhaitée (multi-select)
  cpTonePreference: cpMulti(u.cpTonePreference), // ton(s) de communication préféré(s) (multi-select)
  cpExcusePhrase: u.cpExcusePhrase || '',     // excuse récurrente
  cpFavExercise: u.cpFavExercise || '',       // exercice préféré
  cpHatedExercise: u.cpHatedExercise || '',   // exercice détesté
  cpWeakness: u.cpWeakness || '',             // petite faiblesse
  cpMotivationKiller: u.cpMotivationKiller || '', // ce qui tue la motivation
  mindsetPhrases: Array.isArray(u.mindsetPhrases) ? u.mindsetPhrases : [], // citations de mindset personnalisées (posées par le coach)
  cpNickname: u.cpNickname || '',             // surnom
  cpCatchphrase: u.cpCatchphrase || '',       // expression fétiche
  cpTeaseMe: u.cpTeaseMe || '',               // truc sur lequel on peut le taquiner
  cpMissedReaction: cpMulti(u.cpMissedReaction), // réaction(s) préférée(s) quand il rate (multi-select)
  cpSuccessReaction: cpMulti(u.cpSuccessReaction), // réaction(s) préférée(s) quand il réussit (multi-select)
  cpNotifPrefs: u.cpNotifPrefs || [],         // quand recevoir les messages
  cpMsgFrequency: u.cpMsgFrequency || '',     // fréquence des messages
  prSquat: u.prSquat || '', prBench: u.prBench || '', prDeadlift: u.prDeadlift || '',
  avatarUrl: u.avatarUrl || '',
  createdAt: u.createdAt,
  status: u.status || 'active',
  isMainCoach: !!u.isMainCoach,
  onboardedAt: u.onboardedAt || null,
  requestedRole: u.requestedRole || u.role || 'athlete',
  premium: !!u.premium,
  fullAccess: !!u.fullAccess,
  universeAccess: cleanUniverseAccess(u.universeAccess),
  // Fenêtre d'accès à durée limitée fixée par le coach (null = illimité). Le client s'en sert
  // pour les rappels J-3/J-2/J-1 et pour l'écran de blocage une fois la date dépassée.
  accessExpiresAt: u.accessExpiresAt || null,
  stripeStatus: u.stripeStatus || null,
  stripePlan: u.stripePlan || null,
};

const isMainCoach = u => u && (u.isMainCoach || u.email === MAIN_COACH_EMAIL);

const findUserByEmail = email => Object.values(DATA.users).find(u => u.email === email.toLowerCase());

// ── Middleware ──────────────────────────────────────
const authRequired = (req, res, next) => {
  // Accept token from httpOnly cookie OR Bearer header (rétro-compat)
  const cookieToken = req.cookies && req.cookies.pa_token;
  const h = req.headers.authorization;
  const headerToken = h && h.startsWith('Bearer ') ? h.slice(7) : null;
  const token = cookieToken || headerToken;
  if (!token) return res.status(401).json({ error: 'no_token' });
  try {
    req.user = verify(token);
    const u = DATA.users[req.user.id];
    if (!u) return res.status(401).json({ error: 'user_not_found' });
    // Vérifie que le token n'a pas été révoqué (logout ou changement de mot de passe)
    if ((req.user.tv ?? 0) !== (u.tokenVersion || 0)) return res.status(401).json({ error: 'token_revoked' });
    if (u.status === 'pending') return res.status(403).json({ error: 'pending_approval' });
    next();
  } catch { res.status(401).json({ error: 'bad_token' }); }
};

const coachOnly = (req, res, next) => {
  if (req.user?.role !== 'coach') return res.status(403).json({ error: 'coach_only' });
  next();
};

const mainCoachOnly = (req, res, next) => {
  const u = DATA.users[req.user?.id];
  if (!isMainCoach(u)) return res.status(403).json({ error: 'main_coach_only' });
  next();
};

// ── App ─────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1); // Render / proxies → req.ip vrai

// Helmet : en-têtes de sécurité (XSS, clickjacking, etc.)
// Le CSP ne peut pas interdire les scripts inline (script-src 'unsafe-inline') : l'app est une
// SPA mono-fichier dont le JS est injecté inline dans la page (même une fois Babel retiré par
// build.js — voir Muscu.app.html), pas chargé depuis un fichier .js externe. Ça reste donc
// perméable à une XSS qui parviendrait à injecter un <script> inline. Mais toutes les autres
// directives, elles, sont efficaces et réduisent nettement la surface : object-src bloque les
// plugins, base-uri/form-action empêchent le détournement de formulaires ou de chemins relatifs,
// frame-ancestors bloque le clickjacking, et surtout connect-src/img-src en liste blanche
// empêchent une XSS d'exfiltrer des données (JWT, etc.) vers un domaine tiers arbitraire — le
// scénario concret qui motivait ce correctif.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.sheetjs.com', 'https://cdn.socket.io', 'https://cdnjs.cloudflare.com', 'https://unpkg.com'],
      // Le fallback unpkg de React/ReactDOM (si /vendor/ est absent après un déploiement cassé)
      // utilise un attribut onerror="..." inline — script-src n'autorise déjà que de l'inline de
      // toute façon (cf. commentaire au-dessus), donc l'ouvrir ici aussi n'affaiblit rien de plus.
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com'],
      connectSrc: ["'self'", 'https://api.cloudinary.com'],
      // Sans mediaSrc, `default-src 'self'` bloquait la LECTURE des vidéos hébergées sur Cloudinary (<video src=…>).
      mediaSrc: ["'self'", 'blob:', 'https://res.cloudinary.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
      upgradeInsecureRequests: [],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// CORS : strict en prod (liste blanche), permissif en dev
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true); // requêtes mobiles / same-origin
    if (CORS_ORIGINS.length === 0) return cb(null, true); // dev
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('CORS blocked'), false);
  },
  credentials: true,
}));

app.use((req, res, next) => {
  if (req.path === '/api/stripe/webhook') return next();
  // La restauration de backup a besoin d'une limite bien plus haute que le reste de l'API : les
  // photos de progression en base64 (jusqu'à 3 Mo pièce, jusqu'à 50 par athlète) font grimper un
  // export généré par GET /api/admin/backup (non limité en taille) bien au-delà de 5 Mo dès que
  // quelques athlètes en ont ajouté — sans quoi la seule fonctionnalité de secours censée
  // protéger contre la perte de données sur Render (stockage éphémère) est inutilisable en
  // pratique : le coach télécharge un backup qu'il ne peut ensuite jamais réimporter.
  if (req.path === '/api/admin/restore') return express.json({ limit: '50mb' })(req, res, next);
  express.json({ limit: '5mb' })(req, res, next);
});
app.use(cookieParser());

// Rate-limit global doux (anti-DDOS basique) — 600 req / 5 min / IP
const globalLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_requests' },
});
app.use('/api/', globalLimiter);

// Rate-limit serré sur les endpoints d'authentification (login uniquement)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10, // 10 tentatives / 15 min / IP
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // ne pénalise pas les login réussis
  // Le coach principal n'est plus exempté : c'est le compte le plus privilégié (accès admin,
  // restauration de backup), donc celui qui a le plus besoin d'être protégé du brute-force.
  // En cas de verrouillage légitime, l'échappatoire /api/auth/unlock-main-coach (protégée par
  // UNLOCK_SECRET, comparaison en temps constant) permet de débloquer le compte sans attendre.
  message: { error: 'too_many_auth_attempts', detail: 'Trop de tentatives. Réessaie dans 15 minutes.' },
});
// Rate-limit strict pour signup/forgot-password (toutes requêtes comptent, succès inclus)
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1h
  max: 8, // 8 signups / heure / IP
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', detail: 'Trop de tentatives. Réessaie dans 1h.' },
});
const forgotLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1h
  max: 5, // 5 demandes / heure / IP
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', detail: 'Trop de demandes de réinitialisation. Réessaie dans 1h.' },
});
// Le compteur de téléchargements PDF est public/anonyme (le lien est fait pour être posté sur
// Instagram) et écrit sur disque + Postgres à chaque appel (persist()) — sans limite dédiée, le
// global de 600/5min/IP laisse largement le temps de maintenir le process occupé à sérialiser
// toute la base en continu. Un humain qui télécharge ne dépasse jamais ça.
const pdfDownloadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests' },
});
// Restauration de backup : requêtes lourdes (jusqu'à 50 Mo, cf. limite dédiée ci-dessus) et
// destructrices (remplace TOUTE la base). Le body est déjà parsé (donc en mémoire) avant que
// authRequired ne rejette une requête non authentifiée — un rate-limit dédié, strict, limite le
// risque qu'une IP sans compte sature la RAM du process en enchaînant de gros payloads.
const restoreLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', detail: 'Trop de tentatives de restauration. Réessaie dans 15 minutes.' },
});
// Rate-limit Stripe checkout : par user — 10 sessions Checkout / 15 min pour éviter le spam
// de sessions Stripe (chaque appel crée un objet Stripe facturable au niveau API).
const stripeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user?.id ? 'stripe:' + req.user.id : 'stripe:' + ipKeyGenerator(req.ip),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', detail: 'Trop de tentatives de paiement. Réessaie dans 15 minutes.' },
});
// Rate-limit IA : par user (pas par IP) — 10 générations / heure, s'applique APRÈS authRequired
const aiLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user?.id ? 'ai:' + req.user.id : 'ai:' + ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'ai_rate_limit', detail: 'Limite de 10 générations IA par heure atteinte. Réessaie dans 1h.' },
});

// Redirect root to Muscu.html so https://prime-athl.onrender.com loads the app
// Root = landing page (index.html). L'app vit sur /Muscu.html.
// Le express.static plus bas servira automatiquement /index.html sur "/", mais on garde un fallback explicite :
app.get('/app', (req, res) => res.redirect('/Muscu.html'));
// Si build.js a généré Muscu.app.html (vanilla JS, sans Babel — bien plus rapide),
// on le sert à la place de Muscu.html. Sinon fallback sur la version source (Babel CDN).
const MUSCU_APP_BUILT = path.join(FRONTEND, 'Muscu.app.html');
app.get('/Muscu.html', (req, res, next) => {
  // HTML : revalidation systématique (le SW gère vraiment le cache offline)
  res.setHeader('Cache-Control', 'no-cache');
  fs.access(MUSCU_APP_BUILT, fs.constants.F_OK, (err) => {
    if (err) return next();
    res.sendFile(MUSCU_APP_BUILT);
  });
});

// share.html sert les balises Open Graph EN DUR (title/description génériques) — les crawlers
// de Facebook/Instagram/WhatsApp/X qui génèrent l'aperçu d'un lien partagé ne chargent jamais le
// JS, donc l'interpolation client-side dans init() (voir share.html) ne les atteint jamais : tout
// lien partagé prévisualisait la même carte générique, jamais le nom/volume de la vraie séance.
// On interpole donc ces balises côté serveur avant d'envoyer le HTML.
app.get('/share.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  const filePath = path.join(FRONTEND, 'share.html');
  fs.readFile(filePath, 'utf8', (err, html) => {
    if (err) return res.status(500).send('Erreur serveur');
    const sh = req.query.t && DATA.sharedSessions[req.query.t];
    if (!sh) return res.send(html); // pas de token / lien inconnu : le JS client affiche l'état d'erreur
    const session = sh.snapshot || {};
    const name = session.name || 'Séance';
    const nEx = (session.exercises || []).length;
    const volPart = session.totalVolume ? ` · ${Math.round(session.totalVolume).toLocaleString('fr-FR')} kg` : '';
    const title = `${name} — Prime Athl`;
    const desc = `${nEx} exercice${nEx > 1 ? 's' : ''}${volPart} — séance suivie sur Prime Athl.`;
    const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let out = html
      .replace(/<title id="pageTitle">[^<]*<\/title>/, `<title id="pageTitle">${escAttr(title)}</title>`)
      .replace(/(<meta id="ogTitle" property="og:title" content=")[^"]*(")/, `$1${escAttr(title)}$2`)
      .replace(/(<meta id="ogDesc" property="og:description" content=")[^"]*(")/, `$1${escAttr(desc)}$2`);
    res.send(out);
  });
});

// Vendors immuables : cache 1 an (fichiers versionnés, jamais modifiés)
app.use('/vendor', express.static(path.join(FRONTEND, 'vendor'), {
  maxAge: '365d',
  immutable: true,
}));

app.use(express.static(FRONTEND));

// Helper : pose un cookie httpOnly avec le JWT (en plus du Bearer renvoyé en JSON)
function setAuthCookie(res, token) {
  res.cookie('pa_token', token, {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: IS_PROD ? 'lax' : 'lax',
    maxAge: 60 * 24 * 60 * 60 * 1000, // 60 jours, comme le JWT
    path: '/',
  });
}
function clearAuthCookie(res) {
  res.clearCookie('pa_token', { path: '/' });
}

// ── Auth ────────────────────────────────────────────
// Verrouillage de compte : max 5 échecs / 15 min
const LOCK_THRESHOLD = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
function recordLoginFailure(user) {
  if (!user) return;
  // Le coach principal est désormais soumis au même verrouillage que tout le monde : c'est le
  // compte le plus privilégié, donc celui qui a le plus besoin d'être protégé du brute-force.
  // Échappatoire : /api/auth/unlock-main-coach (protégée par UNLOCK_SECRET).
  const now = Date.now();
  user.loginFails = (user.loginFails || []).filter(t => now - t < LOCK_WINDOW_MS);
  user.loginFails.push(now);
  if (user.loginFails.length >= LOCK_THRESHOLD) {
    user.lockedUntil = now + LOCK_WINDOW_MS;
  }
}
function isLocked(user) {
  return user && user.lockedUntil && user.lockedUntil > Date.now();
}
function clearLoginFailures(user) {
  if (user) { user.loginFails = []; user.lockedUntil = null; }
}

app.post('/api/auth/signup', signupLimiter, async (req, res) => {
  try {
    const { email, password, role, inviteCode: ic } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email_password_required' });
    if (password.length < 8)  return res.status(400).json({ error: 'password_too_short', detail: 'Minimum 8 caractères.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid_email' });

    const lowEmail = email.toLowerCase();
    if (findUserByEmail(lowEmail)) return res.status(400).json({ error: 'email_already_used' });

    // SECURITE : tout inscrit hors coach principal naît ATHLETE.
    // Le rôle "coach" demandé est conservé dans requestedRole pour info, mais ne donne aucun privilège.
    // Seul le coach principal peut promouvoir un athlète en coach via /api/admin/approve avec {role:'coach'}.
    const requestedRole = role === 'coach' ? 'coach' : 'athlete';
    let userRole = 'athlete';
    let coachId  = null;
    const isMain = lowEmail === MAIN_COACH_EMAIL;

    if (ic) {
      const inv = DATA.invites[ic.toUpperCase()];
      const INVITE_TTL = 30 * 24 * 3600 * 1000;
      if (!inv || inv.used || (Date.now() - inv.createdAt > INVITE_TTL)) return res.status(400).json({ error: 'invite_invalid' });
      coachId  = inv.coachId;
      userRole = 'athlete';
      inv.used = true;
      inv.usedAt = Date.now();
    }

    // Main coach is auto-promoted & active. Everyone else is pending.
    const status = isMain ? 'active' : 'pending';
    if (isMain) userRole = 'coach';

    const id = uid();
    const u = {
      id, email: lowEmail, passwordHash: null, role: userRole, coachId,
      firstName: '', lastName: '', height: '', weight: '', objective: '',
      prSquat: '', prBench: '', prDeadlift: '',
      createdAt: Date.now(),
      status, isMainCoach: isMain,
      loginFails: [], lockedUntil: null,
      requestedRole,
      tokenVersion: 0,
    };
    // Réserve l'email tout de suite, AVANT l'await bcrypt.hash (~300ms) : sinon deux
    // inscriptions concurrentes sur le même email (double soumission du formulaire,
    // requêtes quasi simultanées) passent toutes les deux le check findUserByEmail
    // ci-dessus avant que l'une n'ait fini d'écrire son utilisateur, créant 2 comptes
    // avec le même email dont un devient inaccessible.
    DATA.users[id] = u;
    u.passwordHash = await bcrypt.hash(password, 12);
    persist();

    // Notify main coach of new pending request
    let coachLabelName = null;
    if (!isMain) {
      const main = Object.values(DATA.users).find(x => x.isMainCoach && x.status === 'active');
      if (main) {
        coachLabelName = [main.firstName, main.lastName].filter(Boolean).join(' ') || main.email.split('@')[0];
        io.to('user:' + main.id).emit('pending-request', { user: profileOf(u) });
        const athleteName = [u.firstName, u.lastName].filter(Boolean).join(' ') || lowEmail.split('@')[0];
        sendCoachNewAthleteEmail(main.email, lowEmail, athleteName).catch(e => console.error('[email] coach notify error:', e.message));
        // Push notification au coach (clic → onglet Coach)
        pushToUser(main.id, {
          title: '🆕 Nouvelle demande d\'inscription',
          body: `${athleteName} demande à rejoindre tes athlètes`,
          url: '/Muscu.html?tab=coach',
          tag: 'pending-' + u.id,
        });
      }
    }

    if (status === 'pending') {
      return res.json({
        pending: true,
        coachName: coachLabelName,
        message: "Demande envoyée. En attente d'approbation du coach principal.",
      });
    }
    const token = signForUser(u);
    setAuthCookie(res, token);
    res.json({ token, user: profileOf(u) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'signup_failed' }); }
});

// Déblocage d'urgence du coach principal — accessible sans auth via token URL.
// Pas de secret par défaut connu publiquement : génère une valeur aléatoire par
// démarrage si UNLOCK_SECRET n'est pas défini (même logique que MAIN_COACH_PASSWORD).
const UNLOCK_SECRET = process.env.UNLOCK_SECRET
  || ('unlock-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2));
if (!process.env.UNLOCK_SECRET) {
  // Ne PAS loguer le secret complet : les logs Render sont accessibles depuis le dashboard
  // et pourraient être exposés via un collecteur. On log seulement les 6 premiers caractères
  // pour le diagnostic, le reste est masqué.
  console.warn(`[SECURITY] UNLOCK_SECRET non défini — secret temporaire généré pour ce démarrage : ${UNLOCK_SECRET.slice(0, 6)}…`);
  console.warn('[SECURITY] Ce secret change à chaque redémarrage. Définis UNLOCK_SECRET dans les variables d\'environnement pour un accès stable et sécurisé.');
}
// Comparaison à temps constant qui ne fuite pas la longueur du secret : on hash les deux côtés en
// SHA-256 (toujours 32 octets) avant timingSafeEqual. Sans ça, le court-circuit `a.length===b.length`
// révèle la longueur exacte du secret par mesure du temps de réponse.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
app.get('/api/auth/unlock-main-coach', authLimiter, (req, res) => {
  const match = safeEqual(String(req.query.secret || ''), UNLOCK_SECRET);
  if (!match) return res.status(403).json({ error: 'forbidden' });
  const main = Object.values(DATA.users).find(u => (u.email || '').toLowerCase() === MAIN_COACH_EMAIL);
  if (!main) return res.status(404).json({ error: 'main_coach_not_found' });
  main.loginFails = [];
  main.lockedUntil = null;
  main.status = 'active';
  try { persist(); } catch {}
  console.log('[unlock] Main coach manually unlocked');
  res.json({ ok: true, message: `Compte ${MAIN_COACH_EMAIL} débloqué. Tu peux te reconnecter.` });
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const u = findUserByEmail((email || '').toLowerCase());
    // Réponse identique en temps constant si user inconnu (anti-énumération)
    if (!u) { await bcrypt.compare(password || '', '$2a$12$dummyhashdummyhashdummyhashdummyhashdummyhashdummyhsh'); return res.status(401).json({ error: 'invalid_credentials' }); }
    if (isLocked(u)) {
      const mins = Math.ceil((u.lockedUntil - Date.now()) / 60000);
      return res.status(429).json({ error: 'account_locked', detail: `Compte verrouillé. Réessaie dans ${mins} min.` });
    }
    const ok = await bcrypt.compare(password, u.passwordHash);
    if (!ok) {
      recordLoginFailure(u);
      persist();
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    if (u.status === 'pending') return res.status(403).json({ error: 'pending_approval' });
    clearLoginFailures(u);
    persist();
    const token = signForUser(u);
    setAuthCookie(res, token);
    res.json({ token, user: profileOf(u) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'login_failed' }); }
});

// Logout : efface le cookie httpOnly ET invalide le token JWT (tokenVersion++)
app.post('/api/auth/logout', (req, res) => {
  const cookieToken = req.cookies?.pa_token;
  const h = req.headers.authorization;
  const headerToken = h?.startsWith('Bearer ') ? h.slice(7) : null;
  const token = cookieToken || headerToken;
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      const u = DATA.users[decoded.id];
      if (u) {
        u.tokenVersion = (u.tokenVersion || 0) + 1;
        persist();
      }
    } catch { /* token déjà invalide ou expiré, rien à faire */ }
  }
  clearAuthCookie(res);
  res.json({ ok: true });
});

// ── Reset password ──────────────────────────────────
const RESET_TTL_MS = 60 * 60 * 1000; // 1h
const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');

// ── Envoi email centralisé ───────────────────────────
async function sendEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    console.log(`[email] (no RESEND_API_KEY) To: ${to} | Subject: ${subject}`);
    return { sent: false, reason: 'no_provider' };
  }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: RESEND_FROM, to: [to], subject, html }),
    });
    if (!r.ok) {
      const txt = await r.text();
      console.error('[resend] HTTP', r.status, txt);
      let detail = '';
      try { detail = JSON.parse(txt).message || ''; } catch {}
      return { sent: false, reason: 'provider_error', status: r.status, detail };
    }
    console.log(`[email] ✓ sent to ${to} | ${subject}`);
    return { sent: true };
  } catch(e) { console.error('[resend] error:', e.message); return { sent: false, reason: 'network' }; }
}

// Échappe le HTML pour toute donnée utilisateur interpolée dans un email (nom, email saisis à l'inscription)
const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const emailBase = (content) => `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1a1a22;">
  <div style="margin-bottom:20px;"><span style="font-size:18px;font-weight:800;color:#d97757;">Prime Athl</span></div>
  ${content}
  <div style="margin-top:32px;padding-top:16px;border-top:1px solid #eee;font-size:11px;color:#999;">Prime Athl · <a href="${PUBLIC_URL}" style="color:#d97757;">prime-athl.onrender.com</a></div>
</div>`;

const btn = (href, label) => `<p style="margin:24px 0;"><a href="${href}" style="display:inline-block;padding:12px 24px;background:#d97757;color:#fff;text-decoration:none;border-radius:10px;font-weight:600;">${label}</a></p>`;

async function sendResetEmail(toEmail, link) {
  return sendEmail({
    to: toEmail,
    subject: 'Prime Athl — Réinitialise ton mot de passe',
    html: emailBase(`
      <p>Tu as demandé à réinitialiser ton mot de passe.</p>
      ${btn(link, 'Choisir un nouveau mot de passe')}
      <p style="font-size:12px;color:#666;">Ce lien est valable <strong>1 heure</strong>. Si tu n'es pas à l'origine de cette demande, ignore ce message.</p>
      <p style="font-size:11px;color:#999;">Lien complet : ${link}</p>
    `),
  });
}

async function sendCoachNewAthleteEmail(coachEmail, athleteEmail, athleteName) {
  const safeName = escapeHtml(athleteName);
  const safeEmail = escapeHtml(athleteEmail);
  return sendEmail({
    to: coachEmail,
    subject: `Prime Athl — Nouvelle demande d'inscription : ${athleteName}`,
    html: emailBase(`
      <h2 style="font-size:20px;margin:0 0 10px;">Nouvelle demande d'inscription 🏋️</h2>
      <p><strong>${safeName}</strong> (<a href="mailto:${safeEmail}" style="color:#d97757;">${safeEmail}</a>) vient de s'inscrire et attend ton approbation.</p>
      ${btn(`${PUBLIC_URL}/Muscu.html`, 'Ouvrir Prime Athl')}
      <p style="font-size:12px;color:#666;">Connecte-toi et va dans l'onglet <strong>Coach</strong> pour approuver ou refuser sa demande.</p>
    `),
  });
}

// Demande de réinitialisation — toujours réponse 200 pour éviter l'énumération d'emails
app.post('/api/auth/forgot-password', forgotLimiter, async (req, res) => {
  try {
    const email = (req.body?.email || '').toLowerCase().trim();
    if (!email) return res.status(400).json({ error: 'email_required' });
    const u = findUserByEmail(email);
    if (u) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      u.resetTokenHash = hashToken(rawToken);
      u.resetTokenExpiry = Date.now() + RESET_TTL_MS;
      persist();
      const link = `${PUBLIC_URL}/Muscu.html?reset=${rawToken}`;
      const r = await sendResetEmail(u.email, link);
      console.log(`[reset] generated for ${u.email} sent=${r.sent}`);
    } else {
      await new Promise(r => setTimeout(r, 250));
    }
    res.json({ ok: true, message: 'Si un compte existe avec cet email, un lien de réinitialisation a été envoyé.' });
  } catch (err) {
    console.error('[forgot-password] error', err);
    res.status(500).json({ error: 'server_error' });
  }
});

// Application du nouveau mot de passe
app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!token || !password) return res.status(400).json({ error: 'token_password_required' });
    if (password.length < 8) return res.status(400).json({ error: 'password_too_short' });
    const tokenHash = hashToken(token);
    const u = Object.values(DATA.users).find(x => x.resetTokenHash === tokenHash);
    if (!u) return res.status(400).json({ error: 'invalid_or_expired_token' });
    if (!u.resetTokenExpiry || u.resetTokenExpiry < Date.now()) {
      u.resetTokenHash = null; u.resetTokenExpiry = null;
      persist();
      return res.status(400).json({ error: 'invalid_or_expired_token' });
    }
    u.passwordHash = await bcrypt.hash(password, 12);
    u.resetTokenHash = null;
    u.resetTokenExpiry = null;
    u.loginFails = [];
    u.lockedUntil = null;
    // Invalide tous les tokens existants (changement de mot de passe = déconnexion partout)
    u.tokenVersion = (u.tokenVersion || 0) + 1;
    persist();
    const newToken = signForUser(u);
    setAuthCookie(res, newToken);
    res.json({ ok: true, token: newToken, user: profileOf(u) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'reset_failed' }); }
});

// Admin : liste des resets en cours (utile si aucun provider email configuré, pour donner le lien manuellement)
app.get('/api/admin/active-resets', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const now = Date.now();
  const list = Object.values(DATA.users)
    .filter(u => u.resetTokenHash && u.resetTokenExpiry > now)
    .map(u => ({ email: u.email, expiresAt: u.resetTokenExpiry, expiresInMin: Math.round((u.resetTokenExpiry - now) / 60000) }));
  res.json({ resets: list, hasEmailProvider: !!RESEND_API_KEY });
});

// ── Marqueur d'onboarding ───────────────────────────
app.post('/api/me/onboarded', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  u.onboardedAt = Date.now();
  persist();
  res.json({ ok: true });
});

// ── Profile ─────────────────────────────────────────
app.get('/api/me', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  res.json(profileOf(u));
});

// ── Export RGPD : toutes les données personnelles de l'utilisateur ──────────
// Conforme au droit d'accès RGPD / CCPA — retourne un fichier JSON téléchargeable
app.get('/api/me/export', authRequired, (req, res) => {
  const uid = req.user.id;
  const u = DATA.users[uid];
  if (!u) return res.status(404).json({ error: 'not_found' });

  // On exclut les champs internes de sécurité (hash, tokens) jamais envoyés au client
  const { passwordHash, resetTokenHash, resetTokenExpiry, loginFails, lockedUntil, tokenVersion, ...publicUser } = u;

  const exportData = {
    exportedAt: new Date().toISOString(),
    profile: publicUser,
    sessions: Object.values(DATA.sessions).filter(s => s.userId === uid),
    weightLogs: DATA.weightLogs[uid] || [],
    nutritionLogs: DATA.nutritionLogs[uid] || {},
    freeFoodLogs: DATA.freeFoodLogs[uid] || {},
    nutritionProgram: DATA.nutritionPrograms[uid] || null,
    program: DATA.programs[uid] || null,
    savedPrograms: DATA.savedPrograms[uid] || [],
    myLibrary: DATA.myLibrary[uid] || { sessions: [], nutrition: [] },
    progressPhotos: (DATA.progressPhotos[uid] || []).map(p => ({ ...p, url: p.url?.startsWith('data:') ? '[base64 omis]' : p.url })),
    messages: Object.entries(DATA.messages)
      .filter(([key]) => key.includes(uid))
      .map(([key, msgs]) => ({ conversation: key, messages: msgs || [] })),
  };

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="prime-athl-mes-donnees-${new Date().toISOString().slice(0,10)}.json"`);
  res.send(JSON.stringify(exportData, null, 2));
});

const PROFILE_FIELDS = ['firstName','lastName','height','weight','objective','prSquat','prBench','prDeadlift'];

app.patch('/api/me', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const strFields = ['firstName','lastName','objective'];
  const numFields = { height:[50,300], weight:[20,500], prSquat:[0,1000], prBench:[0,1000], prDeadlift:[0,1000] };
  for (const k of strFields) {
    if (req.body[k] !== undefined) u[k] = String(req.body[k]).slice(0, 100);
  }
  for (const [k,[min,max]] of Object.entries(numFields)) {
    if (req.body[k] !== undefined) {
      const v = parseFloat(req.body[k]);
      if (!isNaN(v)) u[k] = Math.max(min, Math.min(max, v));
    }
  }
  // Sexe (accord grammatical des messages) — 'h' | 'f' | '' seulement.
  if (req.body.gender !== undefined) {
    const g = String(req.body.gender || '').toLowerCase();
    if (['', 'h', 'f'].includes(g)) u.gender = g;
    else return res.status(400).json({ error: 'invalid_gender' });
  }
  // Fiche « Mes objectifs » — écriture des 4 nouveaux champs, tous optionnels et validés.
  if (req.body.goalMotivation !== undefined) u.goalMotivation = String(req.body.goalMotivation).slice(0, 300);
  if (req.body.goalDeadline !== undefined) {
    const d = String(req.body.goalDeadline || '').slice(0, 10);
    if (!d || /^\d{4}-\d{2}-\d{2}$/.test(d)) u.goalDeadline = d;
    else return res.status(400).json({ error: 'invalid_deadline' });
  }
  if (req.body.goalWeeklyTarget !== undefined) {
    const n = parseInt(req.body.goalWeeklyTarget, 10);
    u.goalWeeklyTarget = isNaN(n) ? 0 : Math.max(0, Math.min(7, n));
  }
  if (req.body.goalStyle !== undefined) {
    const ok = ['','hypertrophy','powerlifting','wellness','functional','hybrid'];
    const v = String(req.body.goalStyle || '').toLowerCase().slice(0, 20);
    if (ok.includes(v)) u.goalStyle = v;
    else return res.status(400).json({ error: 'invalid_style' });
  }
  // ── Fiche « Mon Profil Coaching » — validation légère, tout optionnel ──
  // Champs texte : bornés en longueur. Champs array : max 20 items, chacun borné.
  const cpText = (key, max) => {
    if (req.body[key] !== undefined) u[key] = String(req.body[key] || '').slice(0, max);
  };
  const cpArr = (key) => {
    if (req.body[key] !== undefined) {
      const a = Array.isArray(req.body[key]) ? req.body[key] : [];
      u[key] = a.slice(0, 20).map(x => String(x || '').slice(0, 60));
    }
  };
  cpArr('cpPersonality'); cpArr('cpCoachStyle'); cpArr('cpHumor');
  cpArr('cpDrives'); cpArr('cpDontDo'); cpArr('cpNotifPrefs');
  // Relation / ton / réactions : désormais multi-select (array), comme les autres chips.
  cpArr('cpRelation'); cpArr('cpTonePreference'); cpArr('cpMissedReaction'); cpArr('cpSuccessReaction');
  cpText('cpDescribeMe', 200); cpText('cpFunnyPhrase', 300); cpText('cpPressurePhrase', 300);
  cpText('cpAvoidTopics', 300);
  cpText('cpExcusePhrase', 200); cpText('cpFavExercise', 80); cpText('cpHatedExercise', 80);
  cpText('cpWeakness', 200); cpText('cpMotivationKiller', 200); cpText('cpNickname', 60);
  cpText('cpCatchphrase', 200); cpText('cpTeaseMe', 300);
  cpText('cpMsgFrequency', 40);
  if (req.body.cpBanterLevel !== undefined) {
    const n = parseInt(req.body.cpBanterLevel, 10);
    u.cpBanterLevel = isNaN(n) ? null : Math.max(0, Math.min(5, n));
  }
  if (req.body.cpLevers !== undefined) {
    const src = req.body.cpLevers && typeof req.body.cpLevers === 'object' ? req.body.cpLevers : {};
    const out = {};
    let cnt = 0;
    for (const [k, v] of Object.entries(src)) {
      if (cnt++ >= 20) break;
      const n = parseInt(v, 10);
      if (!isNaN(n) && n >= 1 && n <= 5) out[String(k).slice(0, 40)] = n;
    }
    u.cpLevers = out;
  }
  if (req.body.avatarUrl !== undefined) {
    const v = String(req.body.avatarUrl || '').trim();
    if (!v) u.avatarUrl = '';
    else if (v.length <= 3 * 1024 * 1024 && /^(https?:\/\/|data:image\/)/.test(v)) u.avatarUrl = v;
    else return res.status(400).json({ error: 'invalid_avatar' });
  }
  persist();
  const p = profileOf(u);
  if (u.coachId) io.to('user:' + u.coachId).emit('athlete-profile-updated', { athleteId: u.id, profile: p });
  res.json(p);
});

// ── Program ─────────────────────────────────────────
app.get('/api/program', authRequired, (req, res) => {
  const p = DATA.programs[req.user.id];
  const sched = DATA.scheduledPrograms[req.user.id];
  res.json({
    ...(p || { data: {}, assignedAt: null, assignedBy: null }),
    // Charges cibles hors programme (surcharge posée par le coach sur des exos de Bibliothèque).
    targets: DATA.users[req.user.id]?.exerciseTargets || {},
    // Feedback en attente (bilan écrit du coach sur une séance passée) — inclut les charges
    // montées dans son .updates depuis la fusion des deux mécaniques.
    pendingCoachFeedback: DATA.users[req.user.id]?.pendingCoachFeedback || null,
    pendingCoachFeedbacks: pendingFeedbackList(DATA.users[req.user.id]),
    scheduleMoves: DATA.scheduleMoves[req.user.id] || {},
    // data incluse (pas juste activateOn) pour que le calendrier puisse déjà prévisualiser les
    // séances du programme en attente sur les jours à venir, avant même son activation.
    scheduledProgram: sched ? { activateOn: sched.activateOn, data: sched.data } : null,
  });
});

// Athlete uploads their own program (Excel import or manual)
app.put('/api/my-program', authRequired, (req, res) => {
  const data = req.body?.data || {};
  regroupProgramData(data);
  const ts = Date.now();
  const cleanName = typeof req.body?.fileName === 'string' ? req.body.fileName.replace(/^.*[\\/]/, '').trim().slice(0, 120) : '';
  DATA.programs[req.user.id] = { data, assignedBy: req.user.id, assignedAt: ts, fileName: cleanName };
  persist();
  res.json({ ok: true, assignedAt: ts });
});

// Programme un import Excel pour soi-même, à appliquer automatiquement à une date future — même
// logique que la version coach (PUT /api/coach/program/:athleteId/scheduled) : préparer par
// avance le programme d'un mois différent (ex: septembre) sans toucher au programme du mois en
// cours (août) avant la date choisie. Un seul programme en attente à la fois — un nouvel appel
// remplace le précédent.
app.put('/api/my-program/scheduled', authRequired, (req, res) => {
  const data = req.body?.data || {};
  regroupProgramData(data);
  const activateOn = String(req.body?.activateOn || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(activateOn)) return res.status(400).json({ error: 'invalid_date' });
  // Si la date choisie est déjà passée ou aujourd'hui, applique immédiatement — pas besoin
  // d'attendre un cycle de vérification pour un programme censé être déjà actif.
  if (activateOn <= ymd(Date.now())) {
    const ts = applyProgramToAthlete(req.user.id, data, req.user.id, req.body?.fileName);
    persist();
    return res.json({ ok: true, assignedAt: ts, scheduled: false });
  }
  DATA.scheduledPrograms[req.user.id] = { data, activateOn, assignedBy: req.user.id, scheduledAt: Date.now(), fileName: req.body?.fileName || '' };
  persist();
  res.json({ ok: true, scheduled: true, activateOn });
});

// Annule son propre programme programmé à l'avance avant qu'il ne s'active
app.delete('/api/my-program/scheduled', authRequired, (req, res) => {
  delete DATA.scheduledPrograms[req.user.id];
  persist();
  res.json({ ok: true });
});

// ── Coach ───────────────────────────────────────────
// Regroupe DATA.sessions par userId en un seul passage. Sans ça, une vue qui affiche N athlètes
// devait faire N × Object.values(DATA.sessions).filter(...) — un balayage complet de TOUTES les
// séances de TOUTE l'app, répété pour chaque athlète affiché. Avec des données réelles
// accumulées (des milliers de séances tous utilisateurs confondus), ça rendait "Mes athlètes"
// et le calendrier coach très lents, voire bloqués sur "Chargement...".
function sessionsByUserId() {
  const map = {};
  for (const s of Object.values(DATA.sessions)) {
    (map[s.userId] || (map[s.userId] = [])).push(s);
  }
  return map;
}

function libraryInfoOf(userId) {
  const sessions = DATA.sessionLibrary?.[userId]?.sessions || [];
  const names = [...new Set(sessions.map(x => String(x.sheetName || '').trim()).filter(Boolean))];
  return { libraryNames: names, librarySessions: sessions.length };
}

app.get('/api/coach/athletes', authRequired, coachOnly, (req, res) => {
  const page  = Math.max(1, parseInt(req.query.page)  || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const all = Object.values(DATA.users)
    .filter(u => u.coachId === req.user.id)
    .sort((a, b) => b.createdAt - a.createdAt);
  const total = all.length;
  const byUser = sessionsByUserId();
  const athletes = all.slice((page - 1) * limit, page * limit).map(u => {
    const p = DATA.programs[u.id];
    const sched = DATA.scheduledPrograms[u.id];
    const userSessions = byUser[u.id] || [];
    const lastSession = userSessions.reduce((m, s) => (!m || s.date > m.date) ? s : m, null);
    return {
      ...profileOf(u),
      program: p ? { data: p.data, assignedAt: p.assignedAt, fileName: p.fileName || '' } : null,
      scheduledProgram: sched ? { activateOn: sched.activateOn } : null,
      // Programme rangé dans la BIBLIOTHÈQUE de l'athlète (et non dans son calendrier « Séances ») :
      // noms des feuilles + nombre de séances, pour que la liste « Mes athlètes » affiche le nom du
      // programme où qu'il se trouve, au lieu de « pas de prog ».
      ...libraryInfoOf(u.id),
      sessionCount: userSessions.length,
      lastSessionAt: lastSession ? lastSession.date : null,
      // Onglets « Aujourd'hui » / « À commenter » de la liste coach.
      ...feedbackStats(userSessions, { tz: MOTIVATION_TZ }),
    };
  });
  res.json({ athletes, total, page, limit, pages: Math.ceil(total / limit) });
});

app.get('/api/coach/athletes/:id', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const p = DATA.programs[u.id];
  const sched = DATA.scheduledPrograms[u.id];
  const sessions = Object.values(DATA.sessions)
    .filter(s => s.userId === u.id)
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 500);
  res.json({
    ...profileOf(u),
    program: p ? { data: p.data, assignedAt: p.assignedAt, fileName: p.fileName || '' } : null,
    scheduledProgram: sched ? { data: sched.data, activateOn: sched.activateOn, scheduledAt: sched.scheduledAt } : null,
    sessions: sessions.map(s => ({ id: s.id, date: s.date, name: s.name, totalVolume: s.totalVolume, exercises: s.exercises || [], rpe: s.rpe, notes: s.notes, duration: s.duration, coachFeedback: s.coachFeedback, coachFeedbackAt: s.coachFeedbackAt, feedbackSkipped: !!s.feedbackSkipped, coachFeedbackBy: s.coachFeedbackBy || (s.coachFeedback ? coachDisplayName(DATA.users[DATA.users[s.userId]?.coachId]) : undefined), createdByCoach: !!s.createdByCoach, deload: !!s.deload, ...(s.lightReason ? { lightReason: s.lightReason } : {}), overloadApplied: !!s.overloadApplied, ...(Array.isArray(s.overloadUpdates) && s.overloadUpdates.length ? { overloadUpdates: s.overloadUpdates } : {}) })),
    scheduleMoves: DATA.scheduleMoves[u.id] || {},
    plannedSessions: DATA.plannedSessions[u.id] || {},
    pendingSessions: DATA.pendingSessions[u.id] || [],
  });
});

app.delete('/api/coach/athletes/:id', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  // Suppression complète du compte et toutes ses données
  delete DATA.users[u.id];
  delete DATA.programs[u.id];
  delete DATA.scheduledPrograms[u.id];
  delete DATA.nutritionLogs[u.id];
  delete DATA.nutritionPrograms[u.id];
  delete DATA.weightLogs[u.id];
  delete DATA.progressPhotos[u.id];
  delete DATA.scheduleMoves[u.id];
  // Supprimer les séances (keyées par sessionId, pas userId)
  for (const sid of Object.keys(DATA.sessions || {})) {
    if (DATA.sessions[sid].userId === u.id) delete DATA.sessions[sid];
  }
  // Retirer les liens de partage public de ses séances — sinon un athlète "supprimé"
  // reste consultable indéfiniment via un lien déjà distribué (Instagram, etc.).
  for (const token of Object.keys(DATA.sharedSessions || {})) {
    if (DATA.sharedSessions[token].ownerId === u.id) delete DATA.sharedSessions[token];
  }
  delete DATA.freeFoodLogs?.[u.id];
  delete DATA.savedPrograms?.[u.id];
  delete DATA.myLibrary?.[u.id];
  delete DATA.sessionLibrary?.[u.id];
  delete DATA.plannedSessions?.[u.id];
  delete DATA.pendingSessions?.[u.id];
  delete DATA.pushSubscriptions?.[u.id];
  delete DATA.messageReads?.[u.id];
  purgeUserPurchases(u.id);
  // Supprimer les messages des conversations où l'athlète participe
  for (const chatId of Object.keys(DATA.messages || {})) {
    if (chatId.includes(u.id)) delete DATA.messages[chatId];
  }
  // Retirer des invites (DATA.invites est un objet keyé par code)
  for (const code of Object.keys(DATA.invites || {})) {
    if (DATA.invites[code].usedBy === u.id) delete DATA.invites[code];
  }
  persist();
  res.json({ deleted: true });
});

// Coach creates an athlete account directly (no approval needed)
app.post('/api/coach/create-athlete', authRequired, coachOnly, async (req, res) => {
  try {
    const { email, password, firstName, lastName } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email_and_password_required' });
    if (password.length < 8) return res.status(400).json({ error: 'password_too_short', detail: 'Minimum 8 caractères.' });
    const lowEmail = email.toLowerCase().trim();
    if (findUserByEmail(lowEmail)) return res.status(409).json({ error: 'email_already_used' });

    const me = DATA.users[req.user.id];
    const id = uid();
    const u = {
      id, email: lowEmail, passwordHash: null, role: 'athlete',
      coachId: me.id,
      firstName: (firstName || '').trim(),
      lastName: (lastName || '').trim(),
      height: '', weight: '', objective: '',
      prSquat: '', prBench: '', prDeadlift: '',
      createdAt: Date.now(),
      status: 'active',
      isMainCoach: false,
      loginFails: [], lockedUntil: null,
      requestedRole: 'athlete',
      tokenVersion: 0,
    };
    // Réserve l'email avant l'await bcrypt.hash — même course possible qu'à l'inscription
    // (voir /api/auth/signup) si le coach double-clique ou crée 2 athlètes au même email.
    DATA.users[id] = u;
    u.passwordHash = await bcrypt.hash(password, 12);
    persist();
    res.json({ user: profileOf(u) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'create_athlete_failed' }); }
});

// All athletes without a coach (can be claimed by any coach)
app.get('/api/coach/available-athletes', authRequired, coachOnly, (req, res) => {
  const page  = Math.max(1, parseInt(req.query.page)  || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const all = Object.values(DATA.users)
    .filter(u => u.role === 'athlete' && !u.coachId)
    .sort((a, b) => b.createdAt - a.createdAt);
  const total = all.length;
  // Même correctif que /api/coach/athletes (voir sessionsByUserId ci-dessus) : un seul passage
  // sur DATA.sessions au lieu d'un Object.values(DATA.sessions).filter(...) par athlète affiché.
  // Cet endpoint est appelé en parallèle de /api/coach/athletes par le "Mes athlètes" du coach —
  // resté sur l'ancien pattern, il continuait à bloquer toute la page sur "Chargement..." même
  // après le correctif de l'autre endpoint.
  const byUser = sessionsByUserId();
  const list = all.slice((page - 1) * limit, page * limit).map(u => {
    const p = DATA.programs[u.id];
    const userSessions = byUser[u.id] || [];
    const lastSession = userSessions.reduce((m, s) => (!m || s.date > m.date) ? s : m, null);
    return {
      ...profileOf(u),
      sessionCount: userSessions.length,
      lastSessionAt: lastSession ? lastSession.date : null,
      hasProgram: !!p,
    };
  });
  res.json({ athletes: list, total, page, limit, pages: Math.ceil(total / limit) });
});

// Coach claims an unassigned athlete (links coachId)
app.post('/api/coach/claim/:athleteId', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.athleteId];
  if (!u || u.role !== 'athlete') return res.status(404).json({ error: 'not_found' });
  if (u.coachId && u.coachId !== req.user.id) return res.status(403).json({ error: 'already_coached' });
  u.coachId = req.user.id;
  persist();
  // Notify athlete that they got a coach
  io.to('user:' + u.id).emit('my-profile-updated', { profile: profileOf(u) });
  res.json({ ok: true, profile: profileOf(u) });
});

// Coach edits athlete profile fields (firstName, lastName, height, weight, objective, PRs)
// Peut aussi modifier email et password
app.patch('/api/coach/athletes/:id', authRequired, coachOnly, async (req, res) => {
  try {
    const u = DATA.users[req.params.id];
    if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
    for (const k of PROFILE_FIELDS) {
      if (req.body[k] !== undefined) {
        const val = String(req.body[k]).slice(0, 100);
        if (['height','weight','prSquat','prBench','prDeadlift'].includes(k)) {
          const n = parseFloat(val);
          u[k] = isNaN(n) ? '' : String(Math.max(0, Math.min(999, n)));
        } else {
          u[k] = val;
        }
      }
    }
    // Citations de mindset personnalisées : le COACH seul les pose (liste vide = retour aux phrases génériques).
    if (req.body.mindsetPhrases !== undefined) {
      const ph = sanitizePhrases(req.body.mindsetPhrases);
      if (ph === null) return res.status(400).json({ error: 'invalid_mindset_phrases' });
      u.mindsetPhrases = ph;
    }
    if (req.body.email) {
      const newEmail = req.body.email.toLowerCase().trim();
      const existing = findUserByEmail(newEmail);
      if (existing && existing.id !== u.id) return res.status(409).json({ error: 'email_already_used' });
      u.email = newEmail;
    }
    if (req.body.password) {
      if (req.body.password.length < 8) return res.status(400).json({ error: 'password_too_short', detail: 'Minimum 8 caractères.' });
      u.passwordHash = await bcrypt.hash(req.body.password, 12);
    }
    // Durée d'accès à l'application. `accessDays` = nombre de jours à partir de maintenant.
    //  · N ≥ 1   → accessExpiresAt = maintenant + N jours (fenêtre d'accès)
    //  · 0/null/'' → accès illimité (on efface la date)
    if (req.body.accessDays !== undefined) {
      const raw = req.body.accessDays;
      if (raw === null || raw === '' || raw === 0 || raw === '0') {
        u.accessExpiresAt = null;
      } else {
        const n = parseInt(raw, 10);
        if (isNaN(n) || n < 1 || n > 3650) return res.status(400).json({ error: 'invalid_access_days', detail: '1 à 3650 jours.' });
        u.accessExpiresAt = new Date(Date.now() + n * 86400000).toISOString();
      }
    }
    persist();
    const p = profileOf(u);
    io.to('user:' + u.id).emit('my-profile-updated', { profile: p });
    res.json(p);
  } catch (e) { res.status(500).json({ error: 'update_failed' }); }
});

// Coach resets athlete data (profile / program / history)
app.post('/api/coach/athletes/:id/reset', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const opts = req.body || {};
  if (opts.profile) {
    for (const k of PROFILE_FIELDS) u[k] = '';
  }
  if (opts.history) {
    for (const sid of Object.keys(DATA.sessions)) {
      if (DATA.sessions[sid].userId === u.id) delete DATA.sessions[sid];
    }
  }
  if (opts.program) {
    delete DATA.programs[u.id];
    delete DATA.scheduleMoves[u.id];
    // Sinon un programme programmé à l'avance (cf. scheduledPrograms) survit au reset et
    // "ressuscite" tout seul à sa date d'activation, contredisant l'action du coach.
    delete DATA.scheduledPrograms[u.id];
    io.to('user:' + u.id).emit('program-updated', { data: {}, assignedAt: null });
    io.to('user:' + u.id).emit('schedule-moves-updated', { scheduleMoves: {} });
  }
  persist();
  const p = profileOf(u);
  io.to('user:' + u.id).emit('my-profile-updated', { profile: p });
  res.json({ ok: true, profile: p });
});

// Coach deletes athlete's program (Excel import wipe)
app.delete('/api/coach/program/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  delete DATA.programs[req.params.athleteId];
  delete DATA.scheduleMoves[req.params.athleteId];
  delete DATA.scheduledPrograms[req.params.athleteId];
  persist();
  io.to('user:' + req.params.athleteId).emit('program-updated', { data: {}, assignedAt: null });
  io.to('user:' + req.params.athleteId).emit('schedule-moves-updated', { scheduleMoves: {} });
  res.json({ ok: true });
});

// Coach deletes athlete's nutrition plan
app.delete('/api/coach/nutrition/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  delete DATA.nutritionPrograms[req.params.athleteId];
  persist();
  io.to('user:' + req.params.athleteId).emit('nutrition-updated', { plan: null, assignedAt: null });
  res.json({ ok: true });
});

// ── Programmes archivés ────────────────────────────────────────
// Sauvegarder le programme courant en archive
app.post('/api/my-program/save', authRequired, (req, res) => {
  const p = DATA.programs[req.user.id];
  if (!p || !p.data || !Object.keys(p.data).length) return res.status(400).json({ error: 'no_program' });
  const id = uid();
  const name = req.body?.name || ('Programme ' + new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }));
  if (!DATA.savedPrograms[req.user.id]) DATA.savedPrograms[req.user.id] = [];
  DATA.savedPrograms[req.user.id].unshift({ id, name, savedAt: Date.now(), data: p.data });
  // Garder max 5 archives par utilisateur
  if (DATA.savedPrograms[req.user.id].length > 5) DATA.savedPrograms[req.user.id] = DATA.savedPrograms[req.user.id].slice(0, 5);
  persist();
  res.json({ ok: true, id });
});

// Lister les programmes archivés
app.get('/api/my-program/saved', authRequired, (req, res) => {
  const saved = (DATA.savedPrograms[req.user.id] || []).map(s => ({
    id: s.id, name: s.name, savedAt: s.savedAt,
    sheets: Object.keys(s.data || {}),
    dayCount: Object.values(s.data || {}).reduce((n, sheet) => n + Object.keys(sheet).length, 0),
  }));
  res.json(saved);
});

// Récupérer un programme archivé complet (pour le voir ou le dupliquer)
app.get('/api/my-program/saved/:id', authRequired, (req, res) => {
  const saved = (DATA.savedPrograms[req.user.id] || []).find(s => s.id === req.params.id);
  if (!saved) return res.status(404).json({ error: 'not_found' });
  res.json(saved);
});

// Supprimer un programme archivé
app.delete('/api/my-program/saved/:id', authRequired, (req, res) => {
  if (!DATA.savedPrograms[req.user.id]) return res.json({ ok: true });
  DATA.savedPrograms[req.user.id] = DATA.savedPrograms[req.user.id].filter(s => s.id !== req.params.id);
  persist();
  res.json({ ok: true });
});

// Restaurer (dupliquer) un programme archivé en programme courant
app.post('/api/my-program/restore/:id', authRequired, (req, res) => {
  const saved = (DATA.savedPrograms[req.user.id] || []).find(s => s.id === req.params.id);
  if (!saved) return res.status(404).json({ error: 'not_found' });
  const ts = Date.now();
  DATA.programs[req.user.id] = { data: saved.data, assignedBy: req.user.id, assignedAt: ts };
  persist();
  io.to('user:' + req.user.id).emit('program-updated', { data: saved.data, assignedAt: ts });
  res.json({ ok: true, assignedAt: ts });
});

// User deletes their OWN program / nutrition (coach for himself)
app.delete('/api/my-program', authRequired, (req, res) => {
  delete DATA.programs[req.user.id];
  persist();
  io.to('user:' + req.user.id).emit('program-updated', { data: {}, assignedAt: null });
  res.json({ ok: true });
});
app.delete('/api/my-nutrition', authRequired, (req, res) => {
  delete DATA.nutritionPrograms[req.user.id];
  persist();
  io.to('user:' + req.user.id).emit('nutrition-updated', { plan: null, assignedAt: null });
  res.json({ ok: true });
});

// Assigne effectivement un programme à un athlète (auto-archive l'ancien, notifie).
// Partagé entre l'assignation immédiate (PUT ci-dessous) et l'activation automatique
// d'un programme programmé à l'avance (cf. activateScheduledPrograms plus bas).
function applyProgramToAthlete(athleteId, data, assignedBy, fileName) {
  const ts = Date.now();
  const prev = DATA.programs[athleteId];
  if (prev && prev.data && Object.keys(prev.data).length > 0) {
    if (!DATA.savedPrograms[athleteId]) DATA.savedPrograms[athleteId] = [];
    const already = DATA.savedPrograms[athleteId];
    const autoName = (prev.fileName && String(prev.fileName).trim()) || ('Programme du ' + new Date(prev.assignedAt || ts).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }));
    already.unshift({ id: Date.now().toString(36) + 'a', name: autoName, savedAt: Date.now(), data: prev.data });
    if (already.length > 5) DATA.savedPrograms[athleteId] = already.slice(0, 5);
  }
  // fileName = nom du fichier Excel importé, pour que le coach repère d'un coup d'œil quel
  // programme est assigné. Nettoyé (pas de chemin, longueur bornée).
  const cleanName = typeof fileName === 'string' ? fileName.replace(/^.*[\\/]/, '').trim().slice(0, 120) : '';
  DATA.programs[athleteId] = { data, assignedBy, assignedAt: ts, fileName: cleanName };
  delete DATA.scheduleMoves[athleteId];
  io.to('user:' + athleteId).emit('program-updated', { data, assignedAt: ts });
  io.to('user:' + athleteId).emit('schedule-moves-updated', { scheduleMoves: {} });
  // Auto-import (l'utilisateur importe son propre programme, cf. /api/my-program/scheduled) :
  // pas de notif "ton coach t'a assigné..." puisque c'est la même personne, ça n'aurait aucun sens.
  if (assignedBy !== athleteId) {
    const coachName = coachDisplayName(DATA.users[assignedBy]);
    pushToUser(athleteId, { title: '💪 Nouveau programme', body: `${coachName} t'a assigné un nouveau programme d'entraînement`, url: '/Muscu.html' });
  }
  return ts;
}

// Active tout programme programmé à l'avance dont la date d'activation est atteinte —
// appelé au démarrage et périodiquement (cf. setInterval de nettoyage plus haut), pas de
// précision à la minute près nécessaire (c'est une date, pas une heure).
function activateScheduledPrograms() {
  let activated = 0;
  const todayStr = ymd(Date.now());
  for (const athleteId of Object.keys(DATA.scheduledPrograms || {})) {
    const sched = DATA.scheduledPrograms[athleteId];
    if (!sched || !sched.activateOn || sched.activateOn > todayStr) continue;
    applyProgramToAthlete(athleteId, sched.data, sched.assignedBy, sched.fileName);
    delete DATA.scheduledPrograms[athleteId];
    activated++;
  }
  if (activated > 0) persist();
  return activated;
}

app.put('/api/coach/program/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const data = req.body?.data || {};
  regroupProgramData(data);
  const ts = applyProgramToAthlete(req.params.athleteId, data, req.user.id, req.body?.fileName);
  persist();
  res.json({ ok: true, assignedAt: ts });
});

// Programme un import Excel pour qu'il s'applique automatiquement à une date future (ex:
// préparer le programme de septembre à l'avance sans toucher à celui d'août en cours). Un seul
// programme en attente à la fois par athlète — un nouvel appel remplace le précédent.
app.put('/api/coach/program/:athleteId/scheduled', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const data = req.body?.data || {};
  regroupProgramData(data);
  const activateOn = String(req.body?.activateOn || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(activateOn)) return res.status(400).json({ error: 'invalid_date' });
  // Si la date choisie est déjà passée ou aujourd'hui, applique immédiatement — pas besoin
  // d'attendre un cycle de vérification pour un programme censé être déjà actif.
  if (activateOn <= ymd(Date.now())) {
    const ts = applyProgramToAthlete(req.params.athleteId, data, req.user.id, req.body?.fileName);
    persist();
    return res.json({ ok: true, assignedAt: ts, scheduled: false });
  }
  DATA.scheduledPrograms[req.params.athleteId] = { data, activateOn, assignedBy: req.user.id, scheduledAt: Date.now(), fileName: req.body?.fileName || '' };
  persist();
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  const dateLabel = new Date(ymdToLocal(activateOn)).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
  pushToUser(req.params.athleteId, { title: '📅 Programme prévu', body: `${coachName} a programmé un nouveau programme pour le ${dateLabel}`, url: '/Muscu.html' });
  res.json({ ok: true, scheduled: true, activateOn });
});

// Annule un programme programmé à l'avance avant qu'il ne s'active
app.delete('/api/coach/program/:athleteId/scheduled', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  delete DATA.scheduledPrograms[req.params.athleteId];
  persist();
  res.json({ ok: true });
});

// ── Déplacement ponctuel d'une séance (occurrence unique, pas le programme récurrent) ──
const JS_TO_DAY_FR = ['DIMANCHE', 'LUNDI', 'MARDI', 'MERCREDI', 'JEUDI', 'VENDREDI', 'SAMEDI'];
function programDayNamesOf(athleteId) {
  const p = DATA.programs[athleteId];
  const s = new Set();
  Object.values(p?.data || {}).forEach(sheet => Object.keys(sheet).forEach(d => s.add(d)));
  return s;
}

app.post('/api/coach/athletes/:athleteId/schedule-moves', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const { fromDate, toDate, force } = req.body || {};
  if (!fromDate || !toDate || !/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    return res.status(400).json({ error: 'invalid_dates' });
  }
  if (fromDate === toDate) return res.status(400).json({ error: 'same_date' });

  const dayNames = programDayNamesOf(req.params.athleteId);
  if (!DATA.scheduleMoves[req.params.athleteId]) DATA.scheduleMoves[req.params.athleteId] = {};
  const moves = DATA.scheduleMoves[req.params.athleteId];

  const r = applyMove(moves, { fromDate, toDate, force, dayNames, dayOf: ds => JS_TO_DAY_FR[new Date(ds + 'T12:00:00').getDay()], movedBy: req.user.id });
  if (r.error === 'no_session_on_date') return res.status(400).json({ error: r.error });
  if (r.error) return res.status(409).json({ error: r.error });
  persist();

  io.to('user:' + req.params.athleteId).emit('schedule-moves-updated', { scheduleMoves: moves });
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  const fmtDate = ds => new Date(ds + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  pushToUser(req.params.athleteId, { title: '📅 Séance déplacée', body: r.swapped ? `${coachName} a échangé tes séances du ${fmtDate(fromDate)} et du ${fmtDate(toDate)}` : `${coachName} a déplacé ta séance au ${fmtDate(toDate)}`, url: '/Muscu.html' });

  res.json({ ok: true, scheduleMoves: moves });
});

app.delete('/api/coach/athletes/:athleteId/schedule-moves/:date', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const moves = DATA.scheduleMoves[req.params.athleteId] || {};
  const cr = cancelMove(moves, req.params.date);
  if (cr.error) return res.status(404).json({ error: cr.error });
  persist();
  io.to('user:' + req.params.athleteId).emit('schedule-moves-updated', { scheduleMoves: moves });
  res.json({ ok: true, scheduleMoves: moves });
});

// ── Bibliothèque de séances (coach → athlète) ────────────────────────────────
// Le coach importe le même Excel mais les jours deviennent des séances
// indépendantes dans une bibliothèque — sans calendrier.

// Fusionne un nouveau lot de séances (ex: réimport Excel) dans la bibliothèque existante :
// une séance du nouveau lot dont le nom correspond (insensible à la casse/espaces) à une séance
// déjà présente remplace son contenu (exercices/sheetName/category) en conservant son id d'origine
// — les autres séances déjà présentes restent inchangées. Les séances sans correspondance sont
// ajoutées à la suite.
function mergeLibrarySessions(existing, incoming) {
  const normName = s => String(s || '').trim().toLowerCase();
  // Clé composite nom + sheetName : deux séances de feuilles différentes avec le même nom
  // (ex: "HAUT DU CORPS : DOS" dans "AOUT" ET dans "SEPTEMBRE") sont des séances distinctes,
  // pas des doublons — sans le sheetName, la 2e écrasait la 1re et l'athlète perdait une séance.
  const mergeKey = s => normName(s.name) + '|||' + (s.sheetName || '').trim().toLowerCase();
  const byKey = new Map((existing || []).map(s => [mergeKey(s), s]));
  for (const s of incoming) {
    const key = mergeKey(s);
    const old = byKey.get(key);
    byKey.set(key, old ? { ...old, name: s.name, sheetName: s.sheetName, category: s.category, exercises: s.exercises } : s);
  }
  return [...byKey.values()];
}

app.put('/api/coach/session-library/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const incoming = req.body?.sessions;
  if (!Array.isArray(incoming)) return res.status(400).json({ error: 'sessions_required' });
  const merge = req.body?.mode === 'merge';
  const existing = DATA.sessionLibrary[req.params.athleteId]?.sessions || [];
  // 200 séances est déjà très généreux pour une bibliothèque à la carte — évite une croissance
  // non bornée si la fusion est utilisée en boucle sur des fichiers aux noms toujours différents.
  const sessions = (merge ? mergeLibrarySessions(existing, incoming) : incoming).slice(0, 200);
  const ts = Date.now();
  DATA.sessionLibrary[req.params.athleteId] = { sessions, assignedBy: req.user.id, assignedAt: ts };
  persist();
  io.to('user:' + req.params.athleteId).emit('session-library-updated', { sessions, assignedAt: ts });
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  pushToUser(req.params.athleteId, { title: '📚 Bibliothèque mise à jour', body: `${coachName} t'a partagé ${sessions.length} séance${sessions.length > 1 ? 's' : ''} dans ta bibliothèque`, url: '/Muscu.html' });
  res.json({ ok: true, assignedAt: ts, count: sessions.length });
});

app.get('/api/session-library', authRequired, (req, res) => {
  const lib = DATA.sessionLibrary[req.user.id];
  res.json(lib || { sessions: [], assignedAt: null, assignedBy: null });
});

app.patch('/api/session-library/swap', authRequired, (req, res) => {
  const from = parseInt(req.body?.from, 10);
  const to = parseInt(req.body?.to, 10);
  const lib = DATA.sessionLibrary[req.user.id];
  if (!lib || !lib.sessions) return res.json({ ok: false });
  const arr = lib.sessions;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= arr.length || to >= arr.length) return res.status(400).json({ error: 'out_of_range' });
  [arr[from], arr[to]] = [arr[to], arr[from]];
  persist();
  res.json({ ok: true });
});

app.get('/api/coach/session-library-for/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const lib = DATA.sessionLibrary[req.params.athleteId];
  res.json(lib || { sessions: [], assignedAt: null, assignedBy: null });
});

app.delete('/api/coach/session-library/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  delete DATA.sessionLibrary[req.params.athleteId];
  persist();
  io.to('user:' + req.params.athleteId).emit('session-library-updated', { sessions: [], assignedAt: null });
  res.json({ ok: true });
});

// ── Bibliothèque personnelle (programmes/plans générés par l'IA et importés) ─
const MY_LIBRARY_CAP = 10;

app.get('/api/my-library', authRequired, (req, res) => {
  const lib = DATA.myLibrary[req.user.id] || { sessions: [], nutrition: [] };
  res.json({ sessions: lib.sessions || [], nutrition: lib.nutrition || [] });
});

app.post('/api/my-library/sessions', authRequired, (req, res) => {
  const { name, muscles, tip, exercises } = req.body || {};
  if (!Array.isArray(exercises) || exercises.length === 0) return res.status(400).json({ error: 'exercises_required' });
  if (!DATA.myLibrary[req.user.id]) DATA.myLibrary[req.user.id] = { sessions: [], nutrition: [] };
  const lib = DATA.myLibrary[req.user.id];
  const id = uid();
  lib.sessions.unshift({ id, name: name || 'Programme IA', muscles: muscles || '', tip: tip || '', exercises, savedAt: Date.now() });
  if (lib.sessions.length > MY_LIBRARY_CAP) lib.sessions = lib.sessions.slice(0, MY_LIBRARY_CAP);
  persist();
  res.json({ ok: true, id });
});

app.delete('/api/my-library/sessions/:id', authRequired, (req, res) => {
  const lib = DATA.myLibrary[req.user.id];
  if (lib) { lib.sessions = (lib.sessions || []).filter(s => s.id !== req.params.id); persist(); }
  res.json({ ok: true });
});

app.patch('/api/my-library/sessions/swap', authRequired, (req, res) => {
  const from = parseInt(req.body?.from, 10);
  const to = parseInt(req.body?.to, 10);
  const lib = DATA.myLibrary[req.user.id];
  if (!lib || !lib.sessions) return res.json({ ok: false });
  const arr = lib.sessions;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= arr.length || to >= arr.length) return res.status(400).json({ error: 'out_of_range' });
  [arr[from], arr[to]] = [arr[to], arr[from]];
  persist();
  res.json({ ok: true });
});

app.post('/api/my-library/nutrition', authRequired, (req, res) => {
  const { name, plan } = req.body || {};
  if (!plan || !plan.days) return res.status(400).json({ error: 'plan_required' });
  if (!DATA.myLibrary[req.user.id]) DATA.myLibrary[req.user.id] = { sessions: [], nutrition: [] };
  const lib = DATA.myLibrary[req.user.id];
  const id = uid();
  lib.nutrition.unshift({ id, name: name || 'Plan nutrition IA', plan, savedAt: Date.now() });
  if (lib.nutrition.length > MY_LIBRARY_CAP) lib.nutrition = lib.nutrition.slice(0, MY_LIBRARY_CAP);
  persist();
  res.json({ ok: true, id });
});

app.delete('/api/my-library/nutrition/:id', authRequired, (req, res) => {
  const lib = DATA.myLibrary[req.user.id];
  if (lib) { lib.nutrition = (lib.nutrition || []).filter(n => n.id !== req.params.id); persist(); }
  res.json({ ok: true });
});

// Coach : lire la bibliothèque personnelle d'un athlète
app.get('/api/coach/athletes/:id/my-library', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.id];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const lib = DATA.myLibrary[req.params.id];
  res.json(lib || { sessions: [], nutrition: [] });
});

// ── Planned sessions (calendar) ─────────────────────
app.get('/api/planned-sessions', authRequired, (req, res) => {
  const ps = DATA.plannedSessions[req.user.id] || {};
  res.json(ps);
});

app.post('/api/planned-sessions', authRequired, (req, res) => {
  const { date, session } = req.body || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !session) return res.status(400).json({ error: 'missing_fields' });
  if (!DATA.plannedSessions[req.user.id]) DATA.plannedSessions[req.user.id] = {};
  if (!DATA.plannedSessions[req.user.id][date]) DATA.plannedSessions[req.user.id][date] = [];
  DATA.plannedSessions[req.user.id][date].push(session);
  persist();
  res.json(DATA.plannedSessions[req.user.id]);
});

app.delete('/api/planned-sessions/:date/:index', authRequired, (req, res) => {
  const { date, index } = req.params;
  const idx = parseInt(index, 10);
  const userPlanned = DATA.plannedSessions[req.user.id];
  if (!userPlanned || !userPlanned[date] || !userPlanned[date][idx]) {
    return res.status(404).json({ error: 'not_found' });
  }
  userPlanned[date].splice(idx, 1);
  if (userPlanned[date].length === 0) delete userPlanned[date];
  persist();
  res.json(DATA.plannedSessions[req.user.id]);
});

// Coach planifie une séance (copiée/éditée) pour un athlète à une date précise —
// l'athlète la retrouve comme "planifiée" et la démarre lui-même quand il l'atteint.
app.post('/api/coach/athletes/:athleteId/planned-sessions', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const { date, session } = req.body || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !session) return res.status(400).json({ error: 'missing_fields' });
  if (!DATA.plannedSessions[req.params.athleteId]) DATA.plannedSessions[req.params.athleteId] = {};
  if (!DATA.plannedSessions[req.params.athleteId][date]) DATA.plannedSessions[req.params.athleteId][date] = [];
  DATA.plannedSessions[req.params.athleteId][date].push(session);
  persist();
  io.to('user:' + req.params.athleteId).emit('planned-sessions-updated', { plannedSessions: DATA.plannedSessions[req.params.athleteId] });
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  const fmtDate = ds => new Date(ds + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  pushToUser(req.params.athleteId, { title: '📅 Nouvelle séance prévue', body: `${coachName} t'a planifié "${session.name || 'une séance'}" le ${fmtDate(date)}`, url: '/Muscu.html' });
  res.json({ ok: true, plannedSessions: DATA.plannedSessions[req.params.athleteId] });
});

app.delete('/api/coach/athletes/:athleteId/planned-sessions/:date/:index', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const { date, index } = req.params;
  const idx = parseInt(index, 10);
  const athletePlanned = DATA.plannedSessions[req.params.athleteId];
  if (!athletePlanned || !athletePlanned[date] || !athletePlanned[date][idx]) {
    return res.status(404).json({ error: 'not_found' });
  }
  athletePlanned[date].splice(idx, 1);
  if (athletePlanned[date].length === 0) delete athletePlanned[date];
  persist();
  io.to('user:' + req.params.athleteId).emit('planned-sessions-updated', { plannedSessions: athletePlanned });
  res.json({ ok: true, plannedSessions: athletePlanned });
});

// ── Coach: séances "en attente" (créées mais ni validées ni planifiées) ──────────
// Le coach construit une séance (via "Créer séance") et la met de côté sans lui donner de date
// ni la marquer comme faite : il la retrouve dans la fiche athlète pour la planifier ou la
// valider plus tard. Stockage à plat par athlète (pas de clé date, contrairement à
// plannedSessions), chaque entrée porte son propre id.
app.post('/api/coach/athletes/:athleteId/pending-sessions', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const { session } = req.body || {};
  if (!session || !Array.isArray(session.exercises)) return res.status(400).json({ error: 'missing_fields' });
  if (!DATA.pendingSessions[req.params.athleteId]) DATA.pendingSessions[req.params.athleteId] = [];
  const entry = {
    id: 'pend-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    name: (typeof session.name === 'string' && session.name.trim() ? session.name : 'Séance').slice(0, 120),
    muscles: typeof session.muscles === 'string' ? session.muscles.slice(0, 80) : '',
    exercises: session.exercises.slice(0, 50).map(sanitizeCoachExercise),
    totalVolume: Math.max(0, Math.min(1e7, parseFloat(session.totalVolume) || 0)),
    duration: Math.max(0, parseInt(session.duration) || 0),
    createdAt: Date.now(),
  };
  DATA.pendingSessions[req.params.athleteId].push(entry);
  persist();
  res.json({ ok: true, pendingSessions: DATA.pendingSessions[req.params.athleteId] });
});

app.delete('/api/coach/athletes/:athleteId/pending-sessions/:id', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const list = DATA.pendingSessions[req.params.athleteId] || [];
  const idx = list.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not_found' });
  list.splice(idx, 1);
  if (list.length === 0) delete DATA.pendingSessions[req.params.athleteId];
  persist();
  res.json({ ok: true, pendingSessions: DATA.pendingSessions[req.params.athleteId] || [] });
});

// ── Coach: invites ──────────────────────────────────
app.post('/api/coach/invites', authRequired, coachOnly, (req, res) => {
  const code = inviteCode();
  DATA.invites[code] = { code, coachId: req.user.id, used: false, createdAt: Date.now() };
  persist();
  res.json({ code });
});

app.get('/api/coach/invites', authRequired, coachOnly, (req, res) => {
  const list = Object.values(DATA.invites)
    .filter(i => i.coachId === req.user.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 50)
    .map(i => ({ code: i.code, used: i.used, createdAt: i.createdAt }));
  res.json(list);
});

app.delete('/api/coach/invites/:code', authRequired, coachOnly, (req, res) => {
  const inv = DATA.invites[req.params.code];
  if (!inv || inv.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  if (inv.used) return res.status(400).json({ error: 'already_used' });
  delete DATA.invites[req.params.code];
  persist();
  res.json({ ok: true });
});

// ── Sessions ────────────────────────────────────────
app.get('/api/sessions', authRequired, (req, res) => {
  const target = req.query.userId || req.user.id;
  if (target !== req.user.id) {
    if (req.user.role !== 'coach') return res.status(403).json({ error: 'forbidden' });
    const a = DATA.users[target];
    if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  }
  const list = Object.values(DATA.sessions)
    .filter(s => s.userId === target)
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 500)
    // deload / overloadApplied : drapeaux persistés côté serveur qu'il FAUT renvoyer, sinon le
    // récap relu depuis l'historique perd l'info « semaine de décharge » (et réaffiche une alerte
    // de recul au lieu du bandeau neutre), et la montée de charge déjà validée se re-propose.
    .map(s => ({ id: s.id, date: s.date, name: s.name, totalVolume: s.totalVolume, exercises: s.exercises || [], rpe: s.rpe, notes: s.notes, duration: s.duration, coachFeedback: s.coachFeedback, coachFeedbackAt: s.coachFeedbackAt, feedbackSkipped: !!s.feedbackSkipped, coachFeedbackBy: s.coachFeedbackBy || (s.coachFeedback ? coachDisplayName(DATA.users[DATA.users[s.userId]?.coachId]) : undefined), createdByCoach: !!s.createdByCoach, deload: !!s.deload, ...(s.lightReason ? { lightReason: s.lightReason } : {}), overloadApplied: !!s.overloadApplied, ...(Array.isArray(s.overloadUpdates) && s.overloadUpdates.length ? { overloadUpdates: s.overloadUpdates } : {}) }));
  res.json(list);
});

// Styles d'exercice valides (système de tag ex.style — séances importées Excel / propres à
// l'athlète). Partagé avec les endpoints de séance créée/éditée par le coach ci-dessous.
const VALID_EX_STYLES = ['SUPERSET', 'TRISET', 'ABDOS', 'CARDIO'];

// Exercice unilatéral : marqué comme tel OU « unilatéral » dans le nom (même règle que l'appli, isUnilateralEx). Sans ça,
// une séance enregistrée sans le marquage (ancienne version de l'appli en cache, import, correction) perdait les reps
// par côté : le récap affichait « G0 D0 » à côté d'un volume calculé sur le total.
function isUnilateralExercise(e) {
  if (!e) return false;
  if (e.unilateral) return true;
  return /UNILAT/.test(String(e.name || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
}
// reps = somme G + D quand les deux côtés sont renseignés (le volume et les stats lisent `reps`).
function unilateralTotal(repsL, repsR, reps) {
  return repsL + repsR > 0 ? repsL + repsR : reps;
}

// Sanitize un exercice pour les séances créées/éditées par le coach (POST .../sessions et PATCH
// .../sessions/:id) — factorisé pour que les deux endpoints restent en phase. Accepte les DEUX
// systèmes de tag qui coexistent selon l'origine de l'exercice : groupType+groupId (créé en
// direct par le coach) et style (hérité d'un import Excel/programme athlète, ex: un exercice
// d'une séance importée que le coach corrige ensuite) — sans ça, éditer une séance qui portait
// style/holdSeconds/restSeconds/cardio les effaçait silencieusement et définitivement.
function sanitizeCoachExercise(e) {
  const style = VALID_EX_STYLES.includes(e.style) ? e.style : undefined;
  const isCardio = e.groupType === 'cardio' || style === 'CARDIO';
  return {
    name: String(e.name || '').trim().slice(0, 120), muscle: e.muscle || '',
    ...(e.dropSet ? { dropSet: true } : {}),
    brand: e.brand ? String(e.brand).slice(0, 60) : '',
    groupId: e.groupId ? String(e.groupId).slice(0, 40) : '',
    groupType: ['classic', 'superset', 'triset', 'cardio'].includes(e.groupType) ? e.groupType : 'classic',
    ...(style ? { style } : {}),
    // Libellé de circuit / échauffement ("CIRCUIT 2", "ÉCHAUFFEMENT") : sans lui, les circuits d'une
    // séance importée Excel étaient fondus en un seul bloc dans le récap enregistré.
    ...(e.block ? { block: String(e.block).slice(0, 40) } : {}),
    // Fourchette de reps cible conservée (comme POST /api/sessions) pour la détection de surcharge.
    ...(e.repsStr ? { repsStr: String(e.repsStr).slice(0, 20) } : {}),
    // Exercice unilatéral (un bras/une jambe à la fois) : chaque série porte alors un côté
    // (G/D) pour distinguer les répétitions par membre plutôt qu'un total agrégé.
    ...(isUnilateralExercise(e) ? { unilateral: true } : {}),
    ...(!isCardio && e.restSeconds ? { restSeconds: Math.max(0, Math.min(1200, parseInt(e.restSeconds) || 0)) } : {}),
    ...(!isCardio && e.holdSeconds ? { holdSeconds: Math.max(0, Math.min(600, parseInt(e.holdSeconds) || 0)) } : {}),
    sets: (e.sets || []).map(s => {
      const uniEx = isUnilateralExercise(e);
      const repsL = uniEx ? Math.max(0, Math.min(200, parseInt(s.repsL) || 0)) : 0;
      const repsR = uniEx ? Math.max(0, Math.min(200, parseInt(s.repsR) || 0)) : 0;
      // Une séance créée/importée/corrigée par le coach représente un travail RÉALISÉ, pas un
      // template : chaque série renseignée (charge, reps, ou G/D en unilatéral) doit compter comme
      // « faite » (done:true), sinon toutes les surfaces qui filtrent sur `done` (récap, stats,
      // comparatif entre séances de même nom) l'ignorent et affichent « 0 kg / 0 série » alors
      // que le volume total est correct. On honore un `done` déjà présent, sinon on le déduit des
      // données saisies ; une série totalement vide (placeholder) reste non faite.
      const logged = s.done === true || (+s.reps || 0) > 0 || (+s.weight || 0) > 0 || repsL > 0 || repsR > 0 || (isCardio && (+s.distance || 0) > 0);
      return {
        weight: +s.weight || 0, reps: uniEx ? unilateralTotal(repsL, repsR, +s.reps || 0) : (+s.reps || 0), rest: +s.rest || 0,
        // Unilatéral : G et D se renseignent sur la MÊME série (pas deux séries distinctes) —
        // reps ci-dessus reste la somme des deux, pour que le volume/les stats existants
        // continuent de fonctionner sans rien changer ailleurs.
        ...(uniEx ? { repsL, repsR } : {}),
        // Drop set : rang du palier dans la série (0 = départ, 1 = drop 1…).
        ...(e.dropSet && (+s.dropStep || 0) >= 0 ? { dropStep: Math.max(0, Math.min(9, parseInt(s.dropStep) || 0)) } : {}),
        ...(logged ? { done: true } : {}),
        ...(isCardio && (+s.distance || 0) > 0 ? { distance: Math.max(0, Math.min(100000, Math.round(+s.distance) || 0)) } : {}),
        ...(s.note ? { note: String(s.note).slice(0, 200) } : {}),
      };
    }),
    cardio: isCardio && e.cardio ? {
      vitesse: String(e.cardio.vitesse ?? '').slice(0, 20),
      inclinaison: String(e.cardio.inclinaison ?? '').slice(0, 20),
      duree: String(e.cardio.duree ?? '').slice(0, 20),
      distance: String(e.cardio.distance ?? '').slice(0, 20),
    } : null,
  };
}

// Normalisation d'un nom d'exercice pour comparer/mapper indépendamment de la casse et des accents.
const normExName = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
// Cibles de charge posées par le coach pour des exercices HORS programme assigné (séances lancées
// depuis la Bibliothèque, ou athlète sans programme) : a.exerciseTargets = { normName: { name,
// weight, assisted, sessionName, updatedAt } }. Elles pré-remplissent la prochaine séance de
// l'athlète contenant cet exercice, quelle qu'en soit la source, puis sont consommées dès qu'une
// nouvelle séance enregistre cet exercice (la cible a été vue et jouée).
function consumeExerciseTargets(userId, exercises) {
  const u = DATA.users[userId];
  if (!u || !u.exerciseTargets) return false;
  let changed = false;
  for (const ex of (Array.isArray(exercises) ? exercises : [])) {
    const k = normExName(ex && ex.name);
    if (k && u.exerciseTargets[k]) { delete u.exerciseTargets[k]; changed = true; }
  }
  return changed;
}

app.post('/api/sessions', authRequired, accessActive, (req, res) => {
  const { date, name, totalVolume, exercises, rpe, notes, duration, deload } = req.body || {};
  // Idempotence : le client attache un clientId stable à la séance. Si le serveur a déjà créé une
  // séance avec ce clientId pour cet utilisateur, on renvoie l'existante sans en créer une 2e.
  // Indispensable : saveSession retente jusqu'à 5 fois puis met la séance en file de resync — si
  // la 1re requête a bien atteint le serveur mais que la RÉPONSE s'est perdue (coupure réseau
  // mobile, cold start Render qui dépasse le timeout), tous ces renvois créaient des DOUBLONS.
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.slice(0, 64) : '';
  if (clientId) {
    const existing = Object.values(DATA.sessions).find(x => x.userId === req.user.id && x.clientId === clientId);
    if (existing) return res.json({ id: existing.id, duplicate: true });
  }
  const id = uid();
  // Un nom par défaut plutôt qu'un rejet pur : une séance sans nom (programme généré par l'IA
  // sans champ "name", etc.) n'a aucune raison de se perdre silencieusement. Avant ce correctif,
  // le 400 ici faisait échouer la sauvegarde à chaque tentative (retries + resync inclus) sans
  // jamais atteindre le coach, tant que le client renvoyait le même nom vide.
  const safeName = typeof name === 'string' && name.trim() ? name : 'Séance';
  const safeVolume = Math.max(0, Math.min(1e7, parseFloat(totalVolume) || 0));
  const safeExercises = (Array.isArray(exercises) ? exercises : []).slice(0, 50).map(ex => {
    const style = VALID_EX_STYLES.includes(ex.style) ? ex.style : undefined;
    return {
      name: String(ex.name || '').slice(0, 100),
      muscle: String(ex.muscle || '').slice(0, 50),
      ...(style ? { style } : {}),
      // Libellé de circuit / échauffement : voir sanitizeCoachExercise.
      ...(ex.block ? { block: String(ex.block).slice(0, 40) } : {}),
      // Fourchette de reps cible (ex: "10-12") conservée : sert au récap à détecter la surcharge
      // progressive (l'athlète a-t-il atteint le haut de la fourchette ?). Sans ça, la fourchette
      // n'existe que dans le programme et disparaît de la séance enregistrée.
      ...(ex.repsStr ? { repsStr: String(ex.repsStr).slice(0, 20) } : {}),
      // Exercice unilatéral (un bras/une jambe à la fois) : chaque série porte alors un côté
      // (G/D) pour distinguer les répétitions par membre plutôt qu'un total agrégé.
      ...(isUnilateralExercise(ex) ? { unilateral: true } : {}),
      // Drop set (série dégressive) : chaque palier porte son rang (dropStep) — voir sanitizeCoachExercise.
      ...(ex.dropSet ? { dropSet: true } : {}),
      // Champs cardio conservés en texte libre (pas coercés en nombre) : une plage Excel type
      // "4-5" ou "1h15" serait sinon tronquée en un simple nombre (voire réduite à 0 et donc
      // masquée par cardioHasVal). fixCardioVal/cardioHasVal les traitent déjà comme du texte.
      ...(style === 'CARDIO' && ex.cardio ? {
        cardio: {
          vitesse: String(ex.cardio.vitesse ?? '').slice(0, 20),
          inclinaison: String(ex.cardio.inclinaison ?? '').slice(0, 20),
          duree: String(ex.cardio.duree ?? '').slice(0, 20),
          distance: String(ex.cardio.distance ?? '').slice(0, 20),
        },
      } : {}),
      ...(style !== 'CARDIO' && ex.restSeconds ? { restSeconds: Math.max(0, Math.min(1200, parseInt(ex.restSeconds) || 0)) } : {}),
      ...(style !== 'CARDIO' && ex.holdSeconds ? { holdSeconds: Math.max(0, Math.min(600, parseInt(ex.holdSeconds) || 0)) } : {}),
      sets: (Array.isArray(ex.sets) ? ex.sets : []).slice(0, 30).map(s => ({
        weight: Math.max(0, Math.min(1000, parseFloat(s.weight) || 0)),
        reps: isUnilateralExercise(ex)
          ? Math.max(0, Math.min(400, unilateralTotal(Math.max(0, Math.min(200, parseInt(s.repsL) || 0)), Math.max(0, Math.min(200, parseInt(s.repsR) || 0)), parseInt(s.reps) || 0)))
          : Math.max(0, Math.min(200, parseInt(s.reps) || 0)),
        done: !!s.done,
        // Cardio : distance RÉALISÉE (m) de la série — repère de progression (SKIERG, rameur…).
        ...(style === 'CARDIO' && (+s.distance || 0) > 0 ? { distance: Math.max(0, Math.min(100000, Math.round(+s.distance) || 0)) } : {}),
        // Unilatéral : G et D se renseignent sur la MÊME série — reps ci-dessus reste la somme
        // des deux, pour que le volume/les stats existants continuent de fonctionner tels quels.
        ...(isUnilateralExercise(ex) ? { repsL: Math.max(0, Math.min(200, parseInt(s.repsL) || 0)), repsR: Math.max(0, Math.min(200, parseInt(s.repsR) || 0)) } : {}),
        ...(ex.dropSet ? { dropStep: Math.max(0, Math.min(9, parseInt(s.dropStep) || 0)) } : {}),
        note: s.note ? String(s.note).slice(0, 200) : undefined,
      })),
    };
  });
  const session = {
    id, userId: req.user.id,
    date: sessionDateISO(date),
    createdAt: Date.now(),
    name: safeName.slice(0, 100),
    totalVolume: safeVolume,
    exercises: safeExercises,
    ...(clientId ? { clientId } : {}),
  };
  if (rpe != null && !isNaN(parseFloat(rpe))) session.rpe = Math.min(10, Math.max(1, Math.round(parseFloat(rpe))));
  if (notes) session.notes = String(notes).slice(0, 500);
  if (duration) session.duration = Math.max(0, Math.min(600, parseInt(duration) || 0));
  // Semaine de décharge : le récap (côté athlète et coach) neutralise la comparaison de perf
  // pour ne pas pénaliser une baisse de charge volontaire.
  if (deload) session.deload = true;
  // Raison d'un allègement ponctuel (séance de décharge isolée / douleurs menstruelles) : adapte
  // le message du récap. Liste fermée.
  const lr = safeLightReason(req.body?.lightReason);
  if (deload && lr) session.lightReason = lr;
  DATA.sessions[id] = session;
  // Une charge cible posée par le coach est « consommée » dès que l'athlète enregistre une séance
  // avec cet exercice : elle a joué son rôle de pré-remplissage, on ne la re-propose pas ensuite.
  consumeExerciseTargets(req.user.id, safeExercises);
  // Garder max 200 sessions par utilisateur (FIFO sur les plus vieilles)
  const userSids = Object.keys(DATA.sessions).filter(sid => DATA.sessions[sid].userId === req.user.id);
  if (userSids.length > 200) {
    const sorted = userSids.sort((a, b) => new Date(DATA.sessions[a].date) - new Date(DATA.sessions[b].date));
    sorted.slice(0, userSids.length - 200).forEach(sid => delete DATA.sessions[sid]);
  }
  persist();

  const u = DATA.users[req.user.id];
  if (u?.coachId) {
    io.to('user:' + u.coachId).emit('session-added', {
      athleteId: req.user.id,
      session: { id, date: session.date, name, totalVolume },
    });
    // Pas de brouillon IA automatique : le coach le demande lui-même (« Proposer un feedback » dans la fiche).
    const athleteName = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email.split('@')[0];
    pushToUser(u.coachId, { title: '✅ Séance terminée', body: `${athleteName} vient de terminer "${session.name}"`, url: '/Muscu.html' });
  }
  res.json({ id });
});

// Athlète : modifier une de ses propres séances déjà enregistrées (ex: ajouter une série
// oubliée sur le moment, corriger un poids/des reps après coup) — jusqu'ici seul le coach
// pouvait éditer une séance a posteriori (PATCH /api/coach/sessions/:id), l'athlète ne pouvait
// que la consulter en lecture seule. Réutilise sanitizeCoachExercise : même forme d'exercice
// des deux côtés (style/holdSeconds/restSeconds/cardio/unilateral inclus).
app.patch('/api/sessions/:id', authRequired, (req, res) => {
  const s = DATA.sessions[req.params.id];
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (s.userId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  if (req.body.name) s.name = String(req.body.name).slice(0, 120);
  if (typeof req.body.notes === 'string') s.notes = req.body.notes.slice(0, 500);
  if (Array.isArray(req.body.exercises)) {
    s.exercises = req.body.exercises.slice(0, 50).map(sanitizeCoachExercise);
    s.totalVolume = Math.max(0, Math.min(1e7, parseFloat(req.body.totalVolume) || 0));
  }
  if (req.body.duration != null) s.duration = Math.max(0, Math.min(600, parseInt(req.body.duration) || 0));
  persist();
  // Prévient le coach en temps réel (comme PATCH /api/coach/sessions/:id) : sinon son historique
  // de l'athlète reste périmé tant qu'il ne recharge pas la page.
  const u = DATA.users[req.user.id];
  if (u?.coachId) io.to('user:' + u.coachId).emit('session-updated', { session: s });
  io.to('user:' + req.user.id).emit('session-updated', { session: s });
  res.json({ ok: true, session: s });
});

// Athlète : supprimer une de ses propres séances
app.delete('/api/sessions/:id', authRequired, (req, res) => {
  const s = DATA.sessions[req.params.id];
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (s.userId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  delete DATA.sessions[req.params.id];
  feedbackDrafts.remove(req.params.id);
  persist();
  res.json({ ok: true });
});
app.delete('/api/coach/sessions/:sessionId', authRequired, coachOnly, (req, res) => {
  const s = DATA.sessions[req.params.sessionId];
  if (!s) return res.status(404).json({ error: 'not_found' });
  const a = DATA.users[s.userId];
  if (!a || a.coachId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  delete DATA.sessions[req.params.sessionId];
  feedbackDrafts.remove(req.params.sessionId);
  persist();
  io.to('user:' + s.userId).emit('session-deleted', { sessionId: req.params.sessionId });
  // Même raison que sur le PATCH ci-dessus : sans cet écho au coach, sessionCount reste
  // périmé dans "Mes athlètes" après une suppression tant que la page n'est pas rechargée.
  io.to('user:' + req.user.id).emit('session-deleted', { sessionId: req.params.sessionId, athleteId: s.userId });
  res.json({ ok: true });
});

// ── Partage public d'une séance (lien à partager, ex: en story/bio Instagram) ──────
// Le lien pointe vers un instantané de la séance pris au moment du partage (pas la
// séance en direct) : si l'utilisateur modifie ou supprime la séance ensuite, le lien
// déjà partagé continue de fonctionner tel qu'il était au moment du partage.
app.post('/api/sessions/:id/share', authRequired, (req, res) => {
  const s = DATA.sessions[req.params.id];
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (s.userId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  const token = crypto.randomBytes(24).toString('hex');
  DATA.sharedSessions[token] = {
    token,
    ownerId: req.user.id,
    sessionId: s.id,
    snapshot: { name: s.name, date: s.date, totalVolume: s.totalVolume, duration: s.duration, exercises: s.exercises },
    createdAt: Date.now(),
    pdfDownloads: 0,
  };
  // Garder max 100 liens de partage par utilisateur (FIFO sur les plus vieux)
  const userTokens = Object.keys(DATA.sharedSessions).filter(t => DATA.sharedSessions[t].ownerId === req.user.id);
  if (userTokens.length > 100) {
    const sorted = userTokens.sort((a, b) => DATA.sharedSessions[a].createdAt - DATA.sharedSessions[b].createdAt);
    sorted.slice(0, userTokens.length - 100).forEach(t => delete DATA.sharedSessions[t]);
  }
  persist();
  res.json({ token, url: '/share.html?t=' + token });
});

// Liste des liens de partage déjà créés pour une séance (pour afficher/révoquer sans en recréer un nouveau)
app.get('/api/sessions/:id/shares', authRequired, (req, res) => {
  const s = DATA.sessions[req.params.id];
  if (!s || s.userId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const links = Object.values(DATA.sharedSessions).filter(sh => sh.sessionId === req.params.id && sh.ownerId === req.user.id);
  res.json({ links: links.map(l => ({ token: l.token, createdAt: l.createdAt, pdfDownloads: l.pdfDownloads || 0 })) });
});

app.delete('/api/sessions/share/:token', authRequired, (req, res) => {
  const sh = DATA.sharedSessions[req.params.token];
  if (!sh || sh.ownerId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  delete DATA.sharedSessions[req.params.token];
  persist();
  res.json({ ok: true });
});

// Public — pas d'auth : c'est le but du lien (consultable par n'importe qui, ex: depuis Instagram)
app.get('/api/share/:token', (req, res) => {
  const sh = DATA.sharedSessions[req.params.token];
  if (!sh) return res.status(404).json({ error: 'not_found' });
  res.json({ session: sh.snapshot, createdAt: sh.createdAt });
});

// Public — compteur de téléchargements PDF sur un lien partagé (best-effort, pas d'auth :
// share.html l'appelle depuis n'importe quel visiteur anonyme). Compte les clics, pas des
// personnes uniques — un même visiteur qui retélécharge sera compté plusieurs fois.
app.post('/api/share/:token/pdf-download', pdfDownloadLimiter, (req, res) => {
  const sh = DATA.sharedSessions[req.params.token];
  if (!sh) return res.status(404).json({ error: 'not_found' });
  sh.pdfDownloads = (sh.pdfDownloads || 0) + 1;
  persist();
  res.json({ pdfDownloads: sh.pdfDownloads });
});

// ── Brouillon de feedback généré par l'API Claude (cf. feedback-draft.js), à la demande du coach ──
// Stocké à part (DATA.feedbackDrafts[sessionId]) et JAMAIS sur la séance : la séance est renvoyée telle
// quelle à l'athlète (GET /api/sessions, sockets session-updated…), le brouillon ne doit pas lui parvenir.
const feedbackDrafts = createDraftService({
  getData: () => DATA,
  persist,
  timeoutMs: Number(process.env.FEEDBACK_DRAFT_TIMEOUT_MS) || undefined,
  onChange: (sessionId) => {
    const s = DATA.sessions[sessionId];
    const a = s && DATA.users[s.userId];
    if (a?.coachId) io.to('user:' + a.coachId).emit('feedback-draft', { sessionId, athleteId: s.userId, draft: feedbackDrafts.view(sessionId) });
  },
});
try { const n = feedbackDrafts.recover(); if (n) console.log(`[feedback-draft] ${n} brouillon(s) nettoyé(s) au démarrage`); } catch (e) { console.error('[feedback-draft recover]', e.message); }
// Relances manuelles : par coach, 30 / heure (chaque génération coûte un appel au modèle).
const draftLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => 'draft:' + (req.user?.id || ipKeyGenerator(req.ip)),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'draft_rate_limit' },
});
function coachSessionOr404(req, res) {
  const s = DATA.sessions[req.params.sessionId];
  if (!s) { res.status(404).json({ error: 'not_found' }); return null; }
  const a = DATA.users[s.userId];
  if (!a || a.coachId !== req.user.id) { res.status(403).json({ error: 'forbidden' }); return null; }
  return s;
}
app.get('/api/coach/sessions/:sessionId/feedback-draft', authRequired, coachOnly, (req, res) => {
  const s = coachSessionOr404(req, res); if (!s) return;
  const a = DATA.users[s.userId];
  res.json({ ...feedbackDrafts.view(s.id), athleteFirstName: String(a?.firstName || '').trim() });
});
app.post('/api/coach/sessions/:sessionId/feedback-draft', authRequired, coachOnly, draftLimiter, (req, res) => {
  const s = coachSessionOr404(req, res); if (!s) return;
  if (!feedbackDrafts.enabled()) return res.status(503).json({ error: 'ai_not_configured' });
  feedbackDrafts.generate(s.id, { reason: 'manual' }); // asynchrone : le client suit via socket + GET
  const a = DATA.users[s.userId];
  res.status(202).json({ ...feedbackDrafts.view(s.id), athleteFirstName: String(a?.firstName || '').trim() });
});

// ── File d'attente des feedbacks coach (un par séance) ──
// Stockée dans user.pendingCoachFeedbacks ; user.pendingCoachFeedback (le plus récent) est gardé
// pour les anciens clients. Migration douce : un ancien emplacement unique est lu comme une file de 1.
function sessionNameKey(name) {
  return String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}
function pendingFeedbackList(u) {
  if (!u) return [];
  if (Array.isArray(u.pendingCoachFeedbacks)) return u.pendingCoachFeedbacks;
  return u.pendingCoachFeedback ? [u.pendingCoachFeedback] : [];
}
function setPendingFeedbackList(u, list) {
  if (list.length) { u.pendingCoachFeedbacks = list; u.pendingCoachFeedback = list[list.length - 1]; }
  else { delete u.pendingCoachFeedbacks; delete u.pendingCoachFeedback; }
}

// « Ne pas commenter » : le coach écarte une séance de la liste « À commenter » (ou la remet : skip=false).
app.post('/api/coach/sessions/:sessionId/feedback-skip', authRequired, coachOnly, (req, res) => {
  const s = DATA.sessions[req.params.sessionId];
  if (!s) return res.status(404).json({ error: 'not_found' });
  const a = DATA.users[s.userId];
  if (!a || a.coachId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  if (typeof req.body?.skip !== 'boolean') return res.status(400).json({ error: 'invalid_skip' });
  if (req.body.skip) { s.feedbackSkipped = true; s.feedbackSkippedAt = Date.now(); }
  else { delete s.feedbackSkipped; delete s.feedbackSkippedAt; }
  persist();
  res.json({ ok: true, feedbackSkipped: !!s.feedbackSkipped });
});
// Idem pour TOUTES les séances encore à commenter d'un athlète (bouton de la carte dans l'onglet « À commenter »).
app.post('/api/coach/athletes/:athleteId/feedback-skip', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const list = pendingFeedbackSessions(Object.values(DATA.sessions).filter(x => x.userId === a.id));
  for (const s of list) { s.feedbackSkipped = true; s.feedbackSkippedAt = Date.now(); }
  if (list.length) persist();
  res.json({ ok: true, skipped: list.length });
});

// Coach feedback on athlete session
app.post('/api/coach/sessions/:sessionId/feedback', authRequired, coachOnly, (req, res) => {
  const s = DATA.sessions[req.params.sessionId];
  if (!s) return res.status(404).json({ error: 'not_found' });
  const a = DATA.users[s.userId];
  if (!a || a.coachId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  s.coachFeedback = typeof req.body.feedback === 'string' ? req.body.feedback.slice(0, 1000) : '';
  s.coachFeedbackAt = Date.now();
  if (s.coachFeedback) delete s.feedbackSkipped; // répondre annule « ne pas commenter »
  if (s.coachFeedback) feedbackDrafts.remove(s.id); // le brouillon a servi (ou a été remplacé) : il disparaît
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  s.coachFeedbackBy = coachName;
  // Feedback en attente sur l'athlète : affiché en pop-up dès son prochain accès à l'app, puis
  // acquitté (ack) et effacé. Sans ça, il restait enfoui dans une séance passée que l'athlète
  // n'ouvrait jamais.
  // File d'attente : un feedback par SÉANCE (et non plus un seul emplacement par athlète, où un
  // 2e feedback écrasait le 1er). Le pop-up de l'athlète ne s'ouvre qu'au démarrage d'une séance
  // du MÊME NOM : un feedback sur « LEGS » attend donc que « LEGS » soit relancée, même si
  // l'athlète fait d'autres séances entre-temps. Un feedback plus récent sur une séance de même
  // nom remplace l'ancien (c'est lui, le plus à jour, qui concerne la prochaine fois).
  const list = pendingFeedbackList(a);
  const key = sessionNameKey(s.name);
  let next = list.filter(f => f.sessionId !== s.id && (!key || sessionNameKey(f.sessionName) !== key));
  if (s.coachFeedback) {
    next.push({
      sessionId: s.id,
      sessionName: s.name || 'Séance',
      sessionDate: s.date,
      feedback: s.coachFeedback,
      coachName,
      // Charges montées sur cette séance (récap ancien → nouveau) — récupérées de l'endpoint
      // /overload. Le pop-up feedback les affiche pour que l'athlète voie d'un coup d'œil ce
      // qui a changé pour sa prochaine séance.
      updates: Array.isArray(s.overloadUpdates) ? s.overloadUpdates : [],
      createdAt: Date.now(),
    });
  }
  setPendingFeedbackList(a, next.slice(-10));
  persist();
  io.to('user:' + s.userId).emit('session-feedback', { sessionId: s.id, feedback: s.coachFeedback, pendingCoachFeedback: a.pendingCoachFeedback || null, pendingCoachFeedbacks: pendingFeedbackList(a) });
  // Notification push : indispensable pour que l'athlète soit prévenu qu'un feedback l'attend.
  if (s.coachFeedback) {
    pushToUser(s.userId, {
      title: '💬 Feedback de ' + coachName,
      body: (s.name ? `Sur ta séance « ${s.name} » : ` : '') + (s.coachFeedback.length > 120 ? s.coachFeedback.slice(0, 117) + '…' : s.coachFeedback),
      url: '/Muscu.html',
    });
  }
  res.json({ ok: true });
});

// L'athlète acquitte le pop-up de feedback (bouton « Merci, c'est noté ») → on l'efface de la file.
// Avec { sessionId } : seulement CE feedback (les autres, sur d'autres séances, restent en attente).
// Sans corps : tout est effacé (anciens clients). Le feedback lui-même reste sur la séance
// (visible dans son historique), on ne supprime que la notification.
app.post('/api/my-coach-feedback/ack', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (u) {
    const sid = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
    setPendingFeedbackList(u, sid ? pendingFeedbackList(u).filter(f => f.sessionId !== sid) : []);
    persist();
  }
  res.json({ ok: true, pendingCoachFeedbacks: u ? pendingFeedbackList(u) : [] });
});

app.patch('/api/coach/sessions/:sessionId', authRequired, coachOnly, (req, res) => {
  const s = DATA.sessions[req.params.sessionId];
  if (!s) return res.status(404).json({ error: 'not_found' });
  const a = DATA.users[s.userId];
  if (!a || a.coachId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  if (req.body.date) {
    // Valide le format avant d'écraser — sinon une date malformée se propage telle quelle
    // jusqu'au lien de partage public (affiche "Invalid Date").
    const ms = toValidDateMs(req.body.date);
    if (ms !== null) s.date = new Date(ms).toISOString();
  }
  if (req.body.name) s.name = String(req.body.name).slice(0, 120);
  if (typeof req.body.notes === 'string') s.notes = req.body.notes.slice(0, 500);
  if (Array.isArray(req.body.exercises)) {
    s.exercises = req.body.exercises.slice(0, 50).map(sanitizeCoachExercise);
    s.totalVolume = +req.body.totalVolume || 0;
  }
  if (req.body.duration != null) s.duration = +req.body.duration || 0;
  persist();
  io.to('user:' + s.userId).emit('session-updated', { session: s });
  // Prévient aussi le coach lui-même (pas juste l'athlète) : sinon "Mes athlètes" garde un
  // sessionCount/lastSessionAt périmé (ex: date d'une séance déplacée) tant que le coach ne
  // recharge pas complètement la page — voir aussi POST .../sessions plus bas qui émet déjà
  // aux deux côtés pour la même raison.
  io.to('user:' + req.user.id).emit('session-updated', { session: s });
  res.json({ ok: true, session: s });
});

// ── Surcharge progressive : le coach valide une montée de charge ─────────────────────────────
// Met à jour de façon CIBLÉE le poids d'exercices dans le programme de l'athlète, en place — sans
// archiver l'ancien programme ni notifier "nouveau programme" (ce que ferait applyProgramToAthlete).
// Cible le jour dont le titre correspond au nom de la séance (sinon repli sur tout le programme),
// et marque la séance (overloadApplied) pour ne jamais re-proposer la même montée (double bump).
// Les exercices absents du programme (séance de Bibliothèque, programme différent, ou aucun
// programme assigné) ne sont plus une erreur : leur charge cible est mémorisée par exercice
// (a.exerciseTargets) et pré-remplira la prochaine séance de l'athlète qui les contient.
app.post('/api/coach/athletes/:athleteId/overload', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const allUpdates = Array.isArray(req.body?.updates) ? req.body.updates : [];
  // Surcharge progressive d'un CARDIO (SKIERG RESISTANCE…) : { name, distance, from } = objectif en mètres
  // PAR SÉRIE pour la prochaine séance. Pas de poids → traité à part (jamais écrit dans le programme).
  const distUpdates = allUpdates.filter(u => +u?.distance > 0);
  const updates = allUpdates.filter(u => !(+u?.distance > 0));
  const sessionName = String(req.body?.sessionName || '');
  const sessionId = req.body?.sessionId ? String(req.body.sessionId) : '';
  // Correction : le coach rouvre une montée déjà validée. Les charges sont ÉCRASÉES (valeur absolue,
  // jamais cumulées) → pas de double montée ; un exo remis sur « Garder » revient à sa charge d'origine.
  const isCorrection = req.body?.correction === true;
  if (!allUpdates.length) return res.status(400).json({ error: 'no_updates' });
  const norm = normExName;
  const wByName = {}, assistedByName = {};
  for (const u of updates) { const n = norm(u.name); if (n) { wByName[n] = Math.max(0, Math.min(500, +u.weight || 0)); assistedByName[n] = !!u.assisted; } }
  const prog = DATA.programs[req.params.athleteId];
  const data = prog && prog.data ? prog.data : null;
  const applied = new Set(); // clés d'exos effectivement montées DANS le programme
  if (data) {
    const snKey = norm(sessionName);
    const bump = (day) => {
      for (const ex of (day.exercises || [])) {
        const k = norm(ex.name);
        if (!(k in wByName)) continue;
        const w = wByName[k];
        ex.weightStr = String(w);
        ex.sets = (ex.sets || []).map(s => ({ ...s, weight: w }));
        applied.add(k);
      }
    };
    // 1) Jour(s) dont le titre correspond au nom de la séance.
    for (const sheet of Object.keys(data)) {
      const days = data[sheet] || {};
      for (const dayKey of Object.keys(days)) {
        const day = days[dayKey] || {};
        if (snKey && norm(day.category || day.name || dayKey) !== snKey) continue;
        bump(day);
      }
    }
    // 2) Repli : aucun jour ne correspond → on applique par nom sur l'ensemble du programme.
    if (applied.size === 0) {
      for (const sheet of Object.keys(data)) {
        const days = data[sheet] || {};
        for (const dayKey of Object.keys(days)) bump(days[dayKey] || {});
      }
    }
  }
  // Exos non trouvés dans le programme → charge cible mémorisée par exercice.
  if (!a.exerciseTargets) a.exerciseTargets = {};
  let targetsWritten = 0;
  for (const u of updates) {
    const k = norm(u.name);
    if (!k || applied.has(k)) continue;
    a.exerciseTargets[k] = { name: String(u.name || '').slice(0, 100), weight: wByName[k], assisted: assistedByName[k], sessionName: sessionName.slice(0, 100), updatedAt: Date.now() };
    targetsWritten++;
  }
  for (const u of distUpdates) {
    const k = norm(u.name);
    if (!k) continue;
    a.exerciseTargets[k] = { name: String(u.name || '').slice(0, 100), distance: Math.max(1, Math.min(100000, Math.round(+u.distance))), from: Math.max(0, Math.round(+u.from || 0)), unit: 'm', sessionName: sessionName.slice(0, 100), updatedAt: Date.now() };
    targetsWritten++;
  }
  if (data && applied.size) prog.assignedAt = Date.now();
  // Récap des charges montées attaché à la séance : c'est ce que le pop-up « feedback » injectera
  // dans son affichage (ancien → nouveau). Remplace l'ancien mécanisme a.coachSessionNote qui
  // faisait doublon avec le feedback — voir fusion #.
  const overloadRecap = updates.map(u => ({ name: String(u.name || '').slice(0, 100), from: Math.max(0, +u.from || 0), to: wByName[norm(u.name)], assisted: !!u.assisted })).filter(u => u.name && u.to != null)
    .concat(distUpdates.map(u => ({ name: String(u.name || '').slice(0, 100), from: Math.max(0, Math.round(+u.from || 0)), to: Math.max(1, Math.min(100000, Math.round(+u.distance))), unit: 'm' })).filter(u => u.name));
  // En correction, on retire du récap les exos revenus à leur charge d'origine (rien à annoncer).
  const recapFinal = isCorrection ? overloadRecap.filter(u => u.to !== u.from) : overloadRecap;
  if (sessionId && DATA.sessions[sessionId] && DATA.sessions[sessionId].userId === req.params.athleteId) {
    DATA.sessions[sessionId].overloadApplied = true;
    DATA.sessions[sessionId].overloadUpdates = recapFinal;
  }
  persist();
  io.to('user:' + req.params.athleteId).emit('program-updated', { data: data || {}, assignedAt: prog ? prog.assignedAt : null, targets: a.exerciseTargets });
  // Pas de notification push ici (choix de Yannis, 2026-12-03) : l'élève apprend la montée de charge
  // par la notification du FEEDBACK, dont le pop-up affiche le récap « Charges mises à jour ».
  // Deux notifications pour une même séance, c'était trop.
  res.json({ ok: true, applied: applied.size, targets: targetsWritten, data: data || {} });
});

// Coach crée une séance pour un athlète (import à l'unité)
app.post('/api/coach/athletes/:id/sessions', authRequired, coachOnly, (req, res) => {
  const athlete = DATA.users[req.params.id];
  if (!athlete) return res.status(404).json({ error: 'not_found' });
  if (athlete.coachId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  const { name, date, exercises, totalVolume, duration, notes, deload } = req.body || {};
  if (!Array.isArray(exercises)) return res.status(400).json({ error: 'name_and_exercises_required' });
  // Idempotence (comme POST /api/sessions) : le client attache un clientId stable à la séance ; si la 1re
  // requête est bien arrivée mais que la réponse s'est perdue, les renvois ne créent pas de doublon.
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.slice(0, 64) : '';
  if (clientId) {
    const existing = Object.values(DATA.sessions).find(x => x.userId === athlete.id && x.clientId === clientId);
    if (existing) return res.json({ ok: true, id: existing.id, duplicate: true });
  }
  // Même filet que POST /api/sessions : un nom par défaut plutôt qu'un rejet silencieux (cf.
  // commentaire là-bas — le client le garde déjà côté CoachLiveSessionScreen, mais mieux vaut
  // ne pas dépendre uniquement du client pour ça).
  const safeName = typeof name === 'string' && name.trim() ? name : 'Séance';
  const id = 'cs-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const sd = strictSessionDate(date);
  if (!sd.ok) return res.status(400).json({ error: sd.error });
  const safeDate = sd.iso;
  const session = {
    id, userId: athlete.id,
    name: safeName.slice(0, 120),
    date: safeDate,
    exercises: exercises.slice(0, 50).map(sanitizeCoachExercise),
    totalVolume: +totalVolume || 0,
    duration: +duration || 0,
    notes: notes ? String(notes).slice(0, 500) : '',
    createdByCoach: true,
    createdAt: Date.now(),
    ...(clientId ? { clientId } : {}),
    // Séance de décharge : le récap ne pénalise pas la baisse volontaire (même drapeau que /api/sessions).
    ...(deload ? { deload: true } : {}),
    ...(deload && safeLightReason(req.body?.lightReason) ? { lightReason: safeLightReason(req.body?.lightReason) } : {}),
  };
  DATA.sessions[id] = session;
  // La séance enregistrée consomme les charges cibles posées sur ces exercices (cf. /overload).
  consumeExerciseTargets(athlete.id, session.exercises);
  persist();
  io.to('user:' + athlete.id).emit('session-added', { session });
  io.to('user:' + req.user.id).emit('session-added', { session });
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  const athleteName = athlete.firstName || 'L\'athlète';
  const fmtDate = ds => new Date(ds).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  // Notification enrichie : séance live = résumé volume + durée ; sinon message standard
  const exCount = (session.exercises || []).length;
  const vol = session.totalVolume || 0;
  const dur = session.duration || 0;
  const isLive = session.createdByCoach && dur > 0;
  // Notification athlète
  const athletePushBody = isLive
    ? `${coachName} a validé ta séance "${session.name}" — ${exCount} exo${exCount > 1 ? 's' : ''}, ${vol > 0 ? Math.round(vol).toLocaleString('fr-FR') + ' kg' : ''}${dur > 0 ? (vol > 0 ? ', ' : '') + dur + ' min' : ''} 💪`
    : `${coachName} t'a ajouté une séance "${session.name}" le ${fmtDate(session.date)}`;
  pushToUser(athlete.id, { title: isLive ? '🔴 Séance Live terminée !' : '🏋️ Nouvelle séance', body: athletePushBody, url: '/Muscu.html' });
  // Notification coach : pour les séances live, prévenir le coach que l'athlète a terminé
  if (isLive) {
    pushToUser(req.user.id, { title: '🔴 Séance Live terminée !', body: `${athleteName} a terminé sa séance "${session.name}"`, url: '/Muscu.html' });
  }
  res.json({ ok: true, id });
});

// ── Annonces groupées du coach ───────────────────────
// Le coach écrit UN message : tous ses athlètes le reçoivent d'un coup, en pop-up dans l'appli (à l'ouverture, ou en direct
// s'ils sont connectés) et/ou en notification push sur leur téléphone. Chaque athlète acquitte le pop-up une seule fois ;
// le coach voit combien l'ont lu. Destinataires = les athlètes actuels du coach (pas ceux qui arrivent après l'envoi).
const broadcastLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ? 'bc:' + req.user.id : 'bc:' + ipKeyGenerator(req.ip),
  message: { error: 'too_many_requests', detail: 'Trop d\'annonces envoyées. Réessaie dans une heure.' },
});
const BROADCAST_TITLE_MAX = 60;
const BROADCAST_BODY_MAX = 600;
const BROADCAST_POPUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;   // un pop-up non lu n'est plus proposé au bout de 30 jours
const BROADCAST_KEEP_PER_COACH = 100;
const broadcastRecipients = (coachId) => Object.values(DATA.users)
  .filter(u => u.role === 'athlete' && u.coachId === coachId && u.status !== 'pending')
  .map(u => u.id);

app.post('/api/coach/broadcasts', authRequired, coachOnly, broadcastLimiter, async (req, res) => {
  const title = String(req.body?.title ?? '').trim();
  const message = String(req.body?.message ?? '').trim();
  if (!title) return res.status(400).json({ error: 'title_required', detail: 'Ajoute un titre.' });
  if (title.length > BROADCAST_TITLE_MAX) return res.status(400).json({ error: 'title_too_long', detail: `Titre : ${BROADCAST_TITLE_MAX} caractères maximum.` });
  if (!message) return res.status(400).json({ error: 'message_required', detail: 'Écris un message.' });
  if (message.length > BROADCAST_BODY_MAX) return res.status(400).json({ error: 'message_too_long', detail: `Message : ${BROADCAST_BODY_MAX} caractères maximum.` });
  const popup = req.body?.popup !== false;
  const push = req.body?.push !== false;
  if (!popup && !push) return res.status(400).json({ error: 'nothing_to_send', detail: 'Choisis au moins le pop-up ou la notification.' });
  // Idempotence : un renvoi (double appui, réponse perdue) ne renvoie pas l'annonce une 2e fois à tout le monde.
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.slice(0, 64) : '';
  if (clientId) {
    const dup = Object.values(DATA.broadcasts).find(b => b.coachId === req.user.id && b.clientId === clientId);
    if (dup) return res.json({ ok: true, duplicate: true, id: dup.id, recipients: dup.recipients.length, popup: dup.popup, push: dup.pushResult || null, pushAvailable: !!VAPID_PUBLIC_KEY });
  }
  const recipients = broadcastRecipients(req.user.id);
  if (!recipients.length) return res.status(400).json({ error: 'no_athletes', detail: 'Tu n\'as aucun athlète à qui envoyer cette annonce.' });
  const id = 'bc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const b = { id, coachId: req.user.id, ...(clientId ? { clientId } : {}), title, message, popup, push, createdAt: Date.now(), recipients, seenBy: {}, pushResult: null };
  DATA.broadcasts[id] = b;
  // Garde les 100 dernières annonces de ce coach (la base est un seul document en mémoire).
  const mine = Object.values(DATA.broadcasts).filter(x => x.coachId === req.user.id).sort((a, c) => c.createdAt - a.createdAt);
  mine.slice(BROADCAST_KEEP_PER_COACH).forEach(x => { delete DATA.broadcasts[x.id]; });
  persist();
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  // En direct : les athlètes connectés reçoivent l'annonce tout de suite (les autres la verront à l'ouverture de l'appli).
  for (const uid of recipients) io.to('user:' + uid).emit('broadcast', { id, title, popup, coachName });
  let pushResult = null;
  if (push) {
    const outcomes = await Promise.all(recipients.map(uid =>
      sendPush(uid, { title, body: message.length > 180 ? message.slice(0, 177) + '…' : message, url: '/Muscu.html', tag: 'broadcast-' + id })
        .catch(() => ({ results: [] }))));
    let sent = 0, noDevice = 0, failed = 0;
    for (const o of outcomes) {
      if (o.skipped) noDevice++;
      else if ((o.results || []).some(x => x.ok)) sent++;
      else failed++;
    }
    pushResult = { sent, noDevice, failed };
    b.pushResult = pushResult;
    persist();
  }
  res.json({ ok: true, id, recipients: recipients.length, popup, push: pushResult, pushAvailable: !!VAPID_PUBLIC_KEY });
});

app.get('/api/coach/broadcasts', authRequired, coachOnly, (req, res) => {
  const list = Object.values(DATA.broadcasts)
    .filter(b => b.coachId === req.user.id)
    .sort((a, c) => c.createdAt - a.createdAt)
    .slice(0, 20)
    .map(b => ({ id: b.id, title: b.title, message: b.message, createdAt: b.createdAt, popup: b.popup, push: b.push,
      recipients: b.recipients.length, seen: Object.keys(b.seenBy || {}).length, pushResult: b.pushResult || null }));
  res.json({ broadcasts: list, athleteCount: broadcastRecipients(req.user.id).length, pushAvailable: !!VAPID_PUBLIC_KEY });
});

// Athlète : pop-ups d'annonces pas encore acquittés (les plus anciens d'abord).
app.get('/api/broadcasts/pending', authRequired, (req, res) => {
  const now = Date.now();
  const list = Object.values(DATA.broadcasts)
    .filter(b => b.popup && b.recipients.includes(req.user.id) && !(b.seenBy && b.seenBy[req.user.id]) && now - b.createdAt < BROADCAST_POPUP_TTL_MS)
    .sort((a, c) => a.createdAt - c.createdAt)
    .slice(0, 10)
    .map(b => ({ id: b.id, title: b.title, message: b.message, createdAt: b.createdAt, coachName: coachDisplayName(DATA.users[b.coachId]) }));
  res.json(list);
});

app.post('/api/broadcasts/:id/seen', authRequired, (req, res) => {
  const b = Object.hasOwn(DATA.broadcasts, req.params.id) ? DATA.broadcasts[req.params.id] : null;
  if (!b || !b.recipients.includes(req.user.id)) return res.status(404).json({ error: 'not_found' });
  if (!b.seenBy) b.seenBy = {};
  if (!b.seenBy[req.user.id]) {
    b.seenBy[req.user.id] = Date.now();
    persist();
    io.to('user:' + b.coachId).emit('broadcast-seen', { id: b.id, seen: Object.keys(b.seenBy).length });
  }
  res.json({ ok: true });
});

// ── Test email (main coach only) ────────────────────
app.post('/api/admin/test-email', authRequired, coachOnly, mainCoachOnly, async (req, res) => {
  try {
    const u = DATA.users[req.user.id];
    const to = String(req.body?.to || '').trim().toLowerCase() || u.email;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'invalid_email' });
    const result = await sendEmail({
      to,
      subject: 'Prime Athl — Test email ✅',
      html: emailBase(`
        <h2 style="font-size:20px;margin:0 0 10px;">Test réussi 🎉</h2>
        <p>Ton serveur d'emails Resend est correctement configuré.</p>
        <p style="font-size:13px;color:#666;">Expéditeur : <strong>${RESEND_FROM}</strong><br>Destinataire : <strong>${to}</strong><br>Date : ${new Date().toLocaleString('fr-FR')}</p>
      `),
    });
    res.json({ ...result, to });
  } catch (err) {
    console.error('[test-email] error', err);
    res.status(500).json({ error: 'server_error' });
  }
});

// ── Backup / Restore (main coach only) ──────────────
app.get('/api/admin/backup', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  try {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="prime-athl-backup-${new Date().toISOString().slice(0,10)}.json"`);
    res.send(JSON.stringify(DATA, null, 2));
  } catch (e) {
    res.status(500).json({ error: 'backup_failed', detail: e.message });
  }
});

app.post('/api/admin/restore', restoreLimiter, authRequired, coachOnly, mainCoachOnly, (req, res) => {
  try {
    const body = req.body;
    if (!body || !body.users || !body.programs) {
      return res.status(400).json({ error: 'invalid_backup_format' });
    }
    // Validate that the current main coach is still in the backup (security)
    const mainBackup = Object.values(body.users).find(u => u.email === MAIN_COACH_EMAIL);
    if (!mainBackup) return res.status(400).json({ error: 'main_coach_missing_in_backup' });

    // Ensure DEFAULT_DB structure
    DATA = buildDataFromBackup(body);
    persist();
    res.json({ ok: true, counts: {
      users: Object.keys(DATA.users).length,
      programs: Object.keys(DATA.programs).length,
      sessions: Object.keys(DATA.sessions).length,
      nutritionPrograms: Object.keys(DATA.nutritionPrograms).length,
      customFoods: Object.keys(DATA.customFoods).length,
    }});
  } catch (e) {
    console.error('restore', e);
    res.status(500).json({ error: 'restore_failed', detail: e.message });
  }
});

// Health endpoint — version publique : seul le strict nécessaire (monitoring / uptime check).
// Les détails internes (nombre d'utilisateurs, chemin DB, type de stockage) ne sont exposés
// qu'au coach principal authentifié, pour le diagnostic.
app.get('/api/health', (req, res) => {
  res.json({ ok: true, timestamp: Date.now() });
});
app.get('/api/admin/health', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    users: Object.keys(DATA.users).length,
    dbPath: DB_PATH,
    persistent: USE_PG || DB_PATH.startsWith('/data'),
    storage: USE_PG ? 'postgres' : (DB_PATH.startsWith('/data') ? 'render-disk' : 'ephemeral'),
    // Dernières sauvegardes : date du dernier succès et dernière erreur éventuelle (null = tout va bien).
    lastSaveOkAt: USE_PG ? saveStatus.pgOkAt : saveStatus.localOkAt,
    saveError: saveStatus.error ? { ...saveStatus.error, at: saveStatus.errorAt, count: saveStatus.errorCount } : null,
    timestamp: Date.now(),
  });
});

// ── Postgres backups (main coach only) ──────────────
app.get('/api/admin/pg-backups', authRequired, coachOnly, mainCoachOnly, async (req, res) => {
  if (!USE_PG) return res.status(400).json({ error: 'pg_not_configured' });
  try { res.json({ backups: await pgListBackups(60) }); }
  catch (e) { res.status(500).json({ error: 'list_failed', detail: e.message }); }
});

// Take a manual snapshot now
app.post('/api/admin/pg-backup', authRequired, coachOnly, mainCoachOnly, async (req, res) => {
  if (!USE_PG) return res.status(400).json({ error: 'pg_not_configured' });
  try {
    const b = await pgBackup(DATA, 'manual');
    await pgRotateBackups(30);
    res.json({ ok: true, id: b.id, created_at: b.created_at });
  } catch (e) { res.status(500).json({ error: 'backup_failed', detail: e.message }); }
});

// Restore from a specific backup id
app.post('/api/admin/pg-restore/:id', authRequired, coachOnly, mainCoachOnly, async (req, res) => {
  if (!USE_PG) return res.status(400).json({ error: 'pg_not_configured' });
  try {
    const b = await pgGetBackup(parseInt(req.params.id, 10));
    if (!b) return res.status(404).json({ error: 'backup_not_found' });
    const body = b.data;
    if (!body || !body.users) return res.status(400).json({ error: 'invalid_backup_format' });
    const mainBackup = Object.values(body.users).find(u => u.email === MAIN_COACH_EMAIL);
    if (!mainBackup) return res.status(400).json({ error: 'main_coach_missing_in_backup' });
    DATA = buildDataFromBackup(body);
    persist();
    res.json({ ok: true, restored_id: b.id, created_at: b.created_at });
  } catch (e) { res.status(500).json({ error: 'restore_failed', detail: e.message }); }
});

// Download a backup as JSON file
app.get('/api/admin/pg-backup/:id', authRequired, coachOnly, mainCoachOnly, async (req, res) => {
  if (!USE_PG) return res.status(400).json({ error: 'pg_not_configured' });
  try {
    const b = await pgGetBackup(parseInt(req.params.id, 10));
    if (!b) return res.status(404).json({ error: 'backup_not_found' });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="prime-athl-backup-${b.id}.json"`);
    res.send(JSON.stringify(b.data, null, 2));
  } catch (e) { res.status(500).json({ error: 'download_failed', detail: e.message }); }
});

app.get('/api/admin/pending', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const list = Object.values(DATA.users)
    .filter(u => u.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(profileOf);
  res.json(list);
});

app.post('/api/admin/approve/:userId', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const u = DATA.users[req.params.userId];
  if (!u) return res.status(404).json({ error: 'not_found' });
  // Le coach principal choisit explicitement le rôle final (athlete par défaut).
  // Si {role:'coach'} est passé, l'utilisateur est promu coach. Sinon il reste athlete.
  const targetRole = req.body && req.body.role === 'coach' ? 'coach' : 'athlete';
  u.status = 'active';
  u.role = targetRole;
  // Si athlete sans coach → rattaché au coach principal qui approuve
  if (targetRole === 'athlete' && !u.coachId) {
    u.coachId = req.user.id;
  }
  // Si promu coach → libéré de tout coachId, devient autonome
  if (targetRole === 'coach') {
    u.coachId = null;
  }
  persist();
  io.to('user:' + u.id).emit('account-approved', { profile: profileOf(u) });
  io.to('user:' + u.id).emit('my-profile-updated', { profile: profileOf(u) });
  res.json({ ok: true, profile: profileOf(u) });
});

app.post('/api/admin/reject/:userId', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const u = DATA.users[req.params.userId];
  if (!u) return res.status(404).json({ error: 'not_found' });
  // Delete user and their data
  for (const sid of Object.keys(DATA.sessions)) {
    if (DATA.sessions[sid].userId === u.id) delete DATA.sessions[sid];
  }
  for (const token of Object.keys(DATA.sharedSessions || {})) {
    if (DATA.sharedSessions[token].ownerId === u.id) delete DATA.sharedSessions[token];
  }
  delete DATA.programs[u.id];
  delete DATA.scheduledPrograms[u.id];
  delete DATA.savedPrograms[u.id];
  delete DATA.myLibrary[u.id];
  delete DATA.nutritionLogs?.[u.id];
  delete DATA.nutritionPrograms?.[u.id];
  delete DATA.weightLogs?.[u.id];
  delete DATA.progressPhotos?.[u.id];
  delete DATA.scheduleMoves?.[u.id];
  delete DATA.freeFoodLogs?.[u.id];
  delete DATA.sessionLibrary?.[u.id];
  delete DATA.plannedSessions?.[u.id];
  delete DATA.pendingSessions?.[u.id];
  delete DATA.pushSubscriptions?.[u.id];
  delete DATA.messageReads?.[u.id];
  purgeUserPurchases(u.id);
  for (const chatId of Object.keys(DATA.messages || {})) {
    if (chatId.includes(u.id)) delete DATA.messages[chatId];
  }
  delete DATA.users[u.id];
  persist();
  res.json({ ok: true, removed: true });
});

// ── Nutrition ───────────────────────────────────────
const ymd = d => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth()+1).padStart(2,'0')}-${String(x.getDate()).padStart(2,'0')}`;
};
// Parse une clé YYYY-MM-DD en timestamp local (évite le décalage UTC de new Date('YYYY-MM-DD'))
const ymdToLocal = s => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m-1, d).getTime(); };

// Charge le template nutrition depuis le fichier JSON généré à partir de l'Excel
let DEFAULT_NUTRITION;
try {
  const tplPath = path.join(__dirname, 'nutrition-template.json');
  DEFAULT_NUTRITION = JSON.parse(fs.readFileSync(tplPath, 'utf8'));
  console.log('[nutrition] Template chargé:', DEFAULT_NUTRITION.dailyCalories + 'kcal');
} catch {
  DEFAULT_NUTRITION = { dailyCalories: 0, dailyProtein: 0, dailyCarbs: 0, dailyFat: 0, days: {} };
}

// Athlete fetches their nutrition plan + today's log + last 14 days
app.get('/api/nutrition', authRequired, (req, res) => {
  const plan = DATA.nutritionPrograms[req.user.id] || null;
  const logs = DATA.nutritionLogs[req.user.id] || {};
  const ff = (DATA.freeFoodLogs[req.user.id] || {});
  const today = ymd(Date.now());
  const todayLog = logs[today] || { validated: {}, validatedAt: {} };
  // 14-day history (logs + aliments libres)
  const history = {};
  for (let i = 0; i < 14; i++) {
    const d = ymd(Date.now() - i * 24*3600*1000);
    history[d] = { ...(logs[d] || { validated: {}, validatedAt: {} }), freeFoods: ff[d] || {} };
  }
  res.json({ plan, today: { date: today, ...todayLog, freeFoods: ff[today] || {} }, history });
});

// ── Aliments libres (logged ad hoc hors plan) ────────────────────────────────
// Structure: DATA.freeFoodLogs[userId][YYYY-MM-DD][mealId] = [{id,name,kcal,p,c,f,createdAt}]
app.post('/api/nutrition/free-food', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const { mealId, name, kcal, p, c, f, date } = req.body || {};
  if (!mealId || !name) return res.status(400).json({ error: 'meal_and_name_required' });
  if (!isSafeObjectKey(mealId)) return res.status(400).json({ error: 'invalid_meal_id' });
  if (String(name).length > 80) return res.status(400).json({ error: 'name_too_long' });
  const dateStr = date || ymd(Date.now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return res.status(400).json({ error: 'invalid_date' });
  if (!DATA.freeFoodLogs[u.id]) DATA.freeFoodLogs[u.id] = {};
  if (!DATA.freeFoodLogs[u.id][dateStr]) DATA.freeFoodLogs[u.id][dateStr] = {};
  if (!DATA.freeFoodLogs[u.id][dateStr][mealId]) DATA.freeFoodLogs[u.id][dateStr][mealId] = [];
  const entry = {
    id: uid(),
    name: String(name).slice(0, 80),
    kcal: Math.max(0, parseFloat(kcal) || 0),
    p:    Math.max(0, parseFloat(p)    || 0),
    c:    Math.max(0, parseFloat(c)    || 0),
    f:    Math.max(0, parseFloat(f)    || 0),
    createdAt: Date.now(),
  };
  DATA.freeFoodLogs[u.id][dateStr][mealId].push(entry);
  persist();
  if (u.coachId) io.to('user:' + u.coachId).emit('nutrition-free-food-added', { athleteId: u.id, date: dateStr, mealId, entry });
  res.json({ ok: true, entry });
});

app.delete('/api/nutrition/free-food/:id', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const id = req.params.id;
  const userLogs = DATA.freeFoodLogs[u.id] || {};
  let removed = false;
  for (const dateStr of Object.keys(userLogs)) {
    for (const mealId of Object.keys(userLogs[dateStr])) {
      const arr = userLogs[dateStr][mealId];
      const idx = arr.findIndex(e => e.id === id);
      if (idx >= 0) {
        arr.splice(idx, 1);
        removed = true;
        if (u.coachId) io.to('user:' + u.coachId).emit('nutrition-free-food-removed', { athleteId: u.id, date: dateStr, mealId, id });
        break;
      }
    }
    if (removed) break;
  }
  if (!removed) return res.status(404).json({ error: 'not_found' });
  persist();
  res.json({ ok: true });
});

// ── Base d'aliments (custom + Open Food Facts) ───────────────────────────────
// Normalise une chaîne pour comparaison search (sans accents, lowercase, trim)
const normFoodName = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// GET /api/foods/search?q=...&page=1&limit=12
// Cherche d'abord dans customFoods (instant), puis enrichit avec Open Food Facts.
app.get('/api/foods/search', authRequired, async (req, res) => {
  const q = normFoodName(req.query.q);
  if (q.length < 2) return res.json({ results: [], total: 0, page: 1, pages: 1 });
  const page  = Math.max(1, parseInt(req.query.page)  || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 12));

  // 1. Recherche locale customFoods
  const u = DATA.users[req.user.id];
  const visibleFoods = Object.values(DATA.customFoods).filter(f =>
    f.isPublic || f.coachId === req.user.id || (u && u.coachId && f.coachId === u.coachId)
  );
  const localResults = visibleFoods
    .filter(f => normFoodName(f.name).includes(q))
    .map(f => ({
      id: f.id,
      source: f.source === 'creole' ? 'creole' : 'custom',
      name: f.name,
      kcal: f.kcalPer100g, p: f.pPer100g, c: f.cPer100g, f: f.fPer100g,
    }));

  // 2. Open Food Facts (timeout 3s, fallback silencieux si réseau lent/HS)
  let offResults = [];
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const offPage = Math.max(1, page - Math.ceil(localResults.length / limit));
    const url = `https://world.openfoodfacts.org/api/v2/search?search_terms=${encodeURIComponent(q)}&fields=product_name,product_name_fr,nutriments&page_size=12&page=${offPage}&lang=fr`;
    const r = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'PrimeAthl/1.0' } });
    clearTimeout(timeout);
    if (r.ok) {
      const data = await r.json();
      offResults = (data.products || [])
        .filter(p => p.nutriments && p.nutriments['energy-kcal_100g'] != null)
        .map(p => ({
          id: 'off:' + (p.code || Math.random().toString(36).slice(2)),
          source: 'off',
          name: p.product_name_fr || p.product_name || 'Produit inconnu',
          kcal: Math.round(p.nutriments['energy-kcal_100g'] || 0),
          p:    Math.round((p.nutriments['proteins_100g']      || 0) * 10) / 10,
          c:    Math.round((p.nutriments['carbohydrates_100g'] || 0) * 10) / 10,
          f:    Math.round((p.nutriments['fat_100g']           || 0) * 10) / 10,
        }))
        .filter(p => p.kcal > 0);
    }
  } catch (e) { /* timeout ou erreur réseau — ignoré, on retourne seulement le local */ }

  const all = [...localResults, ...offResults];
  const total = all.length;
  const results = all.slice((page - 1) * limit, page * limit);
  res.json({ results, total, page, limit, pages: Math.ceil(total / limit) || 1 });
});

// POST /api/foods : un coach crée un aliment custom (visible par ses athlètes)
app.post('/api/foods', authRequired, coachOnly, (req, res) => {
  const { name, kcal, p, c, f, isPublic } = req.body || {};
  if (!name || name.length < 2) return res.status(400).json({ error: 'name_required' });
  if (kcal == null || +kcal < 0) return res.status(400).json({ error: 'kcal_required' });
  const id = Math.random().toString(36).slice(2,10) + Date.now().toString(36);
  DATA.customFoods[id] = {
    id,
    coachId: req.user.id,
    name: String(name).slice(0, 80),
    nameNormalized: normFoodName(name),
    kcalPer100g: Math.max(0, parseFloat(kcal) || 0),
    pPer100g:    Math.max(0, parseFloat(p)    || 0),
    cPer100g:    Math.max(0, parseFloat(c)    || 0),
    fPer100g:    Math.max(0, parseFloat(f)    || 0),
    isPublic: !!isPublic,
    isSeed: false,
    source: 'custom',
    createdAt: Date.now(),
  };
  persist();
  res.json({ ok: true, food: DATA.customFoods[id] });
});

// DELETE /api/foods/:id : seul le coach créateur peut supprimer son aliment
app.delete('/api/foods/:id', authRequired, coachOnly, (req, res) => {
  const food = DATA.customFoods[req.params.id];
  if (!food) return res.status(404).json({ error: 'not_found' });
  if (food.coachId !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  if (food.isSeed) return res.status(403).json({ error: 'cannot_delete_seed' });
  delete DATA.customFoods[req.params.id];
  persist();
  res.json({ ok: true });
});

// Athlete toggles a meal as validated for today
app.post('/api/nutrition/validate/:mealId', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const mealId = req.params.mealId;
  if (!isSafeObjectKey(mealId)) return res.status(400).json({ error: 'invalid_meal_id' });
  const today = ymd(Date.now());
  if (!DATA.nutritionLogs[u.id]) DATA.nutritionLogs[u.id] = {};
  if (!DATA.nutritionLogs[u.id][today]) DATA.nutritionLogs[u.id][today] = { validated: {}, validatedAt: {} };
  const log = DATA.nutritionLogs[u.id][today];
  const newVal = !log.validated[mealId];
  log.validated[mealId] = newVal;
  log.validatedAt[mealId] = newVal ? Date.now() : null;
  persist();
  // Notify coach
  if (u.coachId) io.to('user:' + u.coachId).emit('nutrition-meal-validated', { athleteId: u.id, mealId, validated: newVal, date: today });
  res.json({ ok: true, validated: newVal, date: today });
});

// Athlete rates their nutrition day (1-5 stars)
app.post('/api/nutrition/rate', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const { date, rating } = req.body || {};
  const dateStr = date || ymd(Date.now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return res.status(400).json({ error: 'invalid_date' });
  const r = parseInt(rating);
  if (!r || r < 1 || r > 5) return res.status(400).json({ error: 'invalid_rating' });
  if (!DATA.nutritionLogs[u.id]) DATA.nutritionLogs[u.id] = {};
  if (!DATA.nutritionLogs[u.id][dateStr]) DATA.nutritionLogs[u.id][dateStr] = { validated: {}, validatedAt: {} };
  DATA.nutritionLogs[u.id][dateStr].rating = r;
  persist();
  if (u.coachId) io.to('user:' + u.coachId).emit('nutrition-rated', { athleteId: u.id, date: dateStr, rating: r });
  res.json({ ok: true, rating: r });
});

// Coach copies a nutrition day to another date
app.post('/api/nutrition/copy-day', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const { fromDate, toDate, validatedEntries } = req.body || {};
  if (!fromDate || !toDate) return res.status(400).json({ error: 'dates_required' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) return res.status(400).json({ error: 'invalid_date' });
  if (!DATA.nutritionLogs[u.id]) DATA.nutritionLogs[u.id] = {};
  // Copy the validated entries from source to target — validatedEntries vient du corps de la
  // requête (client) : filtrer ses clés via isSafeObjectKey avant de les propager, sinon
  // {"__proto__": {...}} glissé dans le JSON reste une clé "propre" pour JSON.parse/le spread
  // ci-dessous et écrase le prototype de l'objet nouvellement créé (mêmes clés dangereuses que
  // celles bloquées ailleurs sur mealId/dateStr).
  const srcLog = DATA.nutritionLogs[u.id][fromDate] || {};
  const rawEntries = validatedEntries || srcLog.validated || {};
  const safeEntries = Object.fromEntries(Object.entries(rawEntries).filter(([k]) => isSafeObjectKey(k)));
  DATA.nutritionLogs[u.id][toDate] = {
    validated: safeEntries,
    validatedAt: Object.fromEntries(Object.entries(safeEntries).map(([k,v]) => [k, v ? Date.now() : null])),
    copiedFrom: fromDate,
  };
  persist();
  res.json({ ok: true });
});

// User imports / updates their OWN nutrition plan (coach for himself, or athlete without coach)
app.put('/api/my-nutrition', authRequired, (req, res) => {
  const plan = req.body && req.body.plan ? req.body.plan : null;
  if (!plan) return res.status(400).json({ error: 'plan_required' });
  if (JSON.stringify(plan).length > 2 * 1024 * 1024) return res.status(413).json({ error: 'plan_too_large' });
  const ts = Date.now();
  DATA.nutritionPrograms[req.user.id] = { data: plan, assignedBy: req.user.id, assignedAt: ts };
  persist();
  io.to('user:' + req.user.id).emit('nutrition-updated', { plan, assignedAt: ts });
  res.json({ ok: true, assignedAt: ts });
});

// Coach assigns / updates nutrition plan
app.put('/api/coach/nutrition/:athleteId', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const plan = req.body && req.body.plan ? req.body.plan : null;
  if (!plan) return res.status(400).json({ error: 'plan_required' });
  const ts = Date.now();
  // On préserve le document (PPT/PDF/Word) éventuellement déjà attaché — sinon chaque
  // sauvegarde du plan structuré (auto-save à chaque modif) l'effacerait silencieusement.
  const prevDoc = DATA.nutritionPrograms[a.id]?.document;
  DATA.nutritionPrograms[a.id] = { data: plan, assignedBy: req.user.id, assignedAt: ts, ...(prevDoc ? { document: prevDoc } : {}) };
  persist();
  io.to('user:' + a.id).emit('nutrition-updated', { plan, assignedAt: ts });
  // No push here — push is sent only on explicit validation via POST .../notify
  res.json({ ok: true, assignedAt: ts });
});

// Coach attache un document (PPT/PDF/Word) au plan nutrition d'un athlète — visionné dans
// l'app comme un PDF (iframe natif pour le PDF, visionneuse Office en ligne pour ppt/doc).
app.post('/api/coach/athletes/:id/nutrition/document', authRequired, coachOnly, uploadDoc.single('file'), async (req, res) => {
  const a = DATA.users[req.params.id];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  if (!req.file) return res.status(400).json({ error: 'no_file_or_invalid_type', detail: 'Formats acceptés : PDF, PPT/PPTX, DOC/DOCX (20 Mo max)' });
  if (!process.env.CLOUDINARY_URL) return res.status(500).json({ error: 'cloudinary_not_configured', detail: 'Le stockage de documents nécessite Cloudinary (CLOUDINARY_URL manquant).' });
  try {
    // resource_type 'raw' : Cloudinary ne traite le fichier ni comme image ni comme vidéo — il
    // le stocke et le sert tel quel, nécessaire pour ppt/pptx/doc/docx/pdf.
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        { folder: 'prime-athl/documents', resource_type: 'raw', public_id: uid() },
        (err, r) => err ? reject(err) : resolve(r)
      ).end(req.file.buffer);
    });
    const doc = {
      url: result.secure_url,
      publicId: result.public_id,
      filename: req.file.originalname || 'document',
      mime: req.file.mimetype,
      size: req.file.size,
      uploadedAt: Date.now(),
    };
    const existing = DATA.nutritionPrograms[a.id];
    DATA.nutritionPrograms[a.id] = existing ? { ...existing, document: doc } : { data: null, assignedBy: req.user.id, assignedAt: Date.now(), document: doc };
    persist();
    io.to('user:' + a.id).emit('nutrition-updated', { plan: DATA.nutritionPrograms[a.id], assignedAt: DATA.nutritionPrograms[a.id].assignedAt });
    res.json({ ok: true, document: doc });
  } catch (e) {
    console.error('Upload document error:', e.message);
    res.status(500).json({ error: 'upload_failed' });
  }
});

// Coach retire le document attaché (sans toucher au reste du plan)
app.delete('/api/coach/athletes/:id/nutrition/document', authRequired, coachOnly, async (req, res) => {
  try {
    const a = DATA.users[req.params.id];
    if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
    const existing = DATA.nutritionPrograms[a.id];
    const doc = existing?.document;
    if (doc) {
      delete existing.document;
      persist();
      io.to('user:' + a.id).emit('nutrition-updated', { plan: existing, assignedAt: existing.assignedAt });
      if (process.env.CLOUDINARY_URL && doc.publicId) {
        cloudinary.uploader.destroy(doc.publicId, { resource_type: 'raw' }).catch(() => {});
      }
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'delete_failed' }); }
});

// Coach validates and notifies athlete of nutrition plan
app.post('/api/coach/nutrition/:athleteId/notify', authRequired, coachOnly, (req, res) => {
  const a = DATA.users[req.params.athleteId];
  if (!a || a.coachId !== req.user.id) return res.status(404).json({ error: 'athlete_not_found' });
  const coachName = coachDisplayName(DATA.users[req.user.id]);
  pushToUser(a.id, { title: '🥗 Plan nutrition validé', body: `${coachName} a finalisé ton plan nutrition — consulte-le maintenant !`, url: '/Muscu.html' });
  res.json({ ok: true });
});

// Coach fetches athlete's nutrition (plan + history)
// ── Coach calendar — vue globale tous athlètes ────────────
app.get('/api/coach/calendar', authRequired, coachOnly, (req, res) => {
  const year  = parseInt(req.query.year)  || new Date().getFullYear();
  const month = parseInt(req.query.month) || new Date().getMonth() + 1; // 1-12
  // Marge de ±24h pour ne pas exclure les séances proches des limites du mois
  // selon le fuseau horaire local du coach (le serveur tourne en UTC).
  const start = new Date(year, month - 1, 1).getTime() - 24*3600*1000;
  const end   = new Date(year, month, 1).getTime() + 24*3600*1000;
  const JS_TO_DAY = ['DIMANCHE','LUNDI','MARDI','MERCREDI','JEUDI','VENDREDI','SAMEDI'];
  const PALETTE = ['#d97757','#7cc4a1','#7ca8c4','#c97586','#c2a042','#a08fd4','#78b4b4'];

  const athletes = Object.values(DATA.users)
    .filter(u => u.coachId === req.user.id && u.role === 'athlete');

  const byUser = sessionsByUserId();
  const result = athletes.map((u, idx) => {
    // Sessions du mois
    // On renvoie les timestamps ISO bruts (et non une date UTC pré-découpée) :
    // seul le frontend connaît le fuseau horaire local du coach et peut donc
    // regrouper correctement les séances par "jour local" via ymdKey().
    const sessionDates = (byUser[u.id] || [])
      .filter(s => new Date(s.date).getTime() >= start && new Date(s.date).getTime() < end)
      .map(s => s.date);

    // Nutrition validée du mois (nutritionLogs)
    const logs = DATA.nutritionLogs[u.id] || {};
    const nutriDates = Object.keys(logs).filter(dateStr => {
      // ymdToLocal : parse YYYY-MM-DD en heure locale, cohérent avec start/end (new Date(year, month-1, 1))
      const d = ymdToLocal(dateStr);
      return d >= start && d < end && Object.values(logs[dateStr]?.validated||{}).some(v => v);
    });

    // Jours prévus au programme (noms de jours)
    const prog = DATA.programs[u.id];
    const programDays = prog
      ? [...new Set(Object.values(prog.data || {}).flatMap(sheet => Object.keys(sheet)))]
      : [];

    const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email.split('@')[0];
    return {
      id: u.id,
      name,
      initials: ((u.firstName||'')[0]||'') + ((u.lastName||'')[0]||'') || name[0].toUpperCase(),
      color: PALETTE[idx % PALETTE.length],
      sessionDates,
      nutriDates,
      programDays,
      hasProgram: !!prog,
      hasNutrition: !!(DATA.nutritionPrograms[u.id]),
    };
  });

  res.json({ year, month, athletes: result });
});

app.get('/api/coach/athletes/:id/nutrition', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const plan = DATA.nutritionPrograms[u.id] || null;
  const logs = DATA.nutritionLogs[u.id] || {};
  const history = {};
  for (let i = 0; i < 30; i++) {
    const d = ymd(Date.now() - i * 24*3600*1000);
    history[d] = logs[d] || { validated: {}, validatedAt: {} };
  }
  res.json({ plan, history });
});

// Default template (so coach UI can prefill)
app.get('/api/nutrition/template', authRequired, coachOnly, (req, res) => {
  res.json({ template: DEFAULT_NUTRITION });
});

// ── Widget data (for home-screen widget scripts) ────
app.get('/api/widget', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const p = DATA.programs[u.id];
  // Les séances stockent date en chaîne ISO (new Date().toISOString()), pas en timestamp
  // numérique comme les poids/photos : "b.date - a.date" donnait donc NaN → tri inopérant →
  // sessions[0] n'était PAS la dernière séance, et le widget "dernière séance" affichait une
  // séance arbitraire, incohérente avec l'historique (qui trie via new Date()). On convertit.
  const sessions = Object.values(DATA.sessions).filter(s => s.userId === u.id).sort((a,b) => new Date(b.date) - new Date(a.date));
  const lastSession = sessions[0] || null;

  // Per-day volumes Mon(0)–Sun(6) for current week
  const weekDayVolumes = [0,0,0,0,0,0,0];
  const startOfWeek = new Date(); startOfWeek.setHours(0,0,0,0);
  startOfWeek.setDate(startOfWeek.getDate() - ((startOfWeek.getDay()+6)%7));
  for (const s of sessions) {
    const d = new Date(s.date);
    if (d >= startOfWeek) weekDayVolumes[(d.getDay()+6)%7] += s.totalVolume || 0;
  }

  // Streak: consecutive days with ≥1 session (start from yesterday if no session today)
  const sessionDaySet = new Set(sessions.map(s => { const d=new Date(s.date); return `${d.getFullYear()}-${d.getMonth()+1}-${d.getDate()}`; }));
  let streak = 0;
  const cur = new Date(); cur.setHours(0,0,0,0);
  const todayKey = `${cur.getFullYear()}-${cur.getMonth()+1}-${cur.getDate()}`;
  if (!sessionDaySet.has(todayKey)) cur.setDate(cur.getDate()-1);
  while (true) {
    const k = `${cur.getFullYear()}-${cur.getMonth()+1}-${cur.getDate()}`;
    if (sessionDaySet.has(k)) { streak++; cur.setDate(cur.getDate()-1); } else break;
  }

  // Find next day in program
  let nextDay = null;
  if (p && p.data) {
    const sheets = Object.keys(p.data);
    const lastSheet = sheets[sheets.length - 1];
    if (lastSheet) {
      const days = Object.keys(p.data[lastSheet]);
      const order = ['LUNDI','MARDI','MERCREDI','JEUDI','VENDREDI','SAMEDI','DIMANCHE'];
      days.sort((a,b) => order.indexOf(a) - order.indexOf(b));
      const todayIdx = (new Date().getDay() + 6) % 7;
      const todayName = order[todayIdx];
      nextDay = days.find(d => d === todayName) || days[0];
      if (nextDay) {
        const d = p.data[lastSheet][nextDay];
        nextDay = { name: nextDay, category: d.category, exerciseCount: (d.exercises || []).length, month: lastSheet };
      }
    }
  }
  res.json({
    firstName: u.firstName || '',
    role: u.role,
    nextDay,
    lastSession: lastSession ? { name: lastSession.name, totalVolume: lastSession.totalVolume, date: lastSession.date } : null,
    weekStats: { sessions: sessions.filter(s => new Date(s.date) >= startOfWeek).length, volume: Math.round(weekDayVolumes.reduce((a,b)=>a+b,0)) },
    weekDayVolumes: weekDayVolumes.map(v => Math.round(v)),
    streak,
    prs: { squat: u.prSquat || null, bench: u.prBench || null, deadlift: u.prDeadlift || null },
  });
});

// ── My coach info (for athlete) ─────────────────────
app.get('/api/my-coach', authRequired, (req, res) => {
  const me = DATA.users[req.user.id];
  if (!me || !me.coachId) return res.status(404).json({ error: 'no_coach' });
  const coach = DATA.users[me.coachId];
  if (!coach) return res.status(404).json({ error: 'coach_not_found' });
  res.json({ id: coach.id, email: coach.email, firstName: coach.firstName, lastName: coach.lastName, role: coach.role, avatarUrl: coach.avatarUrl || '' });
});

// ── Weight logs ─────────────────────────────────────
app.get('/api/weight', authRequired, (req, res) => {
  const logs = (DATA.weightLogs[req.user.id] || []).slice().sort((a,b) => a.date - b.date);
  res.json({ logs });
});

app.post('/api/weight', authRequired, (req, res) => {
  const { weight, date } = req.body || {};
  if (!weight || isNaN(parseFloat(weight))) return res.status(400).json({ error: 'weight_required' });
  const wKg = validWeightKg(weight);
  if (wKg === null) return res.status(400).json({ error: 'invalid_weight', detail: 'Poids entre 20 et 500 kg.' });
  const entry = { id: uid(), weight: wKg, date: entryDateMs(date), createdAt: Date.now() };
  if (!DATA.weightLogs[req.user.id]) DATA.weightLogs[req.user.id] = [];
  DATA.weightLogs[req.user.id].push(entry);
  // Garder max 365 entrées de poids par user
  const MAX_WEIGHT = 365;
  if (DATA.weightLogs[req.user.id].length > MAX_WEIGHT) DATA.weightLogs[req.user.id] = DATA.weightLogs[req.user.id].slice(-MAX_WEIGHT);
  persist();
  const count = DATA.weightLogs[req.user.id].length;
  res.json({ ok: true, entry, nearLimit: count >= MAX_WEIGHT - 10, count, max: MAX_WEIGHT });
});

app.delete('/api/weight/:id', authRequired, (req, res) => {
  const logs = DATA.weightLogs[req.user.id] || [];
  DATA.weightLogs[req.user.id] = logs.filter(l => l.id !== req.params.id);
  persist();
  res.json({ ok: true });
});

// Coach can view athlete weight
app.get('/api/coach/athletes/:id/weight', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const logs = (DATA.weightLogs[u.id] || []).slice().sort((a,b) => a.date - b.date);
  res.json({ logs });
});

// ── Upload fichier → Cloudinary (ou base64 fallback) ──
// ALLOWED_UPLOAD_MIMES / VIDEO_MIMES et le fileFilter associé sont déclarés plus haut avec
// uploadMedia, pour rejeter un mauvais type de fichier pendant le stream (avant tout buffering).
// Envoi direct navigateur → Cloudinary : la vidéo ne transite plus par la mémoire du serveur (512 Mo sur l'offre
// gratuite de Render) ni par son proxy. Le serveur ne fait que SIGNER la demande (le secret reste côté serveur).
app.get('/api/upload-signature', authRequired, coachOnly, (req, res) => {
  const c = cloudinary.config();
  if (!process.env.CLOUDINARY_URL || !c.cloud_name || !c.api_key || !c.api_secret) {
    return res.status(501).json({ error: 'cloudinary_not_configured', detail: "Cloudinary n'est pas configuré sur le serveur (variable CLOUDINARY_URL)." });
  }
  const timestamp = Math.round(Date.now() / 1000);
  const folder = 'prime-athl';
  const signature = cloudinary.utils.api_sign_request({ folder, timestamp }, c.api_secret);
  res.json({ cloudName: c.cloud_name, apiKey: c.api_key, timestamp, folder, signature });
});

app.post('/api/upload', authRequired, uploadMedia.single('file'), async (req, res) => {
  // Un fichier au mauvais type est silencieusement écarté par fileFilter (req.file reste
  // undefined) : on ne peut plus distinguer "aucun fichier envoyé" de "type refusé" ici, mais
  // les deux sont des erreurs client équivalentes pour l'appelant (rien à uploader).
  if (!req.file) return res.status(400).json({ error: 'no_file_or_invalid_type' });
  const isVideo = VIDEO_MIMES.has(req.file.mimetype);
  if (process.env.CLOUDINARY_URL) {
    try {
      const opts = isVideo
        ? { folder: 'prime-athl', resource_type: 'video' }
        : { folder: 'prime-athl', resource_type: 'image', transformation: [{ width: 1200, crop: 'limit', quality: 'auto:good' }] };
      const result = await new Promise((resolve, reject) => {
        cloudinary.uploader.upload_stream(opts, (err, r) => err ? reject(err) : resolve(r)).end(req.file.buffer);
      });
      return res.json({ url: result.secure_url, isVideo });
    } catch(e) {
      console.error('Upload media error:', e.message);
      return res.status(500).json({ error: 'upload_failed' });
    }
  }
  // Fallback base64 — vidéos non supportées sans Cloudinary
  if (isVideo) return res.status(400).json({ error: 'upload_failed', detail: 'Cloudinary requis pour les vidéos.' });
  if (req.file.buffer.length > 500 * 1024) return res.status(400).json({ error: 'upload_failed', detail: 'Configure Cloudinary pour les photos > 500KB.' });
  const b64 = req.file.buffer.toString('base64');
  res.json({ url: `data:${req.file.mimetype};base64,${b64}`, isVideo: false });
});

// ── Vidéos de démonstration des exercices ────────────────────────────────────────────────────
// DATA.exerciseVideos[coachId][normExName] = { name, url, updatedAt }. Le coach les ajoute (fichier envoyé
// via /api/upload → Cloudinary), ses athlètes les voient pendant la séance. Un athlète sans coach
// (ou dont le coach n'en a pas) retombe sur celles du coach principal.
const mainCoachId = () => Object.values(DATA.users).find(u => u.email === MAIN_COACH_EMAIL)?.id || null;
const exVideoKey = s => normExName(String(s || '').replace(/\([^)]*\)/g, ' ')) || normExName(s);
const isHttpsUrl = v => { try { return new URL(String(v)).protocol === 'https:'; } catch { return false; } };
app.get('/api/exercise-videos', authRequired, (req, res) => {
  const me = DATA.users[req.user.id];
  const own = me?.role === 'coach' ? me.id : me?.coachId;
  const main = mainCoachId();
  const merged = { ...(main && main !== own ? (DATA.exerciseVideos[main] || {}) : {}), ...(own ? (DATA.exerciseVideos[own] || {}) : {}) };
  res.json({ videos: merged });
});
app.put('/api/coach/exercise-videos', authRequired, coachOnly, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const url = String(req.body?.url || '').trim();
  const key = exVideoKey(name);
  if (!key) return res.status(400).json({ error: 'name_required' });
  if (!isHttpsUrl(url) || url.length > 500) return res.status(400).json({ error: 'invalid_url' });
  const mine = (DATA.exerciseVideos[req.user.id] = DATA.exerciseVideos[req.user.id] || {});
  if (!(key in mine) && Object.keys(mine).length >= 300) return res.status(400).json({ error: 'too_many_videos' });
  mine[key] = { name, url, updatedAt: Date.now() };
  persist();
  res.json({ videos: mine });
});
app.delete('/api/coach/exercise-videos', authRequired, coachOnly, (req, res) => {
  const key = exVideoKey(req.body?.name || req.query?.name);
  const mine = DATA.exerciseVideos[req.user.id] || {};
  if (key in mine) { delete mine[key]; persist(); }
  res.json({ videos: mine });
});

// ── Progress photos ──────────────────────────────────
app.get('/api/photos', authRequired, (req, res) => {
  const photos = (DATA.progressPhotos[req.user.id] || []).slice().sort((a,b) => b.date - a.date);
  res.json({ photos });
});

const MAX_PHOTOS_PER_USER = 50;
app.post('/api/photos', authRequired, (req, res) => {
  const { url, dataUrl, note, date } = req.body || {};
  const src = url || dataUrl;
  if (!src) return res.status(400).json({ error: 'url_required' });
  // Seuls les protocoles sûrs sont acceptés : https://, http:// (dev) ou data:image/ (base64).
  // Rejette javascript:, vbscript:, data:text/html, et toute URI qui pourrait servir de XSS
  // si le frontend l'injecte dans un <img src> ou un <a href>.
  if (!(/^https?:\/\//i.test(src) || /^data:image\//i.test(src))) {
    return res.status(400).json({ error: 'invalid_url', detail: 'URL https:// ou data:image/ uniquement.' });
  }
  // Limite taille uniquement pour base64 (les URLs Cloudinary sont légères)
  if (src.startsWith('data:') && src.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'photo_too_large', detail: 'Max 3MB' });
  if (!DATA.progressPhotos[req.user.id]) DATA.progressPhotos[req.user.id] = [];
  if (DATA.progressPhotos[req.user.id].length >= MAX_PHOTOS_PER_USER) {
    return res.status(400).json({ error: 'photo_limit_reached', detail: `Maximum ${MAX_PHOTOS_PER_USER} photos` });
  }
  const photo = { id: uid(), url: src, note: note || '', date: entryDateMs(date), createdAt: Date.now() };
  DATA.progressPhotos[req.user.id].unshift(photo);
  persist();
  res.json({ ok: true, photo });
});

app.delete('/api/photos/:id', authRequired, (req, res) => {
  const photos = DATA.progressPhotos[req.user.id] || [];
  DATA.progressPhotos[req.user.id] = photos.filter(p => p.id !== req.params.id);
  persist();
  res.json({ ok: true });
});

app.get('/api/coach/athletes/:id/photos', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const photos = (DATA.progressPhotos[u.id] || []).slice().sort((a,b) => b.date - a.date);
  res.json({ photos });
});

app.post('/api/coach/athletes/:id/photos', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  const { url, dataUrl, note, date, isVideo } = req.body || {};
  const src = url || dataUrl;
  if (!src) return res.status(400).json({ error: 'url_required' });
  // Même validation de schéma que l'endpoint athlète (POST /api/photos) : sans elle, un coach
  // pouvait stocker une URL javascript: / data:text/html dans les photos d'un athlète (XSS stocké
  // si le front l'injecte dans un href/src). Seuls https://, http:// et data:image//data:video/
  // (le coach peut ajouter des vidéos) sont acceptés.
  if (!(/^https?:\/\//i.test(src) || /^data:(image|video)\//i.test(src))) {
    return res.status(400).json({ error: 'invalid_url', detail: 'URL https:// ou data:image//data:video/ uniquement.' });
  }
  if (src.startsWith('data:') && src.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'photo_too_large', detail: 'Max 3MB' });
  if (!DATA.progressPhotos[u.id]) DATA.progressPhotos[u.id] = [];
  if (DATA.progressPhotos[u.id].length >= MAX_PHOTOS_PER_USER) {
    return res.status(400).json({ error: 'photo_limit_reached', detail: `Maximum ${MAX_PHOTOS_PER_USER} photos` });
  }
  const photo = { id: uid(), url: src, note: note || '', date: entryDateMs(date), createdAt: Date.now(), isVideo: !!isVideo, addedByCoach: true };
  DATA.progressPhotos[u.id].unshift(photo);
  persist();
  res.json({ ok: true, photo });
});

app.delete('/api/coach/athletes/:id/photos/:photoId', authRequired, coachOnly, (req, res) => {
  const u = DATA.users[req.params.id];
  if (!u || u.coachId !== req.user.id) return res.status(404).json({ error: 'not_found' });
  DATA.progressPhotos[u.id] = (DATA.progressPhotos[u.id] || []).filter(p => p.id !== req.params.photoId);
  persist();
  res.json({ ok: true });
});

// ── Messages ─────────────────────────────────────────
function chatId(a, b) { return [a, b].sort().join('_'); }

// Vérifie que 2 users sont bien en relation coach↔athlete
function canChat(userA, userB) {
  if (!userA || !userB) return false;
  if (userA.role === 'coach' && userB.coachId === userA.id) return true;
  if (userB.role === 'coach' && userA.coachId === userB.id) return true;
  if (userA.isMainCoach || userB.isMainCoach) return true;
  return false;
}

// Liste des partenaires de chat possibles pour un user (coach → ses athlètes actifs, athlète → son coach)
function chatPartnersOf(user) {
  if (!user) return [];
  if (user.role === 'coach') {
    return Object.values(DATA.users).filter(u => u.coachId === user.id && u.status === 'active');
  }
  if (user.coachId) {
    const coach = DATA.users[user.coachId];
    return coach ? [coach] : [];
  }
  return [];
}

// Résumé pour la liste des conversations : dernier message + nb de messages non lus par partenaire,
// pour éviter d'avoir à charger l'historique complet de chaque conversation juste pour afficher la liste.
app.get('/api/messages/summary', authRequired, (req, res) => {
  const meUser = DATA.users[req.user.id];
  const partners = chatPartnersOf(meUser);
  const lastReads = DATA.messageReads[req.user.id] || {};
  const summary = {};
  for (const p of partners) {
    const key = chatId(req.user.id, p.id);
    const msgs = DATA.messages[key] || [];
    if (!msgs.length) { summary[p.id] = { lastMessage: null, unreadCount: 0 }; continue; }
    const last = msgs.reduce((m, x) => (!m || x.createdAt > m.createdAt) ? x : m, null);
    const lastRead = lastReads[p.id] || 0;
    const unreadCount = msgs.filter(m => m.senderId === p.id && m.createdAt > lastRead).length;
    summary[p.id] = { lastMessage: { text: last.text, senderId: last.senderId, createdAt: last.createdAt }, unreadCount };
  }
  res.json({ summary });
});

// Marque une conversation comme lue jusqu'à maintenant (appelé à l'ouverture et à la réception
// en temps réel d'un message pendant que la conversation est déjà affichée).
app.post('/api/messages/:partnerId/read', authRequired, (req, res) => {
  const me = req.user.id;
  const partner = req.params.partnerId;
  const partnerUser = DATA.users[partner];
  if (!partnerUser) return res.status(404).json({ error: 'not_found' });
  // Même contrôle que sur GET/POST /api/messages/:partnerId : on ne marque une conversation
  // comme lue que si les deux utilisateurs sont bien en relation coach↔athlète. Sans ça, un
  // partnerId arbitraire pouvait être écrit dans messageReads (état de lecture du demandeur).
  if (!canChat(DATA.users[me], partnerUser)) return res.status(403).json({ error: 'forbidden' });
  if (!DATA.messageReads[me]) DATA.messageReads[me] = {};
  DATA.messageReads[me][partner] = Date.now();
  persist();
  res.json({ ok: true });
});

app.get('/api/messages/:partnerId', authRequired, (req, res) => {
  const me = req.user.id;
  const partner = req.params.partnerId;
  const meUser = DATA.users[me];
  const partnerUser = DATA.users[partner];
  if (!partnerUser) return res.status(404).json({ error: 'not_found' });
  if (!canChat(meUser, partnerUser)) return res.status(403).json({ error: 'forbidden' });
  const key = chatId(me, partner);
  const msgs = (DATA.messages[key] || []).slice().sort((a,b) => a.createdAt - b.createdAt);
  if (!DATA.messageReads[me]) DATA.messageReads[me] = {};
  DATA.messageReads[me][partner] = Date.now();
  persist();
  res.json({ messages: msgs });
});

app.post('/api/messages/:partnerId', authRequired, (req, res) => {
  const me = req.user.id;
  const partner = req.params.partnerId;
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'text_required' });
  if (text.trim().length > 2000) return res.status(400).json({ error: 'message_too_long', detail: 'Maximum 2000 caractères.' });
  const meUser = DATA.users[me];
  const partnerUser = DATA.users[partner];
  if (!partnerUser) return res.status(404).json({ error: 'not_found' });
  if (!canChat(meUser, partnerUser)) return res.status(403).json({ error: 'forbidden' });
  const key = chatId(me, partner);
  const msg = { id: uid(), senderId: me, text: text.trim(), createdAt: Date.now() };
  if (!DATA.messages[key]) DATA.messages[key] = [];
  DATA.messages[key].push(msg);
  // Garder max 200 messages par conversation
  if (DATA.messages[key].length > 200) DATA.messages[key] = DATA.messages[key].slice(-200);
  persist();
  // Emit to both participants
  io.to('user:' + partner).emit('new-message', { from: me, msg });
  io.to('user:' + me).emit('new-message', { from: me, msg });
  // Push notification to partner if subscribed
  // Push notification — utilise pushToUser (multi-device + logging unifié)
  const sender = DATA.users[me];
  const senderName = sender?.firstName || sender?.email?.split('@')[0] || 'Athlète';
  pushToUser(partner, { title: `💬 ${senderName}`, body: text.trim().slice(0, 100), tag: `msg-${me}`, url: '/Muscu.html' });
  res.json({ ok: true, msg });
});

// ── Push helper ──────────────────────────────────────
const PUSH_ICON = '/push-icon.webp';
// Badge = petite icône de la barre d'état Android : doit être MONOCHROME à fond transparent
// (Android n'en garde que la silhouette via l'alpha). icon-192.png a un fond noir opaque → rendu
// en carré blanc. notif-badge.png est le logo Prime Athl blanc sur fond transparent.
const PUSH_BADGE = '/notif-badge.png';
// Options d'envoi web-push : urgence HAUTE → FCM/APNS livrent immédiatement (réveil de l'appareil)
// au lieu de temporiser/regrouper comme avec l'urgence "normale" par défaut. TTL 4h → si l'appareil
// est brièvement hors-ligne la notif est encore délivrée à la reconnexion, sans être périmée.
const PUSH_OPTS = { TTL: 4 * 3600, urgency: 'high' };
// Envoie à tous les appareils de l'utilisateur et RENVOIE le résultat par appareil (utilisé par le bouton
// « Tester » : sans ça le test annonçait « envoyé » dès la requête partie, sans jamais dire si la notification
// avait réellement été acceptée par Apple/Google, ni pourquoi elle ne l'était pas).
function sendPush(userId, payload) {
  if (!VAPID_PUBLIC_KEY) { console.log('[push] skip (no VAPID)', userId, payload.title); return Promise.resolve({ skipped: 'no_vapid', results: [] }); }
  const entry = DATA.pushSubscriptions[userId];
  if (!entry) { console.log('[push] skip (no sub)', userId, payload.title); return Promise.resolve({ skipped: 'no_sub', results: [] }); }
  // Support multi-appareils : entry = subscription OU { devices: [sub, ...] }
  const subs = entry.devices ? entry.devices.filter(d => !d.invalidatedAt) : (entry.invalidatedAt ? [] : [entry]);
  if (!subs.length) { console.log('[push] skip (all invalidated)', userId); return Promise.resolve({ skipped: 'all_invalidated', results: [] }); }
  const enriched = { icon: PUSH_ICON, badge: PUSH_BADGE, ...payload };
  const body = JSON.stringify(enriched);
  return Promise.all(subs.map(sub =>
    webpush.sendNotification(sub, body, PUSH_OPTS)
      .then(r => {
        console.log('[push] ✓ sent', userId, payload.title, sub.endpoint?.slice(0, 50));
        return { endpoint: sub.endpoint?.slice(0, 50), ok: true, statusCode: r?.statusCode || 201 };
      })
      .catch(e => {
        console.error('[push] ✗ error', userId, e.statusCode, e.message, sub.endpoint?.slice(0, 50));
        if (e.statusCode === 410 || e.statusCode === 404) {
          const fresh = DATA.pushSubscriptions[userId];
          if (fresh) {
            if (fresh.devices) {
              const d = fresh.devices.find(d => d.endpoint === sub.endpoint);
              if (d) { d.invalidatedAt = Date.now(); persist(); }
            } else if (fresh.endpoint === sub.endpoint) {
              DATA.pushSubscriptions[userId] = { ...fresh, invalidatedAt: Date.now() };
              persist();
            }
          }
        }
        return { endpoint: sub.endpoint?.slice(0, 50), ok: false, statusCode: e.statusCode || 0, message: String(e.message || '').slice(0, 120) };
      })
  )).then(results => ({ results }));
}
function pushToUser(userId, payload) { sendPush(userId, payload); }

// ── IA — Nutrition helpers ───────────────────────────
const AI_MEAL_TEMPLATES = {
  3:[{id:'breakfast',label:'Petit-déjeuner',emoji:'🍳',timeStart:'07:00',timeEnd:'09:00'},{id:'lunch',label:'Déjeuner',emoji:'🍱',timeStart:'12:00',timeEnd:'14:00'},{id:'dinner',label:'Dîner',emoji:'🍝',timeStart:'19:00',timeEnd:'21:00'}],
  4:[{id:'breakfast',label:'Petit-déjeuner',emoji:'🍳',timeStart:'07:00',timeEnd:'09:00'},{id:'snack1',label:'Collation',emoji:'🥜',timeStart:'10:30',timeEnd:'11:30'},{id:'lunch',label:'Déjeuner',emoji:'🍱',timeStart:'12:00',timeEnd:'14:00'},{id:'dinner',label:'Dîner',emoji:'🍝',timeStart:'19:00',timeEnd:'21:00'}],
  5:[{id:'breakfast',label:'Petit-déjeuner',emoji:'🍳',timeStart:'07:00',timeEnd:'09:00'},{id:'snack1',label:'Collation matin',emoji:'🥜',timeStart:'10:00',timeEnd:'11:00'},{id:'lunch',label:'Déjeuner',emoji:'🍱',timeStart:'12:00',timeEnd:'14:00'},{id:'snack2',label:'Collation',emoji:'🍎',timeStart:'16:00',timeEnd:'17:00'},{id:'dinner',label:'Dîner',emoji:'🍝',timeStart:'19:00',timeEnd:'21:00'}],
  6:[{id:'breakfast',label:'Petit-déjeuner',emoji:'🍳',timeStart:'07:00',timeEnd:'09:00'},{id:'snack1',label:'Collation matin',emoji:'🥜',timeStart:'10:00',timeEnd:'11:00'},{id:'lunch',label:'Déjeuner',emoji:'🍱',timeStart:'12:00',timeEnd:'14:00'},{id:'snack2',label:'Collation',emoji:'🍎',timeStart:'16:00',timeEnd:'17:00'},{id:'dinner',label:'Dîner',emoji:'🍝',timeStart:'19:00',timeEnd:'21:00'},{id:'eveningSnack',label:'Collation soir',emoji:'🥛',timeStart:'21:00',timeEnd:'22:00'}],
};

function calcNutritionTargets({ gender, age, weight, height, activity, goal }) {
  const bmr = gender === 'Homme'
    ? 10*weight + 6.25*height - 5*age + 5
    : 10*weight + 6.25*height - 5*age - 161;
  const act = { 'Sédentaire':1.2,'Légèrement actif':1.375,'Modérément actif':1.55,'Très actif':1.725,'Extrêmement actif':1.9 }[activity] || 1.55;
  const tdee = Math.round(bmr * act);
  const calMult = { 'Prise de masse':1.12,'Sèche':0.82,'Maintien':1.0,'Rééquilibrage':0.90 }[goal] || 1.0;
  const cals = Math.round(tdee * calMult);
  const r = { 'Prise de masse':{p:0.30,c:0.45,f:0.25},'Sèche':{p:0.38,c:0.32,f:0.30},'Maintien':{p:0.28,c:0.45,f:0.27},'Rééquilibrage':{p:0.33,c:0.40,f:0.27} }[goal] || {p:0.30,c:0.45,f:0.25};
  return { calories:cals, protein:Math.round(cals*r.p/4), carbs:Math.round(cals*r.c/4), fat:Math.round(cals*r.f/9) };
}

function enrichAIPlan(rawDays, mealsPerDay, targets) {
  const templates = AI_MEAL_TEMPLATES[mealsPerDay] || AI_MEAL_TEMPLATES[3];
  const DAYS = ['LUNDI','MARDI','MERCREDI','JEUDI','VENDREDI','SAMEDI','DIMANCHE'];
  const days = {};
  for (const day of DAYS) {
    const raw = rawDays[day];
    const meals = templates.map((tpl, i) => {
      const items = (raw?.meals?.[i]?.items || []).map(it => ({
        name:String(it.name||'').trim(), qty:Number(it.qty)||0, unit:String(it.unit||'g'),
        kcal:Number(it.kcal)||0, p:Number(it.p)||0, c:Number(it.c)||0, f:Number(it.f)||0,
      }));
      return { ...tpl, items, note:'' };
    });
    days[day] = { meals };
  }
  return { dailyCalories:targets.calories, dailyProtein:targets.protein, dailyCarbs:targets.carbs, dailyFat:targets.fat, days };
}

// ── Liste de produits Prime Athl (base Michel + Yohan) ──────────────────────
const PRIME_ATHL_PRODUCTS = [
  'Blanc de poulet','Poulet (filet/cuisse)','Steak','Sardines en boîte','Thon en boîte',
  'Œuf entier','Œufs durs','Fromage blanc 0%','Yaourt sport','Petit suisse','Whey protéine',
  "Flocons d'avoine","Galette d'épeautre",'Riz blanc','Pomme de terre','Patate douce',
  'Lentilles','Haricots rouges','Dattes','Haricots verts','Brocoli','Mâche / roquette',
  'Banane','Pomme','Kiwi','Fruits rouges',
  "Huile d'olive",'Beurre de cacahuète','Graines de chia','Chocolat noir 70%','Miel',
];

// ── IA — Helpers de validation JSON ─────────────────
const AI_DAYS = ['LUNDI','MARDI','MERCREDI','JEUDI','VENDREDI','SAMEDI','DIMANCHE'];

function validateAINutritionDays(parsed) {
  if (!parsed || typeof parsed !== 'object') throw new Error('Réponse IA invalide : structure manquante');
  if (!parsed.days || typeof parsed.days !== 'object') throw new Error('Réponse IA invalide : champ "days" manquant');
  for (const day of AI_DAYS) {
    if (!parsed.days[day] || typeof parsed.days[day] !== 'object') {
      parsed.days[day] = { meals: [] };
    }
    if (!Array.isArray(parsed.days[day].meals)) parsed.days[day].meals = [];
  }
  return parsed;
}

function validateAIMealItems(parsed) {
  if (!parsed || typeof parsed !== 'object') throw new Error('Réponse IA invalide : structure manquante');
  if (!Array.isArray(parsed.items)) throw new Error('Réponse IA invalide : champ "items" manquant ou non-tableau');
  return parsed;
}

function validateAIProgram(parsed) {
  if (!parsed || typeof parsed !== 'object') throw new Error('Réponse IA invalide : structure manquante');
  if (!parsed.name || typeof parsed.name !== 'string') throw new Error('Réponse IA invalide : champ "name" manquant');
  if (!Array.isArray(parsed.exercises)) throw new Error('Réponse IA invalide : champ "exercises" manquant ou non-tableau');
  if (parsed.exercises.length === 0) throw new Error('Réponse IA invalide : aucun exercice généré');
  return parsed;
}

// ── IA — Génération de plan nutrition 7 jours ───────
app.post('/api/ai/generate-nutrition', authRequired, aiLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'ai_not_configured' });
  const { gender, age, weight, height, activity, goal, mealsPerDay=3, allergies='',
          targetCalories, targetProtein, targetCarbs, targetFat, useProductList=false } = req.body || {};
  if (!gender || !age || !weight || !height || !activity || !goal) return res.status(400).json({ error: 'missing_fields' });
  let targets;
  if (targetCalories && targetProtein && targetCarbs && targetFat) {
    targets = { calories:Number(targetCalories), protein:Number(targetProtein), carbs:Number(targetCarbs), fat:Number(targetFat) };
  } else if (targetCalories) {
    const c=Number(targetCalories); const r={p:0.30,c:0.45,f:0.25};
    targets = { calories:c, protein:Math.round(c*r.p/4), carbs:Math.round(c*r.c/4), fat:Math.round(c*r.f/9) };
  } else {
    targets = calcNutritionTargets({ gender, age:Number(age), weight:Number(weight), height:Number(height), activity, goal });
  }
  const mealCount = Math.min(6, Math.max(3, Number(mealsPerDay)));
  const mealNames = (AI_MEAL_TEMPLATES[mealCount]||AI_MEAL_TEMPLATES[3]).map(t=>t.label).join(', ');
  const productConstraint = useProductList
    ? `\nALIMENTS AUTORISÉS — utilise UNIQUEMENT cette liste (adapte les quantités librement): ${PRIME_ATHL_PRODUCTS.join(' | ')}.`
    : '\nAliments variés du supermarché français.';
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 7000,
      messages: [{ role: 'user', content: `Nutritionniste expert. Plan nutrition 7 jours en JSON pur (sans markdown).

Cibles/jour: ${targets.calories}kcal | P:${targets.protein}g G:${targets.carbs}g L:${targets.fat}g
Repas (${mealCount}/j): ${mealNames}
Contraintes: allergies=${allergies||'aucune'} | objectif=${goal}${productConstraint}
Variété: varie les protéines ET les associations d'aliments d'un repas/jour à l'autre — n'accouple pas systématiquement les deux mêmes aliments (ex: éviter "flocons d'avoine + fromage blanc" à chaque fois qu'il y a des flocons d'avoine).
Unités réalistes selon l'aliment : "unité"/"pièce" pour un fruit entier (pomme, banane, kiwi…) ou un œuf, "boîte" pour une conserve (sardines, thon…), "tranche" si pertinent, "g"/"ml" sinon. N'utilise pas "g" pour tout par défaut.

Format EXACT (pas de texte autour), exemple d'unités variées :
{"days":{"LUNDI":{"meals":[{"items":[{"name":"Flocons d'avoine","qty":80,"unit":"g","kcal":296,"p":10,"c":54,"f":6},{"name":"Banane","qty":1,"unit":"unité","kcal":90,"p":1,"c":23,"f":0}]},{"items":[{"name":"Sardines en boîte","qty":1,"unit":"boîte","kcal":180,"p":20,"c":0,"f":11},{"name":"Riz blanc","qty":150,"unit":"g","kcal":195,"p":4,"c":42,"f":0}]}]},"MARDI":{...},"MERCREDI":{...},"JEUDI":{...},"VENDREDI":{...},"SAMEDI":{...},"DIMANCHE":{...}}}
Chaque jour: exactement ${mealCount} repas. Items: EXACTEMENT 2-3 aliments par repas (pas plus). Macros cohérentes. IMPORTANT: termine le JSON complètement, tous les 7 jours.` }]
    });
    const block0 = msg.content?.find(b => b.type === 'text');
    if (!block0) throw new Error('Réponse IA vide');
    let raw = block0.text.trim().replace(/^```json\s*/i,'').replace(/^```\s*/,'').replace(/```\s*$/,'');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch(parseErr) {
      // Tentative de réparation : JSON tronqué par la limite de tokens
      const lastBracket = raw.lastIndexOf(']}');
      if (lastBracket === -1) throw new Error('Réponse IA illisible — JSON tronqué');
      let repaired = raw.slice(0, lastBracket + 2) + ']}}}';
      try { parsed = JSON.parse(repaired); } catch { throw new Error('Réponse IA illisible — réparation impossible'); }
    }
    validateAINutritionDays(parsed);
    const plan = enrichAIPlan(parsed.days, mealCount, targets);
    res.json({ targets, plan });
  } catch(e) {
    console.error('AI nutrition error:', e.message);
    res.status(500).json({ error: 'generation_failed' });
  }
});

// ── IA — Régénérer un repas ──────────────────────────
app.post('/api/ai/regenerate-meal', authRequired, aiLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'ai_not_configured' });
  const { day, dayLabel, mealLabel, targetKcal, targetProtein, allergies, goal } = req.body || {};
  const dayName = day || dayLabel || '';
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 600,
      messages: [{ role: 'user', content: `Régénère le repas "${mealLabel}" du ${dayName}, avec une association d'aliments différente de l'habituelle (varie les duos, ex: évite systématiquement "flocons d'avoine + fromage blanc").
Budget: ~${targetKcal} kcal, ~${targetProtein}g protéines | Objectif: ${goal} | Allergies: ${allergies||'aucune'}
Unités réalistes selon l'aliment : "unité"/"pièce" pour un fruit entier ou un œuf, "boîte" pour une conserve, "tranche" si pertinent, "g"/"ml" sinon (pas "g" pour tout par défaut).
Réponds UNIQUEMENT en JSON sans markdown, EXACTEMENT 2-3 aliments : {"items":[{"name":"Banane","qty":1,"unit":"unité","kcal":90,"p":1,"c":23,"f":0},{"name":"...","qty":100,"unit":"g","kcal":120,"p":10,"c":15,"f":3}]}` }]
    });
    const block = msg.content?.find(b => b.type === 'text');
    if (!block) throw new Error('Réponse IA vide');
    const raw = block.text.trim().replace(/^```json\s*/i,'').replace(/^```\s*/,'').replace(/```\s*$/,'');
    const parsed = validateAIMealItems(JSON.parse(raw));
    res.json({ items: parsed.items.map(it=>({name:String(it.name||'').trim(),qty:Number(it.qty)||0,unit:String(it.unit||'g'),kcal:Number(it.kcal)||0,p:Number(it.p)||0,c:Number(it.c)||0,f:Number(it.f)||0})) });
  } catch(e) {
    console.error('AI regen meal error:', e.message);
    res.status(500).json({ error: 'regeneration_failed' });
  }
});

// ── IA — Génération de programme ────────────────────
app.post('/api/ai/generate-program', authRequired, aiLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'ai_not_configured' });
  const { level, goal, days, equipment, gender, age, weight, height } = req.body || {};
  if (!level || !goal || !days || !equipment) return res.status(400).json({ error: 'missing_fields' });
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const profileExtra = [
      gender && `- Genre : ${gender}`,
      age && `- Âge : ${age} ans`,
      weight && `- Poids : ${weight} kg`,
      height && `- Taille : ${height} cm`,
    ].filter(Boolean).join('\n');
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1200,
      messages: [{ role: 'user', content: `Tu es un coach sportif expert. Génère une séance d'entraînement adaptée :
- Niveau : ${level}
- Objectif : ${goal}
- Jours dispo par semaine : ${days}
- Équipement : ${equipment}${profileExtra?'\n'+profileExtra:''}

Réponds UNIQUEMENT avec un JSON valide (pas de markdown, pas de backticks) dans ce format exact :
{"name":"Nom de la séance","muscles":"Groupes musculaires","tip":"Conseil global en 1 phrase","exercises":[{"name":"Nom exercice","muscle":"Groupe musculaire","sets":3,"reps":"10-12","rest":"60s","tip":"Conseil technique en 1 phrase courte"}]}

Génère 5 à 7 exercices. Débutant = exercices simples avec machines/guidés. Avancé = mouvements composés lourds. Adapte les séries/reps à l'objectif (masse=6-10 reps lourds, sèche=12-15 reps légers, force=3-5 reps max).` }]
    });
    const block1 = msg.content?.find(b => b.type === 'text');
    if (!block1) throw new Error('Réponse IA vide');
    const raw = block1.text.trim().replace(/^```json\s*/i,'').replace(/^```\s*/,'').replace(/```\s*$/,'');
    const program = validateAIProgram(JSON.parse(raw));
    res.json({ program });
  } catch(e) {
    console.error('AI generate error:', e.message);
    res.status(500).json({ error: 'generation_failed' });
  }
});

// ── Push subscriptions ────────────────────────────────
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ key: VAPID_PUBLIC_KEY || null });
});

app.get('/api/push/status', authRequired, (req, res) => {
  const entry = DATA.pushSubscriptions[req.user.id];
  const devices = entry?.devices || (entry ? [entry] : []);
  const active = devices.filter(d => !d.invalidatedAt);
  res.json({
    subscribed: active.length > 0,
    deviceCount: active.length,
    endpoints: active.map(d => d.endpoint?.slice(0, 60)),
    vapidConfigured: !!VAPID_PUBLIC_KEY,
    invalidated: devices.filter(d => d.invalidatedAt).length,
  });
});

app.post('/api/push/subscribe', authRequired, (req, res) => {
  const { subscription } = req.body || {};
  if (!subscription) return res.status(400).json({ error: 'subscription_required' });
  const entry = DATA.pushSubscriptions[req.user.id];
  // Multi-appareil : ajouter la subscription sans écraser les autres
  if (entry?.devices) {
    // Un nouvel abonnement remplace les appareils déjà marqués morts (404/410) : sinon ils s'accumulent
    // et prennent des places sur les 5 appareils autorisés.
    entry.devices = entry.devices.filter(d => !d.invalidatedAt || d.endpoint === subscription.endpoint);
    // Remplacer si même endpoint, sinon ajouter (max 5 appareils)
    const idx = entry.devices.findIndex(d => d.endpoint === subscription.endpoint);
    if (idx >= 0) entry.devices[idx] = subscription;
    else { entry.devices.push(subscription); if (entry.devices.length > 5) entry.devices.shift(); }
  } else if (entry && entry.endpoint && entry.endpoint !== subscription.endpoint) {
    // Migration : ancienne sub unique → multi-appareils
    DATA.pushSubscriptions[req.user.id] = { devices: [entry.invalidatedAt ? subscription : entry, subscription].filter((v,i,a) => a.findIndex(x=>x.endpoint===v.endpoint)===i) };
  } else {
    // Première inscription ou même endpoint → objet simple (rétrocompatible)
    DATA.pushSubscriptions[req.user.id] = subscription;
  }
  persist();
  console.log('[push] subscribe', req.user.id, subscription.endpoint?.slice(0, 60));
  res.json({ ok: true });
});

app.delete('/api/push/subscribe', authRequired, (req, res) => {
  const endpoint = req.body?.endpoint;
  const entry = DATA.pushSubscriptions[req.user.id];
  if (endpoint && entry?.devices) {
    entry.devices = entry.devices.filter(d => d.endpoint !== endpoint);
    if (!entry.devices.length) delete DATA.pushSubscriptions[req.user.id];
  } else {
    delete DATA.pushSubscriptions[req.user.id];
  }
  persist();
  res.json({ ok: true });
});

// ── Test push — envoie une vraie notif pour vérifier que la chaîne fonctionne ──
app.post('/api/push/test', authRequired, async (req, res) => {
  if (!VAPID_PUBLIC_KEY) return res.json({ ok: false, reason: 'Notifications non configurées sur le serveur (clés VAPID absentes)' });
  const entry = DATA.pushSubscriptions[req.user.id];
  const subs = entry?.devices ? entry.devices.filter(d => !d.invalidatedAt) : (entry && !entry.invalidatedAt ? [entry] : []);
  if (!subs.length) return res.json({ ok: false, reason: 'Aucun appareil enregistré ou appareil expiré — touche Off puis On', code: 'no_device' });
  const out = await sendPush(req.user.id, { title: '🔔 Test Prime Athl', body: 'Si tu vois ceci, les notifications fonctionnent !', url: '/Muscu.html' });
  const delivered = out.results.filter(r => r.ok).length;
  if (delivered > 0) return res.json({ ok: true, deviceCount: subs.length, delivered });
  const first = out.results[0] || {};
  const sc = first.statusCode;
  let reason = `Refusé par le service de notifications (${sc || 'erreur réseau'})`;
  if (sc === 404 || sc === 410) reason = 'Appareil expiré — réparation automatique…';
  else if (sc === 401 || sc === 403) reason = 'Clés VAPID du serveur refusées (clés modifiées ?) — touche Off puis On';
  res.json({ ok: false, reason, code: sc === 404 || sc === 410 ? 'expired' : 'rejected', statusCode: sc || 0 });
});

// ── Alarme "repos terminé" ──────────────────────────
// Le compte à rebours de repos tourne côté client, mais le JS d'un onglet en arrière-plan est
// suspendu par le navigateur (surtout iOS Safari) : impossible de garantir qu'un setTimeout côté
// client sonnera à l'heure s'il faut sonner même app fermée/téléphone verrouillé. On planifie
// donc l'alerte ICI, côté serveur, dès que le repos démarre — le serveur continue de tourner
// indépendamment de l'état de l'onglet, et déclenche une vraie notification push au bon moment.
// En mémoire (pas persisté) : un redémarrage serveur pendant un repos en cours annule l'alarme
// silencieusement — fenêtre de quelques minutes, risque accepté plutôt qu'une file de jobs pour
// une alerte annexe (le compte à rebours flottant dans l'app reste la référence principale).
const restAlarms = new Map(); // userId -> Timeout

app.post('/api/rest-timer/schedule', authRequired, (req, res) => {
  const { seconds, exerciseName } = req.body || {};
  const raw = parseInt(seconds);
  if (!raw || raw <= 0) return res.status(400).json({ error: 'invalid_seconds' });
  const secs = Math.min(1200, raw);
  const prev = restAlarms.get(req.user.id);
  if (prev) clearTimeout(prev);
  const name = exerciseName ? String(exerciseName).trim().slice(0, 60) : '';
  const t = setTimeout(() => {
    restAlarms.delete(req.user.id);
    pushToUser(req.user.id, {
      title: '⏱ Repos terminé',
      body: name ? `C'est reparti pour "${name}" !` : "C'est reparti pour la série suivante !",
      url: '/Muscu.html',
    });
  }, secs * 1000);
  t.unref?.(); // ne bloque pas l'arrêt propre du process si jamais nécessaire
  restAlarms.set(req.user.id, t);
  res.json({ ok: true });
});

// Annule l'alarme en attente (repos passé, série suivante démarrée avant la fin, séance
// fermée...) — sans ça une notif "repos terminé" arriverait en double/à contretemps après que
// l'athlète a déjà repris (le bip local a déjà sonné pendant qu'il regardait l'app).
app.post('/api/rest-timer/cancel', authRequired, (req, res) => {
  const prev = restAlarms.get(req.user.id);
  if (prev) { clearTimeout(prev); restAlarms.delete(req.user.id); }
  res.json({ ok: true });
});

// ── Server + Socket.IO ──────────────────────────────
const server = http.createServer(app);
// Même liste blanche que le CORS REST (origin:'*' + credentials est de toute façon interdit par
// les navigateurs) : le client passe désormais par le cookie httpOnly, donc `credentials: true`
// est indispensable ici pour que ce cookie soit transmis lors du handshake cross-origin (dev).
const io = new SocketIOServer(server, {
  cors: {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (CORS_ORIGINS.length === 0) return cb(null, true); // dev
      if (CORS_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error('CORS blocked'), false);
    },
    credentials: true,
  },
});

io.use((socket, next) => {
  // Le token vit dans le cookie httpOnly pa_token (posé au login) et est transmis
  // automatiquement au handshake via `withCredentials`. On garde `auth.token` en repli pour
  // rétro-compatibilité (anciens clients / usage non-navigateur).
  let token = socket.handshake.auth?.token;
  if (!token) {
    const rawCookie = socket.handshake.headers?.cookie;
    if (rawCookie) {
      try { token = cookie.parse(rawCookie).pa_token; } catch {}
    }
  }
  if (!token) return next(new Error('no_token'));
  try {
    socket.user = verify(token);
    const u = DATA.users[socket.user.id];
    if (!u) return next(new Error('user_not_found'));
    if ((socket.user.tv ?? 0) !== (u.tokenVersion || 0)) return next(new Error('token_revoked'));
    next();
  }
  catch { next(new Error('bad_token')); }
});

io.on('connection', (socket) => {
  socket.join('user:' + socket.user.id);
});

// ── Séances Premium ──────────────────────────────────────────────────────────

const SEANCES_DIR = path.join(__dirname, 'seances');

// Charge toutes les séances depuis le dossier au démarrage
function loadSeances() {
  const seances = [];
  if (!fs.existsSync(SEANCES_DIR)) return seances;
  const categories = fs.readdirSync(SEANCES_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory()).map(d => d.name);
  for (const cat of categories) {
    const catDir = path.join(SEANCES_DIR, cat);
    const files = fs.readdirSync(catDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(catDir, file), 'utf8'));
        seances.push(data);
      } catch (e) { console.warn('[seances] Erreur lecture', file, e.message); }
    }
  }
  return seances;
}
let SEANCES_CACHE = loadSeances();

// Liste des séances (premium only)
app.get('/api/seances', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(401).json({ error: 'not_found' });
  if (!u.premium && !userHasAccess(u, 'explorer')) return res.status(403).json({ error: 'premium_required' });
  const category = req.query.category;
  const list = category ? SEANCES_CACHE.filter(s => s.category === category) : SEANCES_CACHE;
  res.json(list);
});

// Séance aléatoire (premium only)
app.get('/api/seances/random', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(401).json({ error: 'not_found' });
  if (!u.premium && !userHasAccess(u, 'explorer')) return res.status(403).json({ error: 'premium_required' });
  const category = req.query.category;
  const pool = SEANCES_CACHE.filter(s => s.random !== false && (!category || s.category === category));
  if (!pool.length) return res.status(404).json({ error: 'no_seance' });
  res.json(pool[Math.floor(Math.random() * pool.length)]);
});

// Activer premium via code d'accès
// Rate-limit strict : 5 tentatives / 15 min par utilisateur (anti brute-force sur les codes)
const premiumUnlockLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => 'premium:' + (req.user?.id || ipKeyGenerator(req.ip)),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', detail: 'Trop de tentatives. Réessaie dans 15 minutes.' },
});
app.post('/api/premium/unlock', authRequired, premiumUnlockLimiter, (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'code_required' });
  const rawCodes = (process.env.PREMIUM_CODES || '').split(',').map(c => c.trim()).filter(Boolean);
  const u = DATA.users[req.user.id];
  if (!u) return res.status(401).json({ error: 'not_found' });
  if (u.premium) return res.json({ ok: true, already: true });
  // Vérifier code valide via comparaison timing-safe (anti timing-attack), sans fuiter la longueur
  const found = rawCodes.find(c => safeEqual(String(code), c));
  if (!found) return res.status(400).json({ error: 'invalid_code' });
  const used = DATA.premiumCodes || {};
  if (used[found]) return res.status(400).json({ error: 'code_already_used' });
  // Activer
  DATA.premiumCodes[found] = { usedBy: req.user.id, usedAt: Date.now() };
  u.premium = true;
  persist();
  res.json({ ok: true });
});

// Statut premium
app.get('/api/premium/status', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(401).json({ error: 'not_found' });
  res.json({ premium: !!u.premium });
});

// Coach principal : activer premium manuellement pour un utilisateur
app.post('/api/premium/grant/:userId', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const u = DATA.users[req.params.userId];
  if (!u) return res.status(404).json({ error: 'not_found' });
  u.premium = !!req.body.enabled;
  persist();
  io.to('user:' + u.id).emit('premium-updated', { premium: u.premium });
  res.json({ ok: true, premium: u.premium });
});

// Coach principal : débloquer/révoquer l'accès complet à l'application (les 3 univers :
// Coaching, IA Programme, Explorer) pour un athlète, indépendamment de Stripe/de l'essai.
app.post('/api/access/grant/:userId', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const u = DATA.users[req.params.userId];
  if (!u) return res.status(404).json({ error: 'not_found' });
  u.fullAccess = !!req.body.enabled;
  persist();
  io.to('user:' + u.id).emit('full-access-updated', { fullAccess: u.fullAccess });
  res.json({ ok: true, fullAccess: u.fullAccess });
});

// Coach principal : cocher / décocher l'accès à UN univers (coach, ia, explorer, programmes) ou à tous
// d'un coup ({ all: true|false }). Un choix explicite l'emporte sur l'accès complet / l'abonnement.
app.post('/api/access/universes/:userId', authRequired, coachOnly, mainCoachOnly, (req, res) => {
  const u = DATA.users[req.params.userId];
  if (!u || u.role === 'coach') return res.status(404).json({ error: 'not_found' });
  const next = applyUniverseChange(u.universeAccess, req.body);
  if (!next) return res.status(400).json({ error: 'invalid_universe' });
  u.universeAccess = next;
  persist();
  io.to('user:' + u.id).emit('universe-access-updated', { universeAccess: next });
  res.json({ ok: true, universeAccess: next });
});

// ── Training Programs (Programmes d'entraînement) ───────────────────────────
// Catalogue de programmes achetables, avec suivi de progression par utilisateur.

const TP_CATEGORIES = [
  { id: 'jambes', label: 'Focus Jambes', emoji: '🦵' },
  { id: 'dos', label: 'Focus Dos', emoji: '🔙' },
  { id: 'pecs', label: 'Focus Pectoraux', emoji: '💪' },
  { id: 'epaules', label: 'Focus Épaules', emoji: '🏔️' },
  { id: 'bras', label: 'Focus Bras', emoji: '💪' },
  { id: 'fullbody', label: 'Full Body', emoji: '🔥' },
  { id: 'masse', label: 'Prise de masse', emoji: '📈' },
  { id: 'sèche', label: 'Perte de gras', emoji: '🔥' },
  { id: 'fessiers', label: 'Fessiers', emoji: '🍑' },
];

app.get('/api/training-programs/categories', (req, res) => {
  res.json(TP_CATEGORIES);
});

app.get('/api/training-programs', (req, res) => {
  const { category, level } = req.query;
  let list = Object.values(DATA.trainingPrograms || {}).filter(p => p.published);
  if (category) list = list.filter(p => p.category === category);
  if (level) list = list.filter(p => p.level === level);
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const safe = list.map(p => ({
    id: p.id, name: p.name, shortDescription: p.shortDescription, coverImage: p.coverImage,
    duration: p.duration, price: p.price, level: p.level, category: p.category,
    sessionsPerWeek: p.sessionsPerWeek, weekCount: (p.weeks || []).length,
    emoji: p.emoji || '', frequency: p.frequency || '',
  }));
  res.json(safe);
});

app.get('/api/training-programs/my-programs', authRequired, (req, res) => {
  const purchases = Object.values(DATA.userPurchasedPrograms || {}).filter(p => p.userId === req.user.id);
  const result = purchases.map(purchase => {
    const prog = DATA.trainingPrograms[purchase.programId];
    if (!prog) return null;
    const totalSessions = (prog.weeks || []).reduce((s, w) => s + (w.sessions || []).length, 0);
    const completed = (purchase.completedSessions || []).length;
    return {
      purchaseId: purchase.id,
      programId: prog.id, name: prog.name, coverImage: prog.coverImage,
      duration: prog.duration, level: prog.level, category: prog.category,
      weekCount: (prog.weeks || []).length, totalSessions,
      completedSessions: completed,
      progress: totalSessions > 0 ? Math.round((completed / totalSessions) * 100) : 0,
      lastSessionAt: purchase.lastSessionAt || null,
      purchasedAt: purchase.purchasedAt,
    };
  }).filter(Boolean);
  res.json(result);
});

// authRequired : le contenu complet d'un programme (semaines/séances/exercices) est un bien
// payant — seuls les utilisateurs qui l'ont acheté (ou le coach principal) reçoivent le détail
// complet (weeks). Tout autre utilisateur connecté reçoit un aperçu sans les exercices, suffisant
// pour afficher la page produit / le bouton d'achat, mais pas pour suivre le programme.
app.get('/api/training-programs/:id', authRequired, (req, res) => {
  const prog = DATA.trainingPrograms[req.params.id];
  if (!prog || !prog.published) return res.status(404).json({ error: 'not_found' });
  const u = DATA.users[req.user.id];
  const isAdmin = u && isMainCoach(u);
  const hasPurchased = Object.values(DATA.userPurchasedPrograms || {}).some(
    p => p.userId === req.user.id && p.programId === prog.id
  );
  // Programme gratuit (price <= 0) : accessible intégralement par tous les connectés
  if (isAdmin || hasPurchased || !prog.price || prog.price <= 0) {
    return res.json(prog);
  }
  // Aperçu : tout sauf le contenu des exercices (les semaines gardent leur structure mais les
  // séances ne montrent que le nom et le nombre d'exercices, pas le détail)
  const preview = {
    ...prog,
    weeks: (prog.weeks || []).map(w => ({
      ...w,
      sessions: (w.sessions || []).map(s => ({
        name: s.name,
        exerciseCount: (s.exercises || []).length,
        exercises: undefined,
      })),
    })),
    _preview: true,
  };
  res.json(preview);
});

app.get('/api/training-programs/:id/my-progress', authRequired, (req, res) => {
  const purchase = Object.values(DATA.userPurchasedPrograms || {}).find(
    p => p.userId === req.user.id && p.programId === req.params.id
  );
  if (!purchase) return res.status(404).json({ error: 'not_purchased' });
  const prog = DATA.trainingPrograms[purchase.programId];
  if (!prog) return res.status(404).json({ error: 'not_found' });
  const totalSessions = (prog.weeks || []).reduce((s, w) => s + (w.sessions || []).length, 0);
  const completed = (purchase.completedSessions || []).length;
  res.json({
    purchaseId: purchase.id,
    completedSessions: purchase.completedSessions || [],
    lastSessionAt: purchase.lastSessionAt || null,
    progress: totalSessions > 0 ? Math.round((completed / totalSessions) * 100) : 0,
    totalSessions,
  });
});

app.post('/api/training-programs/:id/progress', authRequired, (req, res) => {
  const { weekIndex, sessionIndex } = req.body || {};
  if (weekIndex === undefined || sessionIndex === undefined) return res.status(400).json({ error: 'missing_fields' });
  const purchase = Object.values(DATA.userPurchasedPrograms || {}).find(
    p => p.userId === req.user.id && p.programId === req.params.id
  );
  if (!purchase) return res.status(403).json({ error: 'not_purchased' });
  const key = `w${weekIndex}s${sessionIndex}`;
  if (!purchase.completedSessions) purchase.completedSessions = [];
  if (!purchase.completedSessions.includes(key)) {
    purchase.completedSessions.push(key);
    purchase.lastSessionAt = Date.now();
    persist();
  }
  const prog = DATA.trainingPrograms[purchase.programId];
  const totalSessions = prog ? (prog.weeks || []).reduce((s, w) => s + (w.sessions || []).length, 0) : 0;
  res.json({
    completedSessions: purchase.completedSessions,
    progress: totalSessions > 0 ? Math.round((purchase.completedSessions.length / totalSessions) * 100) : 0,
  });
});

app.post('/api/training-programs/:id/uncomplete', authRequired, (req, res) => {
  const { weekIndex, sessionIndex } = req.body || {};
  const purchase = Object.values(DATA.userPurchasedPrograms || {}).find(
    p => p.userId === req.user.id && p.programId === req.params.id
  );
  if (!purchase) return res.status(403).json({ error: 'not_purchased' });
  const key = `w${weekIndex}s${sessionIndex}`;
  purchase.completedSessions = (purchase.completedSessions || []).filter(k => k !== key);
  persist();
  const prog = DATA.trainingPrograms[purchase.programId];
  const totalSessions = prog ? (prog.weeks || []).reduce((s, w) => s + (w.sessions || []).length, 0) : 0;
  res.json({
    completedSessions: purchase.completedSessions,
    progress: totalSessions > 0 ? Math.round((purchase.completedSessions.length / totalSessions) * 100) : 0,
  });
});

app.post('/api/training-programs/:id/purchase', authRequired, stripeLimiter, async (req, res) => {
  const prog = DATA.trainingPrograms[req.params.id];
  if (!prog || !prog.published) return res.status(404).json({ error: 'not_found' });
  const already = Object.values(DATA.userPurchasedPrograms || {}).find(
    p => p.userId === req.user.id && p.programId === prog.id
  );
  if (already) return res.json({ alreadyOwned: true });
  if (!prog.price || prog.price <= 0) {
    const purchaseId = uid();
    DATA.userPurchasedPrograms[purchaseId] = {
      id: purchaseId, userId: req.user.id, programId: prog.id,
      purchasedAt: Date.now(), completedSessions: [], lastSessionAt: null,
    };
    persist();
    return res.json({ ok: true, free: true, purchaseId });
  }
  if (!stripe) return res.status(503).json({ error: 'stripe_not_configured' });
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  try {
    let customerId = u.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: u.email, metadata: { userId: u.id } });
      customerId = customer.id;
      u.stripeCustomerId = customerId;
      persist();
    }
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'eur',
          product_data: { name: prog.name, description: prog.shortDescription || '' },
          unit_amount: prog.price,
        },
        quantity: 1,
      }],
      metadata: { type: 'training_program', programId: prog.id, userId: u.id },
      success_url: `${PUBLIC_URL}/Muscu.html?tp_purchased=${prog.id}`,
      cancel_url: `${PUBLIC_URL}/Muscu.html?tp_cancel=1`,
    });
    res.json({ url: session.url });
  } catch (e) {
    console.error('[stripe] training program checkout error:', e.message);
    res.status(500).json({ error: 'checkout_failed' });
  }
});

app.post('/api/admin/training-programs', authRequired, mainCoachOnly, (req, res) => {
  const { name, shortDescription, description, coverImage, duration, price, level, category,
    objectives, sessionsPerWeek, sessionDuration, expectedResults, weeks } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name_required' });
  const priceCents = validCatalogPriceCents(price);
  if (priceCents === null) return res.status(400).json({ error: 'invalid_price', detail: 'Prix : gratuit, ou entre 9,99 € et 499 €.' });
  const id = uid();
  DATA.trainingPrograms[id] = {
    id, name, shortDescription: shortDescription || '', description: description || '',
    coverImage: coverImage || '', duration: duration || '1month',
    price: priceCents, level: level || 'Débutant',
    category: category || 'fullbody',
    objectives: objectives || '', sessionsPerWeek: parseInt(sessionsPerWeek) || 3,
    sessionDuration: sessionDuration || '60min', expectedResults: expectedResults || '',
    published: false, weeks: weeks || [],
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  persist();
  res.json(DATA.trainingPrograms[id]);
});

// ── Import programme depuis Excel ──────────────────────────────────────────
// Le coach uploade un fichier .xlsx avec :
//  - 1 feuille INFO (métadonnées : NOM, DESCRIPTION, PRIX, DURÉE, NIVEAU, OBJECTIF, CATÉGORIE, EMOJI, FRÉQUENCE)
//  - N feuilles MODULE (ex: "MODULE 1 — MOIS 1-2") contenant PROGRAMME + SÉANCE + exercices
const uploadExcel = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
    ].includes(file.mimetype) || file.originalname?.endsWith('.xlsx') || file.originalname?.endsWith('.xls');
    cb(null, ok);
  },
});

app.post('/api/admin/training-programs/import', authRequired, mainCoachOnly, uploadExcel.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_file', message: 'Aucun fichier reçu.' });
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', raw: true, cellDates: false });
    if (!wb || !wb.SheetNames || wb.SheetNames.length === 0) {
      return res.status(400).json({ error: 'empty_workbook', message: 'Fichier Excel vide ou illisible.' });
    }

    const norm = s => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

    // ── 1. Chercher la feuille INFO ──
    const infoSheetName = wb.SheetNames.find(n => norm(n) === 'info');
    let meta = {};
    if (infoSheetName) {
      const ws = wb.Sheets[infoSheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
      // Format attendu : colonne A = clé, colonne B = valeur
      rows.forEach(row => {
        const key = norm(row[0]);
        const val = row[1];
        if (!key || key === 'champ') return; // header
        if (key === 'nom') meta.name = String(val || '').trim();
        else if (key === 'description') meta.description = String(val || '').trim();
        else if (key === 'prix') meta.price = Math.round((parseFloat(val) || 0) * 100); // € → centimes
        else if (key.includes('dur')) meta.duration = String(val || '').trim();
        else if (key === 'niveau') meta.level = String(val || '').trim();
        else if (key.includes('objectif')) meta.objectives = String(val || '').trim();
        else if (key.includes('categori') || key.includes('categor')) meta.category = String(val || '').trim();
        else if (key === 'emoji') meta.emoji = String(val || '').trim();
        else if (key.includes('frequen') || key.includes('freq')) meta.frequency = String(val || '').trim();
      });
    }

    // Convertir durée texte → clé standardisée
    const parseDuration = raw => {
      if (!raw) return '1month';
      const s = norm(raw);
      const m = s.match(/(\d+)/);
      if (!m) return '1month';
      const n = parseInt(m[1]);
      return n === 1 ? '1month' : n + 'months';
    };

    // Convertir catégorie texte → id
    const parseCategory = raw => {
      if (!raw) return 'fullbody';
      const s = norm(raw);
      const found = TP_CATEGORIES.find(c => norm(c.label) === s || c.id === s);
      return found ? found.id : raw.toLowerCase().replace(/\s+/g, '');
    };

    // ── 2. Parser les feuilles module ──
    const moduleSheets = wb.SheetNames.filter(n => n !== infoSheetName);
    if (moduleSheets.length === 0) {
      return res.status(400).json({ error: 'no_modules', message: 'Aucune feuille de module trouvée.' });
    }

    const weeks = []; // weeks = modules dans la structure existante

    moduleSheets.forEach(sheetName => {
      const ws = wb.Sheets[sheetName];
      if (!ws || !ws['!ref']) return;
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
      if (!rows.length) return;

      const module = {
        weekNumber: weeks.length + 1,
        moduleName: sheetName,
        moduleObjective: '',
        programmes: [], // sous-structure : programmes[] → sessions[]
        sessions: [],   // structure plate utilisée par le reste de l'app
      };

      // Détection de la structure : PROGRAMME N, SÉANCE N, et lignes d'exercices
      // Format attendu (comme le sample Excel) :
      //   Row: "PROGRAMME 1 — MOIS 1"
      //   Row: "Objectif : ..."
      //   Row: "SÉANCE 1 — QUADRICEPS FORCE"
      //   Row: [Exercice, Séries, Reps, Charge, Repos, Notes] ← header
      //   Row: [Back Squat, 4, 8, 80, 180, "..."] ← exercise
      //   ... etc

      let currentProgramme = null;
      let currentSession = null;
      let isInHeader = false;
      let colExercice = 0, colSeries = 1, colReps = 2, colCharge = 3, colRepos = 4, colNotes = 5;
      let moduleObjSet = false;

      const isHeaderRow = row => {
        return row.some(cell => {
          const s = norm(cell);
          return s.startsWith('exerci') || s === 'series' || s.startsWith('repeti') || s === 'reps';
        });
      };

      const detectCols = row => {
        row.forEach((cell, i) => {
          const s = norm(cell);
          if (s.startsWith('exerci')) colExercice = i;
          else if (s.startsWith('serie')) colSeries = i;
          else if (s.startsWith('repeti') || s === 'reps') colReps = i;
          else if (s.includes('charge') || s === 'kg') colCharge = i;
          else if (s.includes('repos')) colRepos = i;
          else if (s.includes('note') || s.includes('conseil')) colNotes = i;
        });
      };

      rows.forEach((row, ri) => {
        if (!row || row.every(c => !String(c || '').trim())) return;

        const first = String(row[0] || '').trim();
        const firstUp = first.toUpperCase();
        const firstNorm = norm(first);

        // Détection module titre / objectif (premières lignes non vides)
        if (ri < 4 && first) {
          // Objectif module (doit être testé AVANT le titre car "Objectif : …—…" contient un tiret)
          if (!moduleObjSet && firstNorm.startsWith('objectif')) {
            module.moduleObjective = first.replace(/^objectif\s*:\s*/i, '');
            moduleObjSet = true;
            return;
          }
          // Titre module : première ligne non-objectif, non-programme, non-séance
          if (!module._titleSet && !(/^PROGRAMME\s+\d/i.test(firstUp)) && !(/^S[ÉE]ANCE\s+\d/i.test(firstUp))) {
            module.moduleName = first;
            module._titleSet = true;
            return;
          }
        }

        // Détection PROGRAMME
        if (/^PROGRAMME\s+\d/i.test(firstUp)) {
          // Sauver la session en cours dans le programme en cours
          if (currentSession && currentSession.exercises.length > 0) {
            if (currentProgramme) currentProgramme.sessions.push(currentSession);
            module.sessions.push(currentSession);
          }
          // Sauver le programme en cours
          if (currentProgramme) module.programmes.push(currentProgramme);

          currentProgramme = { name: first, objective: '', sessions: [] };
          currentSession = null;
          return;
        }

        // Objectif après un PROGRAMME
        if (currentProgramme && !currentProgramme.objective && firstNorm.startsWith('objectif')) {
          currentProgramme.objective = first.replace(/^objectif\s*:\s*/i, '');
          return;
        }

        // Détection SÉANCE
        if (/^S[ÉE]ANCE\s+\d/i.test(firstUp)) {
          // Sauver la session en cours
          if (currentSession && currentSession.exercises.length > 0) {
            if (currentProgramme) currentProgramme.sessions.push(currentSession);
            module.sessions.push(currentSession);
          }
          currentSession = { name: first, exercises: [] };
          isInHeader = false;
          return;
        }

        // Détection header de colonnes
        if (isHeaderRow(row)) {
          detectCols(row);
          isInHeader = true;
          return;
        }

        // Ligne d'exercice (après un header et dans une séance)
        if (currentSession && isInHeader) {
          const exName = String(row[colExercice] || '').trim();
          if (!exName) return;

          const seriesVal = parseInt(String(row[colSeries] || '')) || 3;
          const repsRaw = String(row[colReps] || '').trim();
          const chargeRaw = String(row[colCharge] || '').trim();
          const reposRaw = String(row[colRepos] || '').trim();
          const notes = String(row[colNotes] || '').trim();

          const chargeNum = parseFloat(chargeRaw.replace(',', '.')) || 0;
          const isPDC = /^(PDC|PC|BW)$/i.test(chargeRaw);
          const weight = isPDC ? 0 : chargeNum;

          // Parse reps : "8" → 8, "MAX" → "MAX", "" → 10
          let repsTarget = 10;
          let repsStr = repsRaw;
          if (repsRaw && repsRaw.toUpperCase() !== 'MAX') {
            const n = parseInt(repsRaw);
            if (!isNaN(n)) repsTarget = n;
          } else if (repsRaw.toUpperCase() === 'MAX') {
            repsTarget = 10;
            repsStr = 'MAX';
          }

          // Parse repos en secondes
          let restSecs = 90;
          if (reposRaw) {
            const rn = parseInt(reposRaw);
            if (!isNaN(rn)) restSecs = rn;
          }

          const isHold = /maintien|isometr|chaise|wall\s*sit|planche|gainage/i.test(exName);

          const exercise = {
            id: uid(),
            name: exName,
            muscle: '',
            style: 'CLASSIQUE',
            rest: reposRaw || String(restSecs) + 's',
            restSeconds: restSecs,
            weightStr: isPDC ? 'PDC' : chargeRaw,
            repsStr: repsStr,
            holdSeconds: isHold ? (parseInt(repsRaw) || 45) : 0,
            notes: notes,
            sets: Array.from({ length: seriesVal }, () => ({
              weight,
              reps: 0,
              done: false,
              target: repsTarget,
              targetStr: repsStr,
            })),
          };

          currentSession.exercises.push(exercise);
        }
      });

      // Sauver la dernière session/programme en cours
      if (currentSession && currentSession.exercises.length > 0) {
        if (currentProgramme) currentProgramme.sessions.push(currentSession);
        module.sessions.push(currentSession);
      }
      if (currentProgramme) module.programmes.push(currentProgramme);

      // Si aucun PROGRAMME explicite trouvé, toutes les sessions sont dans un programme implicite
      if (module.programmes.length === 0 && module.sessions.length > 0) {
        module.programmes.push({ name: sheetName, objective: '', sessions: [...module.sessions] });
      }

      if (module.sessions.length > 0) weeks.push(module);
    });

    if (weeks.length === 0) {
      return res.status(400).json({
        error: 'no_exercises',
        message: 'Aucun exercice détecté. Vérifie que les feuilles contiennent des SÉANCES avec des exercices.',
      });
    }

    // Déterminer sessionsPerWeek
    const allSessions = weeks.reduce((s, w) => s + w.sessions.length, 0);
    const durationKey = parseDuration(meta.duration);
    const durationMonths = parseInt(durationKey) || 1;
    const sessionsPerWeek = meta.frequency
      ? (parseInt(meta.frequency) || Math.ceil(allSessions / (durationMonths * 4)))
      : Math.ceil(allSessions / (durationMonths * 4));

    const importPrice = validCatalogPriceCents(meta.price || 0);
    if (importPrice === null) return res.status(400).json({ error: 'invalid_price', detail: 'Prix du fichier : gratuit, ou entre 9,99 € et 499 €.' });
    const id = uid();
    DATA.trainingPrograms[id] = {
      id,
      name: meta.name || req.file.originalname?.replace(/\.xlsx?$/i, '') || 'Programme importé',
      shortDescription: meta.description ? meta.description.slice(0, 120) : '',
      description: meta.description || '',
      coverImage: '',
      duration: durationKey,
      price: importPrice,
      level: meta.level || 'Intermédiaire',
      category: parseCategory(meta.category),
      objectives: meta.objectives || '',
      emoji: meta.emoji || '🏋️',
      frequency: meta.frequency || '',
      sessionsPerWeek,
      sessionDuration: '60min',
      expectedResults: '',
      published: false,
      weeks,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    persist();
    res.json(DATA.trainingPrograms[id]);
  } catch (e) {
    console.error('[training-programs] import error:', e);
    res.status(500).json({ error: 'parse_failed', message: 'Erreur lors du parsing Excel: ' + (e.message || e) });
  }
});

app.put('/api/admin/training-programs/:id', authRequired, mainCoachOnly, (req, res) => {
  const prog = DATA.trainingPrograms[req.params.id];
  if (!prog) return res.status(404).json({ error: 'not_found' });
  const allowed = ['name', 'shortDescription', 'description', 'coverImage', 'duration', 'price',
    'level', 'category', 'objectives', 'sessionsPerWeek', 'sessionDuration', 'expectedResults',
    'published', 'weeks', 'emoji', 'frequency'];
  // Prix : validé seulement s'il CHANGE (un ancien programme hors bornes reste modifiable pour le reste).
  let newPrice = null;
  if (req.body.price !== undefined && (parseInt(req.body.price) || 0) !== (prog.price || 0)) {
    newPrice = validCatalogPriceCents(req.body.price);
    if (newPrice === null) return res.status(400).json({ error: 'invalid_price', detail: 'Prix : gratuit, ou entre 9,99 € et 499 €.' });
  }
  for (const k of allowed) {
    if (k !== 'price' && req.body[k] !== undefined) prog[k] = req.body[k];
  }
  if (newPrice !== null) prog.price = newPrice;
  if (req.body.sessionsPerWeek !== undefined) prog.sessionsPerWeek = parseInt(req.body.sessionsPerWeek) || 3;
  prog.updatedAt = Date.now();
  persist();
  res.json(prog);
});

app.delete('/api/admin/training-programs/:id', authRequired, mainCoachOnly, (req, res) => {
  if (!DATA.trainingPrograms[req.params.id]) return res.status(404).json({ error: 'not_found' });
  delete DATA.trainingPrograms[req.params.id];
  persist();
  res.json({ ok: true });
});

app.get('/api/admin/training-programs', authRequired, mainCoachOnly, (req, res) => {
  const list = Object.values(DATA.trainingPrograms || {});
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  res.json(list);
});

app.post('/api/admin/training-programs/:id/upload-cover', authRequired, mainCoachOnly, upload.single('cover'), async (req, res) => {
  const prog = DATA.trainingPrograms[req.params.id];
  if (!prog) return res.status(404).json({ error: 'not_found' });
  if (!req.file) return res.status(400).json({ error: 'no_file' });
  if (process.env.CLOUDINARY_URL) {
    try {
      const b64 = req.file.buffer.toString('base64');
      const dataUri = `data:${req.file.mimetype};base64,${b64}`;
      const result = await cloudinary.uploader.upload(dataUri, {
        folder: 'prime-athl/training-programs',
        transformation: [{ width: 800, height: 600, crop: 'fill', quality: 'auto' }],
      });
      prog.coverImage = result.secure_url;
    } catch (e) {
      console.error('[cloudinary] upload error:', e.message);
      return res.status(500).json({ error: 'upload_failed' });
    }
  } else {
    if (req.file.size > 500 * 1024) return res.status(413).json({ error: 'file_too_large' });
    prog.coverImage = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  }
  prog.updatedAt = Date.now();
  persist();
  res.json({ coverImage: prog.coverImage });
});

// ── Stripe routes ────────────────────────────────────

// Statut abonnement de l'utilisateur connecté
app.get('/api/stripe/status', authRequired, (req, res) => {
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  const access = {
    explorer: userHasAccess(u, 'explorer'),
    ia:       userHasAccess(u, 'ia'),
    coach:    userHasAccess(u, 'coach'),
    programmes: userHasAccess(u, 'programmes'),
  };
  res.json({
    plan: u.stripePlan || null,
    status: u.stripeStatus || null,
    inTrial: false, trialDaysLeft: 0,
    access,
    stripeEnabled: !!stripe,
  });
});

// Créer une session Checkout Stripe
app.post('/api/stripe/checkout', authRequired, stripeLimiter, async (req, res) => {
  if (!stripe) { console.error('[stripe] checkout: stripe not configured'); return res.status(503).json({ error: 'stripe_not_configured' }); }
  const { plan } = req.body || {};
  const VALID_PLANS = ['explorer', 'ia', 'coaching', 'coaching_complet'];
  if (!plan || !VALID_PLANS.includes(plan)) return res.status(400).json({ error: 'invalid_plan' });
  const priceMap = { explorer: STRIPE_PRICE_EXPLORER, ia: STRIPE_PRICE_IA, coaching: STRIPE_PRICE_COACHING, coaching_complet: STRIPE_PRICE_COACHING_COMPLET };
  const priceId = priceMap[plan];
  console.log(`[stripe] checkout plan=${plan} priceId=${priceId} userId=${req.user.id}`);
  if (!priceId) return res.status(400).json({ error: 'price_not_configured' });
  const u = DATA.users[req.user.id];
  if (!u) return res.status(404).json({ error: 'not_found' });
  try {
    // Récupérer ou créer le customer Stripe
    let customerId = u.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: u.email, metadata: { userId: u.id } });
      customerId = customer.id;
      u.stripeCustomerId = customerId;
      persist();
    }
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${PUBLIC_URL}/Muscu.html?stripe=success&plan=${plan}`,
      cancel_url: `${PUBLIC_URL}/Muscu.html?stripe=cancel`,
      allow_promotion_codes: true,
      subscription_data: { metadata: { userId: u.id, plan } },
    });
    res.json({ url: session.url });
  } catch(e) {
    console.error('[stripe] checkout error:', e.message);
    res.status(500).json({ error: 'checkout_failed' });
  }
});

// Portail client (gérer / annuler l'abonnement)
app.post('/api/stripe/portal', authRequired, stripeLimiter, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'stripe_not_configured' });
  const u = DATA.users[req.user.id];
  if (!u?.stripeCustomerId) return res.status(400).json({ error: 'no_subscription' });
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: u.stripeCustomerId,
      return_url: `${PUBLIC_URL}/Muscu.html`,
    });
    res.json({ url: session.url });
  } catch(e) {
    console.error('[stripe] portal error:', e.message);
    res.status(500).json({ error: 'portal_failed' });
  }
});

// Webhook Stripe — raw body obligatoire
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) {
    console.warn('[stripe] webhook received but stripe/webhook secret not configured — rejecting');
    return res.status(503).json({ error: 'webhook_not_configured' });
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
  } catch(e) {
    console.error('[stripe] webhook signature error:', e.message);
    return res.status(400).json({ error: 'invalid_signature' });
  }

  const applySubscription = (sub) => {
    const userId = sub.metadata?.userId;
    const plan   = sub.metadata?.plan || PRICE_TO_PLAN[sub.items?.data?.[0]?.price?.id];
    if (!userId || !DATA.users[userId]) return;
    const u = DATA.users[userId];
    u.stripePlan         = plan || u.stripePlan;
    u.stripeStatus       = sub.status; // active | past_due | canceled | ...
    u.stripeSubscriptionId = sub.id;
    persist();
    io.to('user:' + userId).emit('subscription-updated', { plan: u.stripePlan, status: u.stripeStatus });
    console.log(`[stripe] user ${u.email} → plan=${u.stripePlan} status=${u.stripeStatus}`);
  };

  switch(event.type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      applySubscription(event.data.object);
      break;
    case 'customer.subscription.deleted':
      applySubscription({ ...event.data.object, status: 'canceled' });
      break;
    case 'checkout.session.completed': {
      const sess = event.data.object;
      // Ne créditer l'achat que si le paiement est réellement encaissé. Pour un paiement par
      // carte (synchrone) payment_status vaut 'paid' dès la complétion ; mais un moyen de
      // paiement asynchrone peut compléter la session en 'unpaid'/'no_payment_required' — sans
      // ce garde-fou, le programme payant serait accordé avant l'encaissement effectif.
      if (sess.payment_status && sess.payment_status !== 'paid' && sess.payment_status !== 'no_payment_required') break;
      if (sess.metadata?.type === 'training_program') {
        const { programId, userId } = sess.metadata;
        if (userId && programId && DATA.trainingPrograms[programId]) {
          const already = Object.values(DATA.userPurchasedPrograms || {}).find(
            p => p.userId === userId && p.programId === programId
          );
          if (!already) {
            const purchaseId = uid();
            DATA.userPurchasedPrograms[purchaseId] = {
              id: purchaseId, userId, programId,
              purchasedAt: Date.now(), completedSessions: [], lastSessionAt: null,
              stripeSessionId: sess.id,
            };
            persist();
            io.to('user:' + userId).emit('program-purchased', { programId });
            console.log(`[stripe] training program purchased: user=${userId} program=${programId}`);
          }
        }
      }
      break;
    }
    default:
      break;
  }
  res.json({ received: true });
});

// Global error handlers.
// unhandledRejection : une promesse rejetée est en général localisée (une requête, un envoi
// push…) et ne corrompt pas l'état global — on log et on continue pour ne pas provoquer de
// coupure sur une erreur transitoire (ex: réseau).
process.on('unhandledRejection', (reason, p) => {
  console.error('unhandledRejection:', reason);
});
// uncaughtException : après une exception non rattrapée, le process Node est dans un état
// indéfini. Continuer à servir des requêtes risque de corrompre DATA (et donc le prochain
// pgSave/backup). On tente un flush SYNCHRONE best-effort de la base locale, puis on sort avec
// un code d'erreur pour que la plateforme (Render) relance un process propre — la source de
// vérité Postgres a déjà été sauvegardée par le debounce (~500ms) et le backup quotidien.
let fatalHandling = false;
process.on('uncaughtException', err => {
  console.error('uncaughtException:', err);
  if (fatalHandling) return;
  fatalHandling = true;
  try {
    fs.writeFileSync(DB_PATH, JSON.stringify(DATA));
    console.error('[fatal] DB locale flushée avant redémarrage');
  } catch (e) { console.error('[fatal] échec du flush DB locale:', e.message); }
  // Laisse les logs partir, puis force la sortie pour déclencher un redémarrage propre.
  setTimeout(() => process.exit(1), 100).unref();
});

// Graceful shutdown : flush DB (locale ET Postgres) avant de mourir. Corrige deux pièges qui
// faisaient qu'un redéploiement Render (SIGTERM) perdait des données en silence :
// 1) server.close() seul n'invoque son callback qu'une fois TOUTES les connexions fermées, y
//    compris les websockets Socket.IO persistantes — qu'on ne fermait jamais. Dès qu'un seul
//    client était connecté (quasi toujours en pratique), le callback ne se déclenchait donc
//    jamais et on tombait systématiquement sur la sortie forcée à 10s ci-dessous, sans le
//    moindre flush. io.close() résout ça : il déconnecte proprement tous les sockets AVANT de
//    fermer le serveur HTTP sous-jacent (qui lui a été passé à `new SocketIOServer(server,...)`).
// 2) pgSave() n'était jamais appelé ici — seul le fichier local (éphémère sur Render en offre
//    gratuite) était flushé. En production, Postgres est la source de vérité : sans ce flush,
//    la dernière modification (jusqu'à 500ms de debounce, voir persist()) pouvait être perdue.
async function gracefulShutdown(signal) {
  console.log(`[shutdown] ${signal} reçu — arrêt propre en cours`);
  // Forcer la sortie après 10s si le flush ci-dessous ne termine pas (disque/DB trop lent)
  setTimeout(() => {
    console.error('[shutdown] Sortie forcée après timeout');
    process.exit(1);
  }, 10_000).unref();
  try {
    await io.close();
    console.log('[shutdown] Serveur HTTP fermé');
  } catch (e) { console.error('[shutdown] Erreur io.close():', e.message); }
  if (saveTimer) clearTimeout(saveTimer);
  if (pgSaveTimer) clearTimeout(pgSaveTimer);
  try {
    const tmp = DB_PATH + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(DATA));
    await fs.promises.rename(tmp, DB_PATH);
    console.log('[shutdown] DB locale vidée sur disque');
  } catch (e) { console.error('[shutdown] Erreur flush DB locale:', e.message); }
  if (USE_PG) {
    try {
      await pgSave(DATA);
      console.log('[shutdown] DB Postgres synchronisée');
    } catch (e) { console.error('[shutdown] Erreur flush Postgres:', e.message); }
  }
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// Express error middleware (catches sync errors in routes)
app.use((err, req, res, next) => {
  console.error('Express error:', err);
  if (res.headersSent) return next(err);
  // Respecter le code fourni par l'erreur (ex: 413 payload-too-large levé par express.json()
  // quand un body dépasse la limite — jusqu'ici toujours masqué en 500 générique, ce qui rendait
  // le dépassement de la limite de /api/admin/restore illisible côté client). MulterError (ex:
  // LIMIT_FILE_SIZE sur /api/upload) ne porte pas de status HTTP, on la mappe explicitement.
  const isPayloadTooLarge = err.name === 'MulterError' && err.code === 'LIMIT_FILE_SIZE';
  const status = isPayloadTooLarge ? 413 : (err.status || err.statusCode);
  const code = (status && status >= 400 && status < 600) ? status : 500;
  res.status(code).json({ error: code === 413 ? 'payload_too_large' : 'server_error', ...(IS_PROD ? {} : { detail: err.message }) });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Prime Athl backend on http://0.0.0.0:${PORT}`);
  console.log(`Frontend served from ${FRONTEND}`);
  console.log(`DB file: ${DB_PATH}`);
  console.log(`Persistent storage: ${DB_PATH.startsWith('/data') ? 'YES (Render Disk)' : 'NO (ephemeral)'}`);
});
