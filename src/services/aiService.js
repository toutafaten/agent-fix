import OpenAI from 'openai';
import { config } from '../config.js';
import { httpError } from '../db.js';
import { SYSTEM_PROMPT, JSON_FORMAT_PROMPT } from '../prompts/systemPrompt.js';
import { MENU_RESPONSE_FORMAT } from './menuSchema.js';
import { resolveCategoryId, norm } from './categoryService.js';
import { DAY_KEYS, RANGE_RE, normalizePhone } from '../utils/validators.js';

let openaiClient = null;
const getOpenAI = () => (openaiClient ??= new OpenAI({ apiKey: config.openaiKey, timeout: 180_000, maxRetries: 2 }));

/**
 * sources = { images: [{buffer, mimetype, name}], pdfs: [{buffer, name}], texts: [{label, text}] }
 * Les images sont numérotées dans l'ordre d'envoi (IMAGE 1, IMAGE 2...) : le modèle s'en sert pour situer les photos de plats.
 */
const header = (categories, s, opts = {}) =>
  `Catégories WASSLA autorisées (recopier le nom exact) :\n${JSON.stringify(categories.map((c) => c.name))}\n\n` +
  `Sources fournies pour le même restaurant : ${s.images.length} image(s), ${s.pdfs.length} PDF, ${s.texts.length} texte(s)/page(s) web. ` +
  `Les images portent les numéros IMAGE 1 à IMAGE ${s.images.length || 0}. Remplis la structure demandée en combinant toutes les sources (sans doublons).` +
  (opts.photos === false ? "\nN'extrais PAS les photos : mets photo = null et page_image = null pour tous les plats." : '');

export async function callModel(sources, categories, opts = {}) {
  if (config.provider === 'openai' && sources.pdfs.length) throw httpError(422, 'Les PDF ne sont lus qu’avec Gemini (AI_PROVIDER=gemini). Convertissez le PDF en images ou changez de fournisseur.');
  return config.provider === 'gemini' ? callGemini(sources, categories, opts) : callOpenAI(sources, categories, opts);
}

async function callOpenAI(s, categories, opts) {
  const content = [{ type: 'text', text: header(categories, s, opts) }];
  s.images.forEach((f, i) => {
    content.push({ type: 'text', text: `IMAGE ${i + 1} :` });
    content.push({ type: 'image_url', image_url: { url: `data:${f.mimetype};base64,${f.buffer.toString('base64')}`, detail: 'high' } });
  });
  s.texts.forEach((t) => content.push({ type: 'text', text: `SOURCE « ${t.label} » :\n${t.text}` }));
  const res = await getOpenAI().chat.completions.create({
    model: config.openaiModel,
    temperature: 0,
    max_completion_tokens: 16000,
    response_format: MENU_RESPONSE_FORMAT,
    messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content }],
  });
  const choice = res.choices[0];
  if (choice.message.refusal) throw httpError(422, `Analyse refusée par le modèle : ${choice.message.refusal}`);
  if (choice.finish_reason === 'length') throw httpError(422, "Menu trop volumineux pour une seule analyse : envoyez moins de sources à la fois.");
  return { raw: parseJson(choice.message.content), usage: res.usage };
}

async function callGemini(s, categories, opts) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent`;
  const parts = [{ text: header(categories, s, opts) }];
  s.images.forEach((f, i) => { parts.push({ text: `IMAGE ${i + 1} :` }); parts.push({ inline_data: { mime_type: f.mimetype, data: f.buffer.toString('base64') } }); });
  s.pdfs.forEach((f, i) => { parts.push({ text: `PDF ${i + 1} :` }); parts.push({ inline_data: { mime_type: 'application/pdf', data: f.buffer.toString('base64') } }); });
  s.texts.forEach((t) => parts.push({ text: `SOURCE « ${t.label} » :\n${t.text}` }));
  const body = {
    systemInstruction: { parts: [{ text: `${SYSTEM_PROMPT}\n\n${JSON_FORMAT_PROMPT}` }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 32000 },
  };
  // Optionnel : limiter la "réflexion" du modèle (réponse plus rapide). Envoyé seulement si défini dans .env.
  // Par défaut : réflexion "low" (bien plus rapide pour lire un menu). GEMINI_THINKING_LEVEL=default pour la désactiver.
  const thinking = {};
  const lvl = process.env.GEMINI_THINKING_LEVEL?.trim().toLowerCase();
  const budget = process.env.GEMINI_THINKING_BUDGET?.trim();
  if (budget) thinking.thinkingBudget = Number(budget);
  else if (lvl && lvl !== 'default') thinking.thinkingLevel = lvl;
  else if (!lvl) thinking.thinkingLevel = 'low';
  if (Object.keys(thinking).length) body.generationConfig.thinkingConfig = thinking;

  const timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS || 180_000);
  const sizeKb = Math.round([...s.images, ...s.pdfs].reduce((n, f) => n + f.buffer.length, 0) / 1024);
  console.error(`[gemini] Envoi de ${s.images.length} image(s), ${s.pdfs.length} PDF, ${s.texts.length} texte(s) (${sizeKb} Ko) au modèle ${config.geminiModel} (timeout ${Math.round(timeoutMs / 1000)} s)...`);
  const t0 = Date.now();

  let res, json;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.geminiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      json = await res.json().catch(() => ({}));
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError')
        throw httpError(504, `Gemini n'a pas répondu en ${Math.round(timeoutMs / 1000)} s (modèle ${config.geminiModel}). Décochez « Extraire aussi les photos » ou envoyez moins de sources à la fois ; sinon vérifiez votre connexion (npm run test:gemini), essayez un autre modèle, ou augmentez GEMINI_TIMEOUT_MS.`);
      throw httpError(502, `Connexion à Gemini impossible : ${e?.cause?.code ?? e?.message ?? e}`);
    }
    console.error(`[gemini] Réponse HTTP ${res.status} reçue après ${Math.round((Date.now() - t0) / 1000)} s (essai ${attempt + 1}).`);
    if (res.status === 400 && body.generationConfig.thinkingConfig && /think/i.test(json?.error?.message ?? '')) {
      console.error('[gemini] Réglage de réflexion refusé par ce modèle : nouvel essai sans.');
      delete body.generationConfig.thinkingConfig;
      continue;
    }
    if (res.ok || ![429, 503].includes(res.status) || attempt === 2) break;
    await new Promise((r) => setTimeout(r, 8000 * (attempt + 1))); // palier gratuit : limite par minute
  }

  if (!res.ok) {
    const msg = json?.error?.message ?? '';
    console.error('[gemini]', res.status, msg);
    if (res.status === 429) throw httpError(429, 'Quota gratuit Gemini atteint : attendez une minute (ou demain si la limite journalière est atteinte).');
    if (res.status === 404) throw httpError(502, `Modèle Gemini introuvable : vérifiez GEMINI_MODEL (${config.geminiModel}).`);
    if (res.status === 403 || /API key/i.test(msg)) throw httpError(502, 'Clé Gemini invalide ou non autorisée (vérifiez GEMINI_API_KEY et la disponibilité dans votre pays).');
    throw httpError(502, `Erreur Gemini (${res.status}) : ${msg.slice(0, 200)}`);
  }
  if (json.promptFeedback?.blockReason) throw httpError(422, `Image refusée par Gemini (${json.promptFeedback.blockReason}).`);
  const cand = json.candidates?.[0];
  const text = cand?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  console.error(`[gemini] finishReason=${cand?.finishReason ?? '?'}, ${text.length} caractères reçus, tokens=${JSON.stringify(json.usageMetadata ?? {})}`);
  if (!text.trim()) throw httpError(502, `Réponse Gemini vide (${cand?.finishReason ?? 'inconnue'}), réessayez.`);
  if (cand.finishReason === 'MAX_TOKENS') throw httpError(422, "Menu trop volumineux pour une seule analyse : envoyez moins d'images à la fois.");
  return { raw: parseJson(text), usage: json.usageMetadata };
}

function parseJson(text) {
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(clean); }
  catch { throw httpError(502, 'Réponse IA illisible (JSON invalide), réessayez.'); }
}

// ---- Normalisation : garantit la structure même si le modèle oublie une clé (utile avec Gemini)
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+([.,]\d+)?$/.test(v.trim())) return Number(v.trim().replace(',', '.'));
  return null;
};
/** Zone de photo donnée par le modèle : { image (1..n), box [ymin, xmin, ymax, xmax] sur 0-1000, scope }. Retourne null si incohérente. */
function normPhoto(p) {
  if (!p || !Number.isInteger(p.image) || p.image < 1 || !Array.isArray(p.box) || p.box.length !== 4) return null;
  const b = p.box.map((v) => Math.min(1000, Math.max(0, Number(v))));
  if (b.some((v) => !Number.isFinite(v)) || b[2] - b[0] < 30 || b[3] - b[1] < 30) return null;
  return { image: p.image, box: b, scope: p.scope === 'section' ? 'section' : 'dish' };
}
export function normalizeRaw(raw = {}) {
  const r = raw.restaurant ?? {};
  const schedules = {};
  for (const k of DAY_KEYS) {
    const d = raw.schedules?.[k] ?? {};
    schedules[k] = { ranges: arr(d.ranges).filter((x) => typeof x === 'string'), closed: typeof d.closed === 'boolean' ? d.closed : null };
  }
  return {
    restaurant: { name: str(r.name), city: str(r.city), address: str(r.address), phones: arr(r.phones).map(String), email: str(r.email), description: str(r.description), photo: normPhoto(r.photo) },
    schedules,
    meals: arr(raw.meals).filter((m) => m && str(m.name)).map((m) => ({
      name: str(m.name),
      price: num(m.price),
      section: str(m.section),
      category: str(m.category),
      ingredients: arr(m.ingredients).map(String).filter(Boolean),
      description: str(m.description),
      is_beverage: !!m.is_beverage,
      variants: arr(m.variants).filter((v) => v && str(v.label)).map((v) => ({ label: str(v.label), price: num(v.price) })),
      supplements: arr(m.supplements).filter((x) => x && str(x.name)).map((x) => ({ name: str(x.name), price: num(x.price) })),
      confidence: typeof m.confidence === 'number' ? m.confidence : 0.7,
      photo: normPhoto(m.photo),
      page_image: Number.isInteger(m.page_image) && m.page_image > 0 ? m.page_image : null,
    })),
    promotions: arr(raw.promotions).filter((p) => p && str(p.title)).map((p) => ({ title: str(p.title), details: str(p.details) })),
    formulas: arr(raw.formulas).filter((f) => f && str(f.name)).map((f) => ({ name: str(f.name), price: num(f.price), details: str(f.details) })),
    service_notes: arr(raw.service_notes).map(String).filter(Boolean),
    missing_information: arr(raw.missing_information).map(String),
    uncertain_information: arr(raw.uncertain_information).filter((u) => u && u.field).map((u) => ({ field: String(u.field), reason: String(u.reason ?? ''), confidence: num(u.confidence) ?? 0.5 })),
    questions_for_admin: arr(raw.questions_for_admin).map(String),
  };
}

/** Contrôles côté serveur : on ne fait pas confiance aveuglément au modèle. */
export function postProcess(data, categories, meta = {}) {
  const missing = new Set(data.missing_information ?? []);
  const uncertain = [...(data.uncertain_information ?? [])];
  const questions = [...(data.questions_for_admin ?? [])];
  const warnings = [];

  // --- Restaurant
  const r = data.restaurant;
  for (const k of ['name', 'city', 'address', 'email', 'description']) if (!r[k]) missing.add(`restaurant.${k}`);
  r.phones_normalized = [];
  for (const raw of r.phones) {
    const n = normalizePhone(raw);
    if (n === null) uncertain.push({ field: 'restaurant.phones', reason: `Numéro non reconnu : "${raw}"`, confidence: 0.3 });
    else r.phones_normalized.push(n);
  }
  if (!r.phones_normalized.length) missing.add('restaurant.phones');
  if (r.city && r.city.length > 30) warnings.push('restaurant.city dépasse 30 caractères (limite Restaurants.city).');

  // --- Horaires
  let verified = 0, closedMentioned = false;
  for (const k of DAY_KEYS) {
    const d = data.schedules[k];
    const valid = d.ranges.filter((x) => RANGE_RE.test(x));
    if (valid.length !== d.ranges.length)
      uncertain.push({ field: `schedules.${k}`, reason: `Plage horaire invalide ignorée : ${JSON.stringify(d.ranges)}`, confidence: 0.3 });
    d.ranges = valid;
    if (valid.length) verified++;
    else if (d.closed === true) closedMentioned = true;
    else missing.add(`schedules.${k}`);
  }
  if (closedMentioned)
    questions.push('Un ou plusieurs jours sont indiqués fermés : la table Schedules de WASSLA ne gère pas les jours fermés (chaque jour exige une plage). Que faire de ces jours ?');

  // --- Plats
  const seen = new Map();
  const byCat = new Map();
  data.meals.forEach((m, i) => {
    m.category_id = resolveCategoryId(m.category, categories);
    if (!m.category) missing.add(`meals[${i}].category`);
    else if (!m.category_id) questions.push(`Catégorie « ${m.category} » (plat « ${m.name} ») absente de WASSLA : réassigner ?`);

    if (m.price === null && !m.variants.length) uncertain.push({ field: `meals[${i}].price`, reason: 'Prix illisible ou absent', confidence: 0 });
    if (m.price !== null && !Number.isInteger(m.price)) warnings.push(`meals[${i}] « ${m.name} » : prix non entier (${m.price}), Meals.price est un entier.`);
    if (m.price === null && m.variants.length) warnings.push(`meals[${i}] « ${m.name} » : plusieurs tailles, pas de prix unique (utiliser expand_variants ou choisir).`);
    if (m.name.length > 20) warnings.push(`meals[${i}] « ${m.name} » : plus de 20 caractères (limite de l'API admin WASSLA).`);
    if (m.ingredients.join(', ').length > 200) warnings.push(`meals[${i}] « ${m.name} » : ingrédients > 200 caractères (limite Meals.ingredients).`);
    if (m.confidence < 0.8) uncertain.push({ field: `meals[${i}]`, reason: `Lecture peu fiable de « ${m.name} »`, confidence: m.confidence });

    const key = `${norm(m.name)}|${m.price}`;
    if (seen.has(key)) {
      m.duplicate_of = seen.get(key);
      uncertain.push({ field: `meals[${i}]`, reason: `Doublon probable de meals[${seen.get(key)}] « ${m.name} »`, confidence: 0.9 });
    } else seen.set(key, i);

    const matched = categories.find((c) => c.id === m.category_id);
    const cn = matched?.name ?? m.category ?? '(sans catégorie)';
    const catKey = m.category_id ?? cn;
    byCat.set(catKey, { name: cn, category_id: m.category_id, meals_count: (byCat.get(catKey)?.meals_count ?? 0) + 1 });
  });
  if (!data.meals.length) missing.add('meals');

  return {
    restaurant: r,
    schedules: data.schedules,
    meals: data.meals,
    categories: [...byCat.values()],
    promotions: data.promotions,
    formulas: data.formulas,
    service_notes: data.service_notes ?? [],
    photos: data.photos ?? {},
    missing_information: [...missing],
    uncertain_information: uncertain,
    questions_for_admin: [...new Set(questions)],
    validation_warnings: warnings,
    stats: {
      meals_detected: data.meals.length,
      categories_detected: byCat.size,
      schedules_verified: `${verified}/7`,
      missing_count: missing.size,
    },
    meta,
  };
}