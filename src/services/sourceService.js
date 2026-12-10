// Lecture des sources d'un menu : images, QR codes, liens web, Excel/CSV, PDF.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import path from 'node:path';
import sharp from 'sharp';
import jsQR from 'jsqr';
import ExcelJS from 'exceljs';
import * as cheerio from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

// ---------------------------------------------------------------- Images
/** Redresse (EXIF), réduit à 2000 px max et recompresse : plus rapide pour l'IA, coordonnées stables pour le recadrage. */
export async function prepareImage(buffer) {
  const { data, info } = await sharp(buffer, { failOn: 'none' }).rotate()
    .resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer({ resolveWithObject: true });
  return { buffer: data, width: info.width, height: info.height, mimetype: 'image/jpeg' };
}

const toUrl = (s) => {
  const t = String(s ?? '').trim();
  if (/^https?:\/\/\S+$/i.test(t)) return t;
  if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\/\S*$/i.test(t)) return 'https://' + t;
  return null;
};

/** Cherche un QR code dans l'image. Retourne { url, areaRatio } ou null (areaRatio : part de l'image occupée par le QR). */
export async function decodeQr(buffer) {
  try {
    const { data, info } = await sharp(buffer, { failOn: 'none' }).rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const code = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), info.width, info.height);
    const url = code ? toUrl(code.data) : null;
    if (!url) return null;
    const xs = [code.location.topLeftCorner, code.location.topRightCorner, code.location.bottomLeftCorner, code.location.bottomRightCorner].map((c) => c.x);
    const ys = [code.location.topLeftCorner, code.location.topRightCorner, code.location.bottomLeftCorner, code.location.bottomRightCorner].map((c) => c.y);
    const area = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    return { url, areaRatio: area / (info.width * info.height) };
  } catch { return null; }
}

/** Recadre une zone [ymin, xmin, ymax, xmax] (0-1000) d'une image préparée et la renvoie en data URL JPEG. */
export async function cropToDataUrl(buffer, width, height, box, size = 700) {
  const [ymin, xmin, ymax, xmax] = box;
  const left = Math.max(0, Math.floor((xmin / 1000) * width));
  const top = Math.max(0, Math.floor((ymin / 1000) * height));
  const w = Math.min(width - left, Math.ceil(((xmax - xmin) / 1000) * width));
  const h = Math.min(height - top, Math.ceil(((ymax - ymin) / 1000) * height));
  if (w < 40 || h < 40) return null;
  const out = await sharp(buffer).extract({ left, top, width: w, height: h })
    .resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  return 'data:image/jpeg;base64,' + out.toString('base64');
}

export async function imageBufferToDataUrl(buffer, size = 700) {
  const out = await sharp(buffer, { failOn: 'none' }).rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  return 'data:image/jpeg;base64,' + out.toString('base64');
}

// ---------------------------------------------------------------- Réseau sécurisé (anti-SSRF)
const privateV4 = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
};
/** Vrai pour toute adresse interne : on ne laisse jamais le serveur interroger le réseau local. */
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return privateV4(ip);
  const v6 = String(ip).toLowerCase();
  if (v6 === '::' || v6 === '::1') return true;
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateV4(mapped[1]);
  if (v6.startsWith('::ffff:')) return true;
  return /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
}
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return cb(new Error('Adresse interne refusée'));
    if (options?.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}
/** GET http(s) avec : adresses privées refusées (vérifiées à la connexion), redirections contrôlées, taille et durée limitées. */
export function safeGet(urlStr, { maxBytes = 6e6, timeoutMs = 15000, redirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(new Error('Lien invalide')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('Seuls les liens http(s) sont acceptés'));
    if (u.username || u.password) return reject(new Error('Lien avec identifiants refusé'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isPrivateIp(host)) return reject(new Error('Adresse interne refusée'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: timeoutMs, headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
      'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8',
      'accept-encoding': 'gzip, br',
      'upgrade-insecure-requests': '1',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
    } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Trop de redirections'));
        return resolve(safeGet(new URL(res.headers.location, u).toString(), { maxBytes, timeoutMs, redirects: redirects - 1 }));
      }
      if (res.statusCode >= 400) { res.resume(); return reject(new Error(`Le site a répondu ${res.statusCode}`)); }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > maxBytes) req.destroy(new Error('Fichier trop volumineux')); else chunks.push(c); });
      res.on('end', () => {
        let body = Buffer.concat(chunks);
        try {
          const enc = res.headers['content-encoding'];
          const lim = { maxOutputLength: maxBytes * 4 };
          if (enc === 'gzip') body = zlib.gunzipSync(body, lim);
          else if (enc === 'br') body = zlib.brotliDecompressSync(body, lim);
          else if (enc === 'deflate') body = zlib.inflateSync(body, lim);
        } catch { return reject(new Error('Réponse illisible')); }
        resolve({ status: res.statusCode, headers: res.headers, body, url: u.toString() });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Le site met trop de temps à répondre')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- Tableurs
const cap = (s, n) => (s.length > n ? s.slice(0, n) + '\n[...tronqué]' : s);

/** Excel (.xlsx) ou CSV -> texte tabulaire (colonnes séparées par « | »). */
export async function spreadsheetToText(buffer, filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.csv' || ext === '.txt') return cap(buffer.toString('utf8').replace(/^\uFEFF/, ''), 60000);
  if (ext === '.xls') throw new Error('Le format .xls n’est pas pris en charge : enregistrez le fichier en .xlsx dans Excel.');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const out = [];
  wb.eachSheet((ws) => {
    out.push(`--- Feuille « ${ws.name} » ---`);
    let n = 0;
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (n++ >= 500) return;
      const cells = [];
      row.eachCell({ includeEmpty: true }, (c) => cells.push(String(c.text ?? '').trim()));
      if (cells.some(Boolean)) out.push(cells.join(' | '));
    });
  });
  return cap(out.join('\n'), 60000);
}

// ---------------------------------------------------------------- Pages web
/** HTML -> texte lisible + données JSON intégrées + liste numérotée des images (numérotation globale via offset). */
export function htmlDigest(html, baseUrl, offset = 0) {
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim();
  const embedded = [];
  $('script[type="application/ld+json"], script#__NEXT_DATA__, script[type="application/json"]').each((_, el) => {
    const t = $(el).text().trim();
    if (t && t.length < 400000) embedded.push(t.slice(0, 50000));
  });
  // Image du restaurant : balises og:image / twitter:image, sinon l'image dont le texte alternatif reprend le nom de la page.
  const bad = /\.svg(\?|$)|placeholder|no[-_]?image|image[-_]?not[-_]?found|default[-_]?(image|photo|meal|food)|coming[-_]?soon|blank/i;
  const decodeNext = (u) => { try { const x = new URL(u); return x.pathname === '/_next/image' && x.searchParams.get('url') ? new URL(x.searchParams.get('url'), baseUrl).toString() : u; } catch { return u; } };
  const coverCandidates = $('meta[property="og:image"], meta[name="og:image"], meta[name="twitter:image"], meta[property="twitter:image"]').map((_, el) => $(el).attr('content')).get();
  const shortTitle = title.split(/\s[-|–]\s/)[0].trim().toLowerCase();
  if (shortTitle) $('img').each((_, el) => { const alt = ($(el).attr('alt') || '').trim().toLowerCase(); if (alt && alt === shortTitle) coverCandidates.push($(el).attr('src') || ''); });
  let cover = null;
  for (const c of coverCandidates) {
    if (!c) continue;
    try { const u = decodeNext(new URL(c, baseUrl).toString()); if (!bad.test(u)) { cover = u; break; } } catch { /* adresse invalide */ }
  }
  const pageName = $('h1').first().text().replace(/\s+/g, ' ').trim().slice(0, 120) || null;
  const images = [];
  const seen = new Set();
  $('img').each((_, el) => {
    if (images.length >= 120) return;
    const raw = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy-src') || ($(el).attr('srcset') || '').split(/[\s,]+/)[0];
    if (!raw || raw.startsWith('data:')) return;
    let url;
    try { url = new URL(raw, baseUrl).toString(); } catch { return; }
    try {
      const nu = new URL(url);
      if (nu.pathname === '/_next/image' && nu.searchParams.get('url')) url = new URL(nu.searchParams.get('url'), baseUrl).toString(); // image d'origine
    } catch { /* on garde l'adresse telle quelle */ }
    if (/\.svg(\?|$)/i.test(url) || seen.has(url)) return;
    if (/placeholder|no[-_]?image|image[-_]?not[-_]?found|default[-_]?(image|photo|meal|food)|coming[-_]?soon|blank/i.test(url)) return; // fausse image : Gemini en proposera une
    const w = Number($(el).attr('width'));
    if (w && w < 40) return;
    seen.add(url);
    images.push({ url, alt: ($(el).attr('alt') || '').trim().slice(0, 80) });
  });
  $('script, style, noscript, svg, iframe').remove();
  const visible = $('body').text().replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  const thin = visible.length < 150 && embedded.length === 0;
  const text = [
    `PAGE WEB : ${title || baseUrl}`,
    `TEXTE VISIBLE :\n${cap(visible, 40000)}`,
    embedded.length ? `DONNÉES INTÉGRÉES À LA PAGE (JSON) :\n${cap(embedded.join('\n'), 60000)}` : '',
    images.length ? `IMAGES DE LA PAGE (numéro | texte alternatif | adresse) :\n${images.map((im, i) => `PAGE_IMG ${offset + i + 1} | ${im.alt} | ${im.url}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  return { text, images, thin, cover, pageName };
}

/** Vérifie qu'un nom d'hôte pointe vers une adresse publique (utilisé aussi par le navigateur de secours). */
export async function assertPublicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('Adresse interne refusée'); return; }
  const addrs = await dns.promises.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('Adresse interne refusée');
}

/** Plan B : charge la page dans un vrai navigateur (Playwright) si le site bloque ou si la page est vide sans JavaScript. */
async function renderWithBrowser(url) {
  const { fetchRenderedHtml } = await import('./browserFetch.js');
  return fetchRenderedHtml(url, assertPublicHost);
}

/** Télécharge un lien et le classe : image, pdf, ou texte (page web, tableur, csv, json). */
export async function readUrlSource(url, imageOffset = 0) {
  let res;
  try {
    res = await safeGet(url, { maxBytes: 12e6 });
  } catch (e) {
    // Site qui refuse notre serveur (403/429/503) : on retente avec un vrai navigateur.
    if (!/\b(403|429|503)\b/.test(String(e.message))) throw e;
    let html;
    try { html = await renderWithBrowser(url); } catch (e2) {
      throw new Error(`${e.message}. Le site bloque la lecture automatique (${e2.message}). Prenez des captures d’écran du menu et déposez-les à la place.`);
    }
    const d = htmlDigest(html, url, imageOffset);
    if (d.thin) throw new Error('le site bloque la lecture automatique. Prenez des captures d’écran du menu et déposez-les à la place.');
    return { type: 'text', label: url, text: d.text, images: d.images, cover: d.cover, pageName: d.pageName };
  }
  const ct = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(new URL(res.url).pathname).toLowerCase();
  if (ct.startsWith('image/') || IMAGE_EXT.includes(ext)) return { type: 'image', buffer: res.body, label: res.url };
  if (ct === 'application/pdf' || ext === '.pdf') return { type: 'pdf', buffer: res.body, label: res.url };
  if (ext === '.xlsx' || ct.includes('spreadsheetml')) return { type: 'text', label: res.url, text: await spreadsheetToText(res.body, 'f.xlsx'), images: [] };
  if (ext === '.csv' || ct === 'text/csv') return { type: 'text', label: res.url, text: await spreadsheetToText(res.body, 'f.csv'), images: [] };
  if (ct.includes('html') || ct === '') {
    let d = htmlDigest(res.body.toString('utf8'), res.url, imageOffset);
    if (d.thin) {
      try { d = htmlDigest(await renderWithBrowser(res.url), res.url, imageOffset); } catch { /* navigateur absent : on garde le message ci-dessous */ }
    }
    if (d.thin) throw new Error('cette page se charge avec JavaScript : son contenu n’est pas lisible automatiquement. Prenez des captures d’écran du menu et déposez-les à la place.');
    return { type: 'text', label: res.url, text: d.text, images: d.images, cover: d.cover, pageName: d.pageName };
  }
  if (ct.includes('json') || ct.startsWith('text/')) return { type: 'text', label: res.url, text: cap(res.body.toString('utf8'), 60000), images: [] };
  throw new Error(`type de contenu non pris en charge (${ct || 'inconnu'})`);
}