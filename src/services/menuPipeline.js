// Chaîne complète : sources (fichiers, QR, liens, texte collé) -> IA -> photos de plats -> contrôles.
import path from 'node:path';
import { httpError } from '../db.js';
import { config } from '../config.js';
import { callModel, normalizeRaw, postProcess } from './aiService.js';
import { generateMissingPhotos, imageGenEnabled } from './imageGen.js';
import { prepareImage, decodeQr, readUrlSource, safeGet, spreadsheetToText, cropToDataUrl, imageBufferToDataUrl, IMAGE_EXT } from './sourceService.js';

const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const SHEET_EXT = ['.xlsx', '.xls', '.csv', '.txt'];

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); }));
}

/** Rassemble toutes les sources en un seul paquet pour l'IA. Les sources illisibles sont signalées sans bloquer les autres. */
async function gatherSources({ files = [], text = '' }) {
  const s = { images: [], pdfs: [], texts: [], pageImages: [], cover: null, pageName: null };
  const read = []; // sources lues (affichées dans le dashboard)
  const problems = [];
  const urls = new Set();
  const addImage = async (buffer, name) => { const img = await prepareImage(buffer); s.images.push({ ...img, name }); };

  for (const f of files) {
    const ext = path.extname(f.originalname).toLowerCase();
    try {
      if (IMAGE_EXT.includes(ext) || /^image\//.test(f.mimetype)) {
        const qr = await decodeQr(f.buffer);
        if (qr) { urls.add(qr.url); read.push({ type: 'qr', name: f.originalname, url: qr.url }); }
        if (qr && qr.areaRatio > 0.2) continue; // image quasi uniquement composée d'un QR code : inutile de l'envoyer à l'IA
        await addImage(f.buffer, f.originalname);
        read.push({ type: 'image', name: f.originalname });
      } else if (ext === '.pdf') {
        s.pdfs.push({ buffer: f.buffer, name: f.originalname });
        read.push({ type: 'pdf', name: f.originalname });
      } else if (SHEET_EXT.includes(ext)) {
        s.texts.push({ label: f.originalname, text: await spreadsheetToText(f.buffer, f.originalname) });
        read.push({ type: 'tableur', name: f.originalname });
      } else problems.push(`${f.originalname} : format non pris en charge.`);
    } catch (e) { problems.push(`${f.originalname} : ${e.message}`); }
  }

  const pasted = String(text || '');
  for (const u of pasted.match(URL_RE) ?? []) urls.add(u.replace(/[),.;]+$/, ''));
  const rest = pasted.replace(URL_RE, ' ').trim();
  if (rest.length >= 20) { s.texts.push({ label: 'texte collé', text: rest.slice(0, 60000) }); read.push({ type: 'texte', chars: rest.length }); }

  for (const u of [...urls].slice(0, 5)) {
    try {
      const r = await readUrlSource(u, s.pageImages.length);
      if (r.type === 'image') { await addImage(r.buffer, r.label); read.push({ type: 'lien-image', url: u }); }
      else if (r.type === 'pdf') { s.pdfs.push({ buffer: r.buffer, name: r.label }); read.push({ type: 'lien-pdf', url: u }); }
      else { s.texts.push({ label: r.label, text: r.text }); s.pageImages.push(...r.images); if (!s.cover && r.cover) s.cover = r.cover; if (!s.pageName && r.pageName) s.pageName = r.pageName; read.push({ type: 'lien', url: u }); }
    } catch (e) { problems.push(`${u} : ${e.message}`); }
  }
  if (!s.images.length && !s.pdfs.length && !s.texts.length)
    throw httpError(422, 'Aucune source exploitable : ajoutez une image, un fichier Excel/CSV, un PDF, un lien ou du texte.', problems);
  return { s, read, problems };
}

/** Transforme les zones données par l'IA en vraies photos (recadrage de l'image, ou téléchargement depuis la page). */
async function attachPhotos(data, s, { aiImages = true } = {}) {
  const photos = {};
  const byKey = new Map();
  let n = 0;
  const jobs = [];
  for (const m of data.meals) {
    const photo = m.photo, pageImage = m.page_image;
    m.photo = undefined; m.page_image = undefined;
    let key = null, job = null;
    if (photo && s.images[photo.image - 1]) {
      const img = s.images[photo.image - 1];
      key = `img:${photo.image}:${photo.box.map(Math.round).join(',')}`;
      job = () => cropToDataUrl(img.buffer, img.width, img.height, photo.box);
      m.photo_scope = photo.scope;
    } else if (pageImage && s.pageImages[pageImage - 1]) {
      const url = s.pageImages[pageImage - 1].url;
      key = `url:${url}`;
      job = async () => { const { safeGet } = await import('./sourceService.js'); return imageBufferToDataUrl((await safeGet(url, { maxBytes: 6e6 })).body); };
      m.photo_scope = 'dish';
    }
    if (!key) continue;
    if (!byKey.has(key)) { const id = `p${++n}`; byKey.set(key, id); jobs.push({ id, job }); }
    m.photo_id = byKey.get(key);
  }
  await pool(jobs.slice(0, 80), 4, async ({ id, job }) => {
    try { const d = await job(); if (d) photos[id] = d; } catch (e) { console.error(`[photos] ${id} : ${e.message}`); }
  });
  for (const m of data.meals) if (m.photo_id && !photos[m.photo_id]) { m.photo_id = null; m.photo_scope = undefined; }

  // Photos répétées : la première la garde (sauf photo de « section », qui montre plusieurs plats), les autres seront générées.
  const users = new Map();
  for (const m of data.meals) if (m.photo_id) { if (!users.has(m.photo_id)) users.set(m.photo_id, []); users.get(m.photo_id).push(m); }
  for (const group of users.values()) {
    if (group.length < 2) continue;
    group.forEach((m, i) => { if (m.photo_scope === 'section' || i > 0) { m.photo_id = null; m.photo_scope = undefined; } });
  }
  const stillUsed = new Set(data.meals.map((m) => m.photo_id).filter(Boolean));
  for (const id of Object.keys(photos)) if (!stillUsed.has(id)) delete photos[id];

  // Plats sans photo (aucune, placeholder ou répétée) : Gemini propose une image.
  if (aiImages && imageGenEnabled()) {
    const missing = data.meals.filter((m) => !m.photo_id);
    if (missing.length) await generateMissingPhotos(missing, photos, data.restaurant?.name);
  }
  data.photos = photos;
}

/** Image du restaurant (couverture de la page web) -> photo « restaurant » du résultat. Un échec ne bloque jamais l'analyse. */
async function attachRestaurantPhoto(data, s) {
  const box = data.restaurant.photo; // zone repérée par l'IA dans une image/capture (bannière du restaurant)
  data.restaurant.photo = undefined;
  // 1) image de couverture de la page web (la plus propre) ; 2) sinon recadrage de la bannière dans l'image envoyée.
  if (s.cover) {
    try {
      const r = await safeGet(s.cover, { maxBytes: 6e6 });
      if (String(r.headers['content-type'] || '').toLowerCase().startsWith('image/')) {
        data.photos.restaurant = await imageBufferToDataUrl(r.body, 1000);
        data.restaurant.photo_id = 'restaurant';
        data.restaurant.photo_source = s.cover;
        return;
      }
    } catch (e) { console.error(`[photo-restaurant] ${e.message}`); }
  }
  const img = box && s.images[box.image - 1];
  if (!img) return;
  try {
    const d = await cropToDataUrl(img.buffer, img.width, img.height, box.box, 1000);
    if (d) { data.photos.restaurant = d; data.restaurant.photo_id = 'restaurant'; data.restaurant.photo_source = 'capture'; }
  } catch (e) { console.error(`[photo-restaurant] ${e.message}`); }
}

export async function analyzeInputs(input, categories) {
  const { s, read, problems } = await gatherSources(input);
  const withPhotos = input.photos !== false;
  const { raw, usage } = await callModel(s, categories, { photos: withPhotos });
  const data = normalizeRaw(raw);
  if (!data.restaurant.name && s.pageName) data.restaurant.name = s.pageName.slice(0, 255); // nom lu directement sur le titre de la page
  if (!data.meals.length) {
    console.error('[ia] Aucun plat extrait. Clés reçues : ' + Object.keys(raw ?? {}).join(', '));
    console.error('[ia] Réponse brute (3000 premiers caractères) :\n' + JSON.stringify(raw, null, 2).slice(0, 3000));
  }
  if (withPhotos) { await attachPhotos(data, s, { aiImages: input.aiImages !== false }); await attachRestaurantPhoto(data, s); } else data.photos = {};
  return postProcess(data, categories, { provider: config.provider, model: config.model, images: s.images.length, sources: read, source_errors: problems, usage });
}