// Enregistre les photos de plats : fichiers locaux servis par le backend (/uploads) ou Google Cloud Storage (comme le backend).
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { config } from '../config.js';

export const photosEnabled = () => config.photoStorage === 'local' ? !!config.uploadsDir : config.photoStorage === 'gcs' ? !!config.gcs.keyFile : false;

let bucketPromise = null;
async function getBucket() {
  bucketPromise ??= import('@google-cloud/storage').then(({ Storage }) =>
    new Storage({ keyFilename: config.gcs.keyFile, ...(config.gcs.projectId ? { projectId: config.gcs.projectId } : {}) }).bucket(config.gcs.bucket))
    .catch((e) => { bucketPromise = null; throw new Error(`Google Cloud Storage indisponible (npm i @google-cloud/storage ?) : ${e.message}`); });
  return bucketPromise;
}

/** data URL image -> URL publique. Le fichier est ré-encodé en JPEG (supprime métadonnées et contenu douteux). */
export async function savePhoto(dataUrl, folder, kind = 'meals') {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl ?? '');
  if (!m) throw new Error('image invalide');
  const buf = await sharp(Buffer.from(m[2], 'base64'), { failOn: 'none', limitInputPixels: 40e6 }).rotate()
    .resize(1000, 1000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
  const name = `${randomUUID()}.jpg`;
  const dir = String(folder).replace(/[^\w-]/g, '');
  const base = kind === 'restaurants' ? 'restaurants' : 'meals';
  if (config.photoStorage === 'local') {
    try { await fs.access(config.uploadsDir); }
    catch { throw new Error(`UPLOADS_DIR introuvable : « ${config.uploadsDir} ». Corrigez le chemin dans .env (dossier lib/uploads du backend).`); }
    const full = path.join(config.uploadsDir, base, dir);
    await fs.mkdir(full, { recursive: true });
    await fs.writeFile(path.join(full, name), buf);
    if (!(await fs.stat(path.join(full, name))).size) throw new Error('fichier image vide après écriture');
    return { url: `${config.publicUploadsUrl}/${base}/${dir}/${name}`, file: path.join(full, name) };
  }
  const file = (await getBucket()).file(`${base}/${dir}/${name}`);
  await file.save(buf, { contentType: 'image/jpeg' });
  const [url] = await file.getSignedUrl({ action: 'read', expires: '03-30-9029' }); // même durée que le backend
  return { url, file: null };
}

export async function removeLocalFiles(files) {
  await Promise.all(files.filter(Boolean).map((f) => fs.unlink(f).catch(() => {})));
}
