import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { config } from '../config.js';
import { pool, httpError } from '../db.js';

// Limiteur simple : 10 tentatives de connexion / 15 min / adresse IP.
const attempts = new Map();
function throttle(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
  if (list.length >= 10) throw httpError(429, 'Trop de tentatives. Réessayez dans quelques minutes.');
  list.push(now);
  attempts.set(ip, list);
}

/** Connexion avec le compte administrateur WASSLA (table Users + Admins). */
export async function login(req, res, next) {
  try {
    throttle(req.ip);
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') throw httpError(400, 'E-mail et mot de passe requis.');
    const [rows] = await pool.query(
      `SELECT u.userId, a.password, a.superAdmin, acc.state
         FROM Users u JOIN Admins a ON a.userId = u.userId LEFT JOIN Accounts acc ON acc.userId = u.userId
        WHERE u.email = ? AND u.type = 'admin' LIMIT 1`, [email.trim()]);
    const admin = rows[0];
    const ok = admin && (await bcrypt.compare(password, admin.password));
    if (!ok) throw httpError(401, 'Identifiants incorrects.');
    if (admin.state === 'deactivated') throw httpError(403, 'Compte désactivé.');
    const token = jwt.sign({ userId: admin.userId, type: 'admin', superAdmin: !!admin.superAdmin, scope: 'ai-agent' }, config.jwtAccessKey, { expiresIn: '8h' });
    res.json({ success: true, token });
  } catch (e) { next(e); }
}

/** Accepte « Authorization: Bearer … » ou « x-access-token » ; réservé aux administrateurs. */
export function requireAdmin(req, res, next) {
  try {
    const raw = req.headers['x-access-token'] || (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!raw) throw httpError(401, 'Connexion requise.');
    let p;
    try { p = jwt.verify(raw, config.jwtAccessKey); } catch { throw httpError(401, 'Session expirée : reconnectez-vous.'); }
    if (p.type !== 'admin') throw httpError(403, 'Réservé aux administrateurs.');
    req.adminId = p.userId;
    next();
  } catch (e) { next(e); }
}
