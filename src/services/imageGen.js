// Propose une image (Gemini) pour les plats qui n'ont pas de vraie photo : aucune, placeholder ou photo répétée.
import { config } from '../config.js';
import { imageBufferToDataUrl } from './sourceService.js';

export const imageGenEnabled = () => config.aiImages && !!config.geminiKey;

function buildPrompt(m, restaurantName) {
  const bits = [
    `Professional food photography of "${m.name}"`,
    m.section ? `(menu section: ${m.section})` : '',
    restaurantName ? `from the restaurant "${restaurantName}"` : '',
    '.',
    m.description ? `Description: ${m.description}.` : '',
    m.ingredients?.length ? `Visible ingredients: ${m.ingredients.slice(0, 8).join(', ')}.` : '',
    m.is_beverage ? 'Served in an appropriate glass or cup.' : 'Served on an appropriate plate or in its usual packaging.',
    'Appetizing, realistic, natural soft light, shallow depth of field, 3/4 angle, clean neutral background, square composition.',
    'No text, no logo, no price, no watermark, no hands, no people.',
  ];
  return bits.filter(Boolean).join(' ');
}

async function callGeminiImage(prompt, attempt = 1) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiImageModel)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.imageTimeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.geminiKey },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 2) { await new Promise((r) => setTimeout(r, 1500)); return callGeminiImage(prompt, attempt + 1); }
    if (!res.ok) throw new Error(`Gemini image ${res.status} : ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    if (json.promptFeedback?.blockReason) throw new Error(`refusé (${json.promptFeedback.blockReason})`);
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const data = parts.map((p) => (p.inlineData ?? p.inline_data)?.data).find(Boolean);
    if (!data) throw new Error('aucune image renvoyée');
    return Buffer.from(data, 'base64');
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`délai dépassé (${Math.round(config.imageTimeoutMs / 1000)} s)`);
    throw e;
  } finally { clearTimeout(timer); }
}

/** Génère une image pour chaque plat de `meals` (au plus config.maxGeneratedImages). Ajoute les images dans `photos` et marque le plat photo_generated. */
export async function generateMissingPhotos(meals, photos, restaurantName) {
  const todo = meals.slice(0, config.maxGeneratedImages);
  if (meals.length > todo.length) console.error(`[images-ia] ${meals.length} plats sans photo : limite à ${todo.length} (AI_MAX_GENERATED_IMAGES).`);
  const queue = todo.map((m, i) => ({ m, id: `g${i + 1}` }));
  let ok = 0;
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length) {
      const { m, id } = queue.shift();
      try {
        const buf = await callGeminiImage(buildPrompt(m, restaurantName));
        photos[id] = await imageBufferToDataUrl(buf);
        m.photo_id = id; m.photo_scope = 'ai'; m.photo_generated = true;
        ok++;
      } catch (e) { console.error(`[images-ia] « ${m.name} » : ${e.message}`); }
    }
  }));
  console.error(`[images-ia] ${ok}/${todo.length} image(s) proposée(s) par ${config.geminiImageModel}.`);
}