// Plan B : lecture d'une page avec un vrai navigateur (Playwright).
// Installation (une seule fois) :  npm i playwright && npx playwright install chromium
// Si Playwright n'est pas installé, l'import échoue proprement et l'agent garde son message habituel.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Retourne le HTML de la page après exécution du JavaScript. assertPublicHost refuse les adresses internes (anti-SSRF). */
export async function fetchRenderedHtml(url, assertPublicHost, { timeoutMs = 25000 } = {}) {
  let chromium;
  try { ({ chromium } = await import('playwright')); }
  catch { throw new Error('navigateur de secours non installé'); }

  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Seuls les liens http(s) sont acceptés');
  await assertPublicHost(u.hostname);

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ userAgent: UA, locale: 'fr-FR', viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    const okHosts = new Map();
    // Bloque médias/polices (inutiles) et toute requête vers une adresse interne.
    await page.route('**/*', async (route) => {
      const req = route.request();
      if (['image', 'media', 'font'].includes(req.resourceType())) return route.abort();
      try {
        const h = new URL(req.url()).hostname;
        if (!okHosts.has(h)) okHosts.set(h, assertPublicHost(h).then(() => true, () => false));
        if (!(await okHosts.get(h))) return route.abort();
      } catch { return route.abort(); }
      return route.continue();
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    // Fait défiler pour déclencher le chargement paresseux des listes.
    await page.evaluate(async () => { for (let i = 0; i < 8; i++) { window.scrollBy(0, window.innerHeight); await new Promise((r) => setTimeout(r, 250)); } });
    return await page.content();
  } finally {
    await browser.close();
  }
}