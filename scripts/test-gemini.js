// Diagnostic rapide :  npm run test:gemini
// 1) liste les modèles utilisables avec votre clé  2) fait un appel minimal chronométré
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env'), override: true });

const key = process.env.GEMINI_API_KEY?.trim();
const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
if (!key) { console.error('GEMINI_API_KEY manquante dans .env'); process.exit(1); }
const H = { 'content-type': 'application/json', 'x-goog-api-key': key };

async function timed(label, fn) {
  const t = Date.now();
  try { const r = await fn(); console.log(`${label} : OK en ${((Date.now() - t) / 1000).toFixed(1)} s`); return r; }
  catch (e) { console.log(`${label} : ÉCHEC après ${((Date.now() - t) / 1000).toFixed(1)} s -> ${e?.cause?.code ?? e?.name}: ${e?.message}`); return null; }
}

await timed('Liste des modèles', async () => {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: H, signal: AbortSignal.timeout(30_000) });
  const j = await r.json();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${j?.error?.message ?? ''}`);
  const ok = (j.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace('models/', ''));
  console.log('Modèles generateContent disponibles :\n  ' + ok.filter((n) => /flash|pro/.test(n)).join('\n  '));
  console.log(ok.includes(model) ? `\n-> "${model}" est bien dans la liste.` : `\n-> ATTENTION : "${model}" n'est PAS dans la liste, choisissez-en un ci-dessus.`);
});

await timed(`Appel texte simple (${model})`, async () => {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: H, signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Réponds uniquement : OK' }] }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${j?.error?.message ?? ''}`);
  console.log('Réponse :', j.candidates?.[0]?.content?.parts?.map((p) => p.text).join('').trim());
  console.log('Tokens :', JSON.stringify(j.usageMetadata));
});
