import bcrypt from 'bcryptjs';
import { config } from '../config.js';
import { httpError, withTransaction, pool } from '../db.js';
import { DAY_KEYS, RANGE_RE, normalizePhone } from '../utils/validators.js';
import { norm } from './categoryService.js';
import { photosEnabled, savePhoto, removeLocalFiles } from './photoStorage.js';

const cutIngredients = (list) => {
  let s = list.map((x) => x.trim()).filter(Boolean).join(', ');
  if (s.length <= 200) return s || null;
  s = s.slice(0, 200);
  return s.includes(',') ? s.slice(0, s.lastIndexOf(',')) : s; // Meals.ingredients = VARCHAR(200)
};

/** Géocodage optionnel (clé Google Maps). Les coordonnées sont stockées comme le fait le backend : POINT(lat lng). */
async function geocode(address, city) {
  if (!config.googleMapsKey || !address) return null;
  try {
    const q = encodeURIComponent(`${address}, ${city ?? ''}, Algérie`);
    const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${q}&key=${config.googleMapsKey}`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const loc = j.results?.[0]?.geometry?.location;
    return loc ? { lat: loc.lat, lng: loc.lng } : null;
  } catch { return null; }
}

/** Colonne de Restaurants qui stocke la photo (RESTAURANT_PICTURE_COLUMN, sinon détection : picture, image, photo, cover). */
async function restaurantPictureColumn() {
  const [cols] = await pool.query('SHOW COLUMNS FROM Restaurants');
  const names = cols.map((c) => c.Field);
  if (config.restaurantPictureColumn) return names.includes(config.restaurantPictureColumn) ? config.restaurantPictureColumn : null;
  for (const c of ['picture', 'image', 'photo', 'cover']) { const f = names.find((n) => n.toLowerCase() === c); if (f) return f; }
  return null;
}

/** Transforme les plats du dashboard en lignes prêtes à insérer, ou en liste d'erreurs. */
function buildMeals(input, expandVariants, errors) {
  const rows = [];
  input.meals.forEach((m, i) => {
    const label = `Plat n°${i + 1} « ${m.name} »`;
    if (!m.category_id && !m.new_category) errors.push(`${label} : catégorie manquante.`);
    const ing = cutIngredients(m.ingredients ?? []);
    const hasPrice = m.price !== null && m.price !== undefined;
    if (hasPrice) {
      rows.push({ name: m.name, price: Math.round(m.price), categoryId: m.category_id ?? null, photoId: m.photo_id ?? null, newCategory: m.new_category ?? null, ingredients: ing });
    } else if (m.variants.length && expandVariants) {
      for (const v of m.variants) {
        if (v.price === null || v.price === undefined) errors.push(`${label} : prix manquant pour la taille « ${v.label} ».`);
        else rows.push({ name: `${m.name} ${v.label}`.slice(0, 255), price: Math.round(v.price), categoryId: m.category_id ?? null, photoId: m.photo_id ?? null, newCategory: m.new_category ?? null, ingredients: ing });
      }
    } else errors.push(`${label} : prix manquant.`);
  });
  return rows;
}

export async function importMenu(input, { adminUserId } = {}) {
  const errors = [];
  const warnings = [];
  const r = input.restaurant;

  // ---------- Contrôles avant la moindre écriture
  const phones = [...new Set(r.phones.map((p) => normalizePhone(p)).filter((p) => p !== null))];
  const badPhones = r.phones.filter((p) => normalizePhone(p) === null);
  if (badPhones.length) errors.push(`Numéro(s) de téléphone non reconnu(s) : ${badPhones.join(', ')}.`);

  const mealRows = buildMeals(input, input.expand_variants, errors);
  if (!mealRows.length && !errors.length) errors.push('Aucun plat à envoyer.');

  const days = {};
  for (const k of DAY_KEYS) {
    const ranges = input.schedules[k]?.ranges ?? [];
    const bad = ranges.filter((x) => !RANGE_RE.test(x));
    if (bad.length) errors.push(`Horaires ${k} invalides : ${bad.join(', ')} (format attendu HH:MM-HH:MM).`);
    if (ranges.length && !bad.length) days[k] = ranges.join(',');
  }

  if (input.mode === 'existing') {
    if (!input.restaurantId) errors.push('Numéro du restaurant existant manquant.');
  } else {
    if (!r.name) errors.push('Nom du restaurant manquant.');
    if (!r.city) errors.push('Ville manquante.');
    if (!r.address) errors.push('Adresse manquante.');
    if (!input.owner) errors.push('Informations du compte propriétaire manquantes (prénom, nom, e-mail, mot de passe).');
    if (!phones.length && !normalizePhone(input.owner?.phone)) errors.push('Au moins un numéro de téléphone valide est requis.');
  }
  if (errors.length) throw httpError(422, 'Des corrections sont nécessaires avant l’envoi.', errors);

  // Les catégories envoyées doivent exister.
  const catIds = [...new Set(mealRows.map((m) => m.categoryId).filter(Boolean))];
  const found = catIds.length ? (await pool.query('SELECT id FROM Categories WHERE id IN (?)', [catIds]))[0] : [];
  const missingCats = catIds.filter((id) => !found.some((f) => f.id === id));
  if (missingCats.length) throw httpError(422, 'Catégorie introuvable dans WASSLA.', [`Identifiants inconnus : ${missingCats.join(', ')}`]);

  const picture = config.defaultMealPicture;
  if (!picture) throw httpError(500, 'DEFAULT_MEAL_PICTURE n’est pas défini dans .env (Meals.picture est obligatoire).');

  // ---------- Photos des plats : enregistrées avant la transaction (échec d'une photo = image par défaut, jamais un blocage)
  const photoUrls = new Map();
  const savedFiles = [];
  let firstPhotoError = null;
  const photoIds = [...new Set(mealRows.map((m) => m.photoId).filter((id) => id && input.photos[id]))];
  if (photoIds.length && !photosEnabled()) {
    warnings.push('Photos non enregistrées : PHOTO_STORAGE / UPLOADS_DIR ne sont pas configurés dans .env. L’image par défaut est utilisée.');
  } else if (photoIds.length) {
    const folder = input.mode === 'existing' ? String(input.restaurantId) : 'imports';
    let failed = 0;
    for (let i = 0; i < photoIds.length; i += 4) {
      await Promise.all(photoIds.slice(i, i + 4).map(async (id) => {
        try { const { url, file } = await savePhoto(input.photos[id], folder); photoUrls.set(id, url); if (file) savedFiles.push(file); }
        catch (e) { failed++; firstPhotoError ??= e.message; console.error(`[photos] ${id} : ${e.message}`); }
      }));
    }
    if (failed) warnings.push(`${failed} photo(s) n’ont pas pu être enregistrées (image par défaut utilisée). Raison : ${firstPhotoError}`);
  }

  // ---------- Photo du restaurant (nouveau restaurant uniquement)
  let restaurantPhotoUrl = null, restaurantPicCol = null;
  const rPhoto = r.photo_id ? input.photos[r.photo_id] : null;
  if (rPhoto) {
    if (!photosEnabled()) warnings.push('Photo du restaurant non enregistrée : PHOTO_STORAGE / UPLOADS_DIR ne sont pas configurés dans .env.');
    else {
      try { restaurantPicCol = await restaurantPictureColumn(); } catch (e) { console.error(`[photo-restaurant] ${e.message}`); }
      if (!restaurantPicCol) warnings.push('Photo du restaurant non enregistrée : aucune colonne photo trouvée dans la table Restaurants. Indiquez son nom dans .env (RESTAURANT_PICTURE_COLUMN=...).');
      else {
        try { const { url, file } = await savePhoto(rPhoto, input.mode === 'existing' ? String(input.restaurantId) : 'new', 'restaurants'); restaurantPhotoUrl = url; if (file) savedFiles.push(file); }
        catch (e) { console.error(`[photo-restaurant] ${e.message}`); warnings.push('La photo du restaurant n’a pas pu être enregistrée.'); }
      }
    }
  }

  // ---------- Écriture (une seule transaction)
  return withTransaction(async (conn) => {
    let restaurantId = input.restaurantId;
    let userId = null;

    if (input.mode === 'new') {
      const owner = input.owner;
      const ownerPhone = normalizePhone(owner.phone) ?? phones[0];
      const [dupe] = await conn.query("SELECT userId FROM Users WHERE type = 'partner' AND email = ? LIMIT 1", [owner.email]);
      if (dupe.length) throw httpError(409, 'Un compte restaurant existe déjà avec cet e-mail.', [owner.email]);

      const [u] = await conn.query(
        "INSERT INTO Users (type, phoneNumber, email, emailVerified, firstName, familyName, createdAt, updatedAt) VALUES ('partner', ?, ?, 1, ?, ?, NOW(), NOW())",
        [ownerPhone, owner.email, owner.firstName, owner.familyName]);
      userId = u.insertId;
      await conn.query('INSERT INTO Accounts (userId, createdAt, updatedAt) VALUES (?, NOW(), NOW())', [userId]);
      await conn.query('INSERT INTO Partners (userId, password, createdAt, updatedAt) VALUES (?, ?, NOW(), NOW())', [userId, await bcrypt.hash(owner.password, 10)]);

      const pos = await geocode(r.address, r.city);
      if (!pos) warnings.push('Position GPS non calculée (clé Google Maps absente ou adresse introuvable) : à compléter plus tard.');
      const [rest] = await conn.query(
        `INSERT INTO Restaurants (userId, state, name, city, address, location, rating, sponsored, \`show\`, createdAt, updatedAt)
         VALUES (?, 'inService', ?, ?, ?, ${pos ? 'ST_GeomFromText(?)' : 'NULL'}, 2.5, 0, 1, NOW(), NOW())`,
        pos ? [userId, r.name, r.city, r.address, `POINT(${pos.lat} ${pos.lng})`] : [userId, r.name, r.city, r.address]);
      restaurantId = rest.insertId;
      if (restaurantPhotoUrl) await conn.query('UPDATE Restaurants SET ?? = ? WHERE restaurantId = ?', [restaurantPicCol, restaurantPhotoUrl, restaurantId]);

      await conn.query(
        "INSERT INTO RestaurantCandidacies (restaurantId, restaurantPic, restaurantTiming, restaurantMeals, restaurantNumbers, createdAt, updatedAt) VALUES (?, 'accepted', 'accepted', 'accepted', 'accepted', NOW(), NOW())",
        [restaurantId]);

      const sched = DAY_KEYS.map((k) => days[k] ?? '00:00-23:59');
      await conn.query(`INSERT INTO Schedules (restaurantId, ${DAY_KEYS.join(', ')}) VALUES (?, ${DAY_KEYS.map(() => '?').join(', ')})`, [restaurantId, ...sched]);
      const missingDays = DAY_KEYS.filter((k) => !days[k]);
      if (missingDays.length) warnings.push(`Horaires par défaut (00:00-23:59, ouvert toute la journée) appliqués pour : ${missingDays.join(', ')}.`);

      const allPhones = phones.length ? phones : [ownerPhone];
      await conn.query('INSERT INTO RestaurantPhoneNumbers (restaurantId, phoneNumber, createdAt, updatedAt) VALUES ?', [allPhones.map((p) => [restaurantId, p, new Date(), new Date()])]);
    } else {
      const [ex] = await conn.query('SELECT restaurantId FROM Restaurants WHERE restaurantId = ?', [restaurantId]);
      if (!ex.length) throw httpError(404, `Restaurant n°${restaurantId} introuvable.`);
      // Enregistrement = restaurant directement en service et ouvert (aussi pour un restaurant déjà existant)
      await conn.query("UPDATE Restaurants SET state = 'inService', `show` = 1, updatedAt = NOW() WHERE restaurantId = ?", [restaurantId]);
      await conn.query("UPDATE RestaurantCandidacies SET restaurantPic = 'accepted', restaurantTiming = 'accepted', restaurantMeals = 'accepted', restaurantNumbers = 'accepted', updatedAt = NOW() WHERE restaurantId = ?", [restaurantId]);
      if (restaurantPhotoUrl) await conn.query('UPDATE Restaurants SET ?? = ? WHERE restaurantId = ? AND (?? IS NULL OR ?? = \'\')', [restaurantPicCol, restaurantPhotoUrl, restaurantId, restaurantPicCol, restaurantPicCol]);
    }

    // Catégories : les sections du menu deviennent des catégories WASSLA (créées si elles n'existent pas).
    const createdCategories = [];
    const [allCats] = await conn.query('SELECT id, name FROM Categories');
    const byNorm = new Map(allCats.map((c) => [norm(c.name), c.id]));
    for (const m of mealRows) {
      if (m.categoryId || !m.newCategory) continue;
      const k = norm(m.newCategory);
      if (!byNorm.has(k)) {
        const [c] = await conn.query('INSERT INTO Categories (name, icon, filter) VALUES (?, ?, 0)', [m.newCategory.slice(0, 255), config.defaultCategoryIcon || picture]);
        byNorm.set(k, c.insertId);
        createdCategories.push(m.newCategory);
      }
      m.categoryId = byNorm.get(k);
    }
    if (createdCategories.length) warnings.push(`Catégorie(s) créée(s) dans WASSLA : ${createdCategories.join(', ')}. Pensez à leur ajouter une vraie icône.`);

    // Plats : on ignore ceux qui existent déjà (même nom, même catégorie) pour pouvoir relancer sans doublons.
    const [existing] = await conn.query('SELECT id, name, categoryId, picture FROM Meals WHERE restaurantId = ? AND state <> ?', [restaurantId, 'deleted']);
    const seen = new Set(existing.map((e) => `${norm(e.name)}|${e.categoryId}`));
    const existingByKey = new Map(existing.map((e) => [`${norm(e.name)}|${e.categoryId}`, e]));
    let photosUpdated = 0;
    const toInsert = [];
    let skipped = 0;
    for (const m of mealRows) {
      const key = `${norm(m.name)}|${m.categoryId}`;
      if (seen.has(key)) {
        skipped++;
        const old = existingByKey.get(key), url = photoUrls.get(m.photoId);
        if (old && url && old.picture !== url && (!old.picture || old.picture === picture)) { await conn.query('UPDATE Meals SET picture = ?, updatedAt = NOW() WHERE id = ?', [url, old.id]); photosUpdated++; }
        continue;
      }
      seen.add(key);
      toInsert.push([restaurantId, m.name, m.price, 'accepted', photoUrls.get(m.photoId) ?? picture, m.categoryId, 1, m.ingredients, new Date(), new Date()]);
    }
    if (toInsert.length)
      await conn.query('INSERT INTO Meals (restaurantId, name, price, state, picture, categoryId, `show`, ingredients, createdAt, updatedAt) VALUES ?', [toInsert]);
    if (skipped) warnings.push(`${skipped} plat(s) déjà présent(s) dans ce restaurant : ignoré(s)${photosUpdated ? ` (dont ${photosUpdated} dont la photo a été mise à jour)` : ''}.`);

    const usedCats = [...new Set(mealRows.map((m) => m.categoryId))];
    // RestaurantCategories : selon la base (migration ou sync), les colonnes createdAt/updatedAt peuvent ne pas exister.
    const [rcCols] = await conn.query('SHOW COLUMNS FROM RestaurantCategories');
    const rcNames = new Set(rcCols.map((c) => c.Field));
    const stamps = ['createdAt', 'updatedAt'].filter((c) => rcNames.has(c));
    await conn.query(`INSERT IGNORE INTO RestaurantCategories (restaurantId, categoryId${stamps.map((c) => ', ' + c).join('')}) VALUES ?`,
      [usedCats.map((c) => [restaurantId, c, ...stamps.map(() => new Date())])]);

    const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM Meals WHERE restaurantId = ? AND state = 'accepted'", [restaurantId]);
    if (n >= 5) await conn.query("UPDATE RestaurantCandidacies SET restaurantMeals = 'accepted', updatedAt = NOW() WHERE restaurantId = ?", [restaurantId]);

    const withoutPhoto = mealRows.filter((m) => !photoUrls.has(m.photoId)).length;
    if (withoutPhoto) warnings.push(`${withoutPhoto} plat(s) sur ${mealRows.length} utilisent l’image par défaut (pas de photo reçue ou non enregistrée).`);
    console.error(`[import] admin ${adminUserId ?? '?'} : restaurant ${restaurantId}, ${toInsert.length} plat(s) ajouté(s), ${skipped} ignoré(s).`);
    return { restaurantId, userId, createdCategories, photosSaved: photoUrls.size, restaurantPhotoSaved: !!restaurantPhotoUrl, mealsInserted: toInsert.length, mealsSkipped: skipped, warnings,
      photosUpdated,
      note: 'Restaurant « inService » et ouvert (visible dans l’application).' + (restaurantPhotoUrl || input.mode === 'existing' ? '' : ' La photo du restaurant reste à ajouter.') };
  }).catch(async (e) => { if (e.sql) console.error('[import] Requête SQL en échec :', String(e.sql).slice(0, 300), '\n[import]', e.message); await removeLocalFiles(savedFiles); throw e; });
}
