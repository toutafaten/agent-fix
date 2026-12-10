// Vérifie en base : combien de plats ont une vraie photo, et si les fichiers existent dans UPLOADS_DIR.
// Usage : node scripts/check-photos.js [restaurantId]
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';

const id = Number(process.argv[2]) || null;
const [rows] = await pool.query(`SELECT restaurantId, picture, COUNT(*) AS n FROM Meals WHERE state <> 'deleted' ${id ? 'AND restaurantId = ?' : ''} GROUP BY restaurantId, picture`, id ? [id] : []);
const stat = new Map();
for (const r of rows) {
  const s = stat.get(r.restaurantId) ?? { total: 0, defaut: 0, locales: 0, manquants: 0 };
  s.total += r.n;
  if (r.picture === config.defaultMealPicture) s.defaut += r.n;
  else if (r.picture?.startsWith(config.publicUploadsUrl)) {
    s.locales += r.n;
    if (config.uploadsDir && !fs.existsSync(path.join(config.uploadsDir, r.picture.slice(config.publicUploadsUrl.length)))) s.manquants += r.n;
  }
  stat.set(r.restaurantId, s);
}
console.table(Object.fromEntries(stat));
console.log(`UPLOADS_DIR : ${config.uploadsDir} (${fs.existsSync(config.uploadsDir) ? 'existe' : 'INTROUVABLE'})`);
await pool.end();
