// Test rapide sans dashboard :  npm run analyze -- menu1.jpg menu2.png tableau.xlsx https://site.com/menu
import '../src/config.js';
import fs from 'node:fs';
import path from 'node:path';
import { getCategories } from '../src/services/categoryService.js';
import { analyzeInputs } from '../src/services/menuPipeline.js';
import { pool } from '../src/db.js';

const args = process.argv.slice(2);
if (!args.length) { console.error('Usage: npm run analyze -- menu.jpg [menu2.png tableau.xlsx menu.pdf https://lien ...]'); process.exit(1); }
const links = args.filter((a) => /^https?:\/\//i.test(a));
const paths = args.filter((a) => !/^https?:\/\//i.test(a));
for (const p of paths) if (!fs.existsSync(p)) { console.error(`Fichier introuvable : ${p}`); process.exit(1); }
const files = paths.map((p) => ({ buffer: fs.readFileSync(p), originalname: path.basename(p), mimetype: '' }));

const started = Date.now();
const ticker = setInterval(() => console.error(`... analyse en cours (${Math.round((Date.now() - started) / 1000)} s)`), 10_000);
try {
  console.error('Lecture des catégories (MySQL)...');
  const categories = await getCategories();
  console.error(`${categories.length} catégorie(s) lues. Appel de l'IA...`);
  const result = await analyzeInputs({ files, text: links.join('\n') }, categories);
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error('\nÉCHEC :', err.message);
  process.exitCode = 1;
} finally {
  clearInterval(ticker);
  await pool.end();
}
