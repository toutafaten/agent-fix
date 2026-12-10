import { config } from './config.js'; // doit rester le premier import (charge le .env)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import multer from 'multer';
import { pool, httpError } from './db.js';
import { login, requireAdmin } from './middleware/auth.js';
import { getCategories } from './services/categoryService.js';
import { analyzeInputs } from './services/menuPipeline.js';
import { importMenu } from './services/importService.js';
import { importSchema } from './utils/validators.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', false);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'", "'unsafe-inline'"], styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"],
    },
  },
}));
if (config.corsOrigin) app.use(cors({ origin: config.corsOrigin }));
const smallJson = express.json({ limit: '100kb' });
const bigJson = express.json({ limit: '25mb' }); // l'import embarque les photos des plats

const ALLOWED_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.pdf', '.xlsx', '.xls', '.csv', '.txt'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 10, fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, f, cb) => (ALLOWED_EXT.includes(path.extname(f.originalname).toLowerCase()) ? cb(null, true) : cb(httpError(400, 'Formats acceptés : images (JPG, PNG, WEBP), PDF, Excel (.xlsx), CSV.'))),
});

app.get('/api/health', async (_req, res, next) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true, provider: config.provider, model: config.model }); } catch (e) { next(e); }
});
app.post('/api/auth/login', smallJson, login);
app.get('/api/categories', requireAdmin, async (_req, res, next) => { try { res.json({ categories: await getCategories() }); } catch (e) { next(e); } });

app.post('/api/analyze', requireAdmin, upload.array('files', 10), async (req, res, next) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!req.files?.length && !text.trim()) throw httpError(400, 'Ajoutez un fichier, un lien ou du texte.');
    const categories = await getCategories();
    res.json({ success: true, result: await analyzeInputs({ files: req.files ?? [], text, photos: req.body?.photos !== '0' }, categories) });
  } catch (e) { next(e); }
});

app.post('/api/import', requireAdmin, bigJson, async (req, res, next) => {
  try {
    const parsed = importSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(422, 'Données invalides.', parsed.error.issues.map((i) => `${i.path.join('.')} : ${i.message}`));
    const out = await importMenu(parsed.data, { adminUserId: req.adminId });
    res.json({ success: true, message: `${out.mealsInserted} plat(s) ajouté(s) au restaurant n°${out.restaurantId} — ${out.photosSaved} photo(s) de plats enregistrée(s)${out.restaurantPhotoSaved ? ' + photo du restaurant' : ''}.`, ...out });
  } catch (e) { next(e); }
});

// Dashboard (même origine que l'API : aucun souci de CORS)
app.use(express.static(path.join(__dirname, '..', 'public')));

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) err = httpError(400, err.code === 'LIMIT_FILE_SIZE' ? 'Image trop lourde (8 Mo max).' : err.message);
  const status = err.status || 500;
  if (status >= 500) console.error('[erreur]', err);
  res.status(status).json({ success: false, message: status >= 500 && config.isProd ? 'Erreur interne.' : err.message, details: err.details });
});

import('node:fs').then(({ existsSync }) => {
  if (config.photoStorage === 'local') console.error(config.uploadsDir && existsSync(config.uploadsDir) ? `[photos] dossier OK : ${config.uploadsDir}` : `[photos] ATTENTION : UPLOADS_DIR introuvable (« ${config.uploadsDir} ») : les photos ne seront PAS enregistrées.`);
  else if (config.photoStorage === 'none') console.error('[photos] ATTENTION : PHOTO_STORAGE=none, aucune photo ne sera enregistrée.');
});
app.listen(config.port, () => console.error(`[WASSLA-AI] Dashboard : http://localhost:${config.port}  (IA : ${config.provider} / ${config.model})`));
