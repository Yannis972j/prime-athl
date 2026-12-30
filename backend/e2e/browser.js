// Lancement du navigateur des tests e2e.
// IMPORTANT : on utilise le Chromium COMPLET (mode « new headless », channel 'chromium') et non le
// « chrome-headless-shell » par défaut de Playwright : ce dernier n'a pas l'API Push (PushManager) ni
// un service worker utilisable pour les notifications — l'invitation « Active les notifications »
// n'y apparaît jamais, alors qu'elle s'affiche sur un vrai navigateur. Hors CI, E2E_CHROMIUM peut
// pointer vers un Chromium local.
import { chromium } from 'playwright-core';

// L'app passe en thème « Nouvel An » du 31 déc. au 2 janv. pour tout le monde (sauf refus explicite pendant la fenêtre) :
// pour que la suite e2e ne dépende pas de la date d'exécution, chaque contexte démarre en thème « dark » avec refus
// enregistré. Un test qui veut un autre thème (ex. theme-nouvel-an.e2e.js) l'impose lui-même avec addInitScript, qui
// s'exécute APRÈS celui-ci.
export async function launchBrowser() {
  const exe = process.env.E2E_CHROMIUM;
  const browser = await chromium.launch({
    ...(exe ? { executablePath: exe } : { channel: 'chromium' }),
    args: ['--no-sandbox'],
  });
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (opts) => {
    const ctx = await newContext(opts);
    await ctx.addInitScript(() => { try { if (!localStorage.getItem('prime-theme')) { const d = new Date(); localStorage.setItem('prime-theme', 'dark'); localStorage.setItem('prime-ny-off', String(d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear())); } } catch {} });
    return ctx;
  };
  return browser;
}
