import { z } from 'zod';

// Mêmes noms que les colonnes de la table Schedules (WASSLA).
export const DAY_KEYS = ['Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

// Une plage "HH:MM-HH:MM" ; plusieurs plages dans la base sont séparées par une virgule.
export const RANGE_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Numéro algérien -> entier de 8 ou 9 chiffres (sans le 0 initial), comme attendu par
 * Users.phoneNumber / RestaurantPhoneNumbers.phoneNumber (colonnes entières).
 * Retourne null si le numéro n'est pas reconnu.
 */
export function normalizePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00213')) d = d.slice(5);
  else if (d.startsWith('213') && d.length >= 11) d = d.slice(3);
  if (d.startsWith('0')) d = d.slice(1);
  return /^\d{8,9}$/.test(d) ? Number(d) : null;
}

const optStr = z.string().trim().max(500).nullish().transform((v) => v || null);

export const importSchema = z.object({
  mode: z.enum(['new', 'existing']).default('new'),
  restaurantId: z.coerce.number().int().positive().optional(),
  owner: z.object({
    firstName: z.string().trim().min(1).max(100),
    familyName: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(190),
    password: z.string().min(8, 'Mot de passe : 8 caractères minimum').max(100),
    phone: optStr,
  }).optional(),
  restaurant: z.object({
    name: z.string().trim().min(1).max(255).nullish(),
    city: z.string().trim().max(30, 'La ville dépasse 30 caractères').nullish(),
    address: z.string().trim().max(255).nullish(),
    phones: z.array(z.union([z.string(), z.number()])).default([]),
    photo_id: z.string().max(40).nullish(),
  }).passthrough().default({}),
  schedules: z.record(z.object({ ranges: z.array(z.string()).default([]) }).passthrough()).default({}),
  meals: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    price: z.coerce.number().nonnegative().nullish(),
    category_id: z.coerce.number().int().positive().nullish(),
    new_category: z.string().trim().max(100).nullish(),
    photo_id: z.string().max(40).nullish(),
    ingredients: z.array(z.string()).default([]),
    variants: z.array(z.object({ label: z.string(), price: z.coerce.number().nonnegative().nullish() })).default([]),
  }).passthrough()).default([]),
  photos: z.record(z.string().max(4_000_000)).default({}).refine((o) => Object.keys(o).length <= 100, 'Trop de photos (100 maximum)'),
  expand_variants: z.boolean().default(true),
});
