import { pool } from '../db.js';

/** Normalise un texte pour comparer sans tenir compte des accents, majuscules et ponctuation. */
export const norm = (s) =>
  String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim();

export async function getCategories() {
  const [rows] = await pool.query('SELECT id, name FROM Categories ORDER BY name');
  return rows;
}

/** id de la catégorie WASSLA dont le nom correspond (exact, sinon unique correspondance partielle). */
export function resolveCategoryId(name, categories) {
  const n = norm(name);
  if (!n) return null;
  const exact = categories.find((c) => norm(c.name) === n);
  if (exact) return exact.id;
  const partial = categories.filter((c) => norm(c.name).includes(n) || n.includes(norm(c.name)));
  return partial.length === 1 ? partial[0].id : null;
}
