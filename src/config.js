// Doit être le PREMIER import de server.js : charge le .env avant tout le reste.
import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');

if (!fs.existsSync(envPath)) {
  console.error(
    `\n[WASSLA-AI] Fichier .env introuvable : ${envPath}\n` +
      `Créez-le (copiez .env.example). Sous Windows, vérifiez qu'il ne s'appelle pas ".env.txt".\n`
  );
  process.exit(1);
}
// override:true => une variable système vide ne masque pas le .env
dotenv.config({ path: envPath, override: true });

const provider = (process.env.AI_PROVIDER || (process.env.GEMINI_API_KEY?.trim() ? 'gemini' : 'openai')).toLowerCase();
if (!['gemini', 'openai'].includes(provider)) {
  console.error(`\n[WASSLA-AI] AI_PROVIDER invalide : "${provider}" (valeurs : gemini ou openai).\n`);
  process.exit(1);
}
const required = ['JWT_ACCESS_TOKEN_KEY', 'DB_NAME', 'DB_USER', provider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY'];
const missing = required.filter((k) => !process.env[k] || !process.env[k].trim());
if (missing.length) {
  console.error(`\n[WASSLA-AI] Variables manquantes ou vides dans ${envPath} : ${missing.join(', ')}\n`);
  process.exit(1);
}
if (provider === 'openai' && !process.env.OPENAI_API_KEY.trim().startsWith('sk-')) {
  console.error('\n[WASSLA-AI] OPENAI_API_KEY invalide (doit commencer par "sk-").\n');
  process.exit(1);
}

export const config = {
  port: Number(process.env.AI_AGENT_PORT || 4100),
  provider,
  openaiKey: process.env.OPENAI_API_KEY?.trim() || null,
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
  geminiKey: process.env.GEMINI_API_KEY?.trim() || null,
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  get model() { return this.provider === 'gemini' ? this.geminiModel : this.openaiModel; },
  jwtAccessKey: process.env.JWT_ACCESS_TOKEN_KEY.trim(),
  googleMapsKey: process.env.GOOGLE_MAPS_API_KEY?.trim() || null,
  defaultMealPicture: process.env.DEFAULT_MEAL_PICTURE?.trim() || '',
  defaultCategoryIcon: process.env.DEFAULT_CATEGORY_ICON?.trim() || '',
  // Photos des plats : "local" (fichiers servis par le backend), "gcs" (Google Cloud Storage, comme le backend) ou "none".
  uploadsDir: process.env.UPLOADS_DIR?.trim() || '',
  publicUploadsUrl: (process.env.PUBLIC_UPLOADS_URL?.trim() || 'http://localhost:8091/uploads').replace(/\/+$/, ''),
  photoStorage: (process.env.PHOTO_STORAGE?.trim() || (process.env.UPLOADS_DIR?.trim() ? 'local' : 'none')).toLowerCase(),
  gcs: { keyFile: process.env.GCS_KEY_FILE?.trim() || '', projectId: process.env.GCS_PROJECT_ID?.trim() || '', bucket: process.env.GCS_BUCKET?.trim() || 'wassla' },
  // Images proposées par Gemini pour les plats sans photo, avec une photo « vide » (placeholder) ou une photo répétée.
  aiImages: !/^(0|false|no|non)$/i.test(process.env.AI_GENERATE_IMAGES?.trim() || 'true'),
  geminiImageModel: process.env.GEMINI_IMAGE_MODEL?.trim() || 'gemini-2.5-flash-image',
  maxGeneratedImages: Number(process.env.AI_MAX_GENERATED_IMAGES || 20),
  imageTimeoutMs: Number(process.env.GEMINI_IMAGE_TIMEOUT_MS || 60000),
  // Colonne de Restaurants qui reçoit la photo du restaurant (vide = détection automatique : picture, image, photo, cover).
  restaurantPictureColumn: /^\w+$/.test(process.env.RESTAURANT_PICTURE_COLUMN?.trim() || '') ? process.env.RESTAURANT_PICTURE_COLUMN.trim() : '',
  corsOrigin: process.env.CORS_ORIGIN?.trim() || null,
  isProd: process.env.NODE_ENV === 'production',
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME,
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 10),
  },
};