// Inloggen en accounts van app.pr3nt.nl: beheerder, eigen medewerkers en externe producenten.
// De accounts en de productie-instellingen staan in data/work-settings.json; de sessie is een ondertekende cookie.
import path from 'node:path';
import { timingSafeEqual, randomUUID, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { readJsonFile, writeJsonFile } from './data/jsonfile.js';
import { packagesFromBody, isCarrierId } from './shipping/packages.js';
import { sessionSecret } from './data/sessionsecret.js';
import { dataDir } from './paths.js';

const settingsFilePath = path.join(dataDir, 'work-settings.json');
const sessionCookie = 'pr3nt_internal_session';

function clean(value = '', max = 300) { return String(value || '').replace(/[<>]/g, '').trim().slice(0, max); }
function safeEquals(a = '', b = '') { const left = Buffer.from(String(a)); const right = Buffer.from(String(b)); if (!left.length || left.length !== right.length) return false; return timingSafeEqual(left, right); }


function passwordHash(password) { const salt = randomBytes(16).toString('hex'); const hash = scryptSync(String(password || ''), salt, 64).toString('hex'); return `${salt}:${hash}`; }
function verifyPassword(password, storedHash = '') { if (!storedHash || !storedHash.includes(':')) return false; const [salt, hash] = storedHash.split(':'); const check = scryptSync(String(password || ''), salt, 64).toString('hex'); return safeEquals(check, hash); }
function sign(payload) { return createHmac('sha256', sessionSecret()).update(payload).digest('base64url'); }
function makeSession(user) { const payload = Buffer.from(JSON.stringify({ username: user.username, role: user.role, name: user.name || user.username, ...(user.imp?.username ? { imp: { username: user.imp.username, name: user.imp.name || user.imp.username } } : {}), iat: Date.now() })).toString('base64url'); return `${payload}.${sign(payload)}`; }
function readSessionCookie(req) { const value = req.cookies?.[sessionCookie] || ''; const [payload, signature] = String(value).split('.'); if (!payload || !signature || !safeEquals(signature, sign(payload))) return null; try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; } }
function hasAdminKey(req) { const adminKey = process.env.ADMIN_KEY || ''; const key = req.query?.key || req.cookies?.pr3nt_admin_key || req.get?.('x-admin-key') || ''; return Boolean(adminKey && safeEquals(key, adminKey)); }
function hasLegacyWorkerKey(req) { const workerKey = process.env.PRINT_WORKER_KEY || ''; const key = req.cookies?.pr3nt_worker_key || req.get?.('x-worker-key') || ''; return Boolean(workerKey && safeEquals(key, workerKey)); }
export function sessionUser(req) { const user = readSessionCookie(req); if (user) return user; if (hasAdminKey(req)) return { username: 'admin', role: 'admin', name: 'Admin' }; if (hasLegacyWorkerKey(req)) return { username: 'productie', role: 'worker', name: 'Productie' }; return null; }
export function isAdmin(user) { return user?.role === 'admin'; }
export function isWorker(user) { return user?.role === 'worker' || user?.role === 'admin'; }
// Externe producent: logt in op app.pr3nt.nl, ziet alleen nieuwe orders en de orders die hij zelf heeft geaccepteerd.
export function isProducer(user) { return user?.role === 'producer'; }
export function isTeam(user) { return isWorker(user) || isProducer(user); }
function roleOf(value) { return value === 'admin' ? 'admin' : value === 'producer' ? 'producer' : 'worker'; }
export function setInternalSession(res, user) { res.cookie?.(sessionCookie, makeSession(user), { httpOnly: true, sameSite: 'lax', secure: true, maxAge: 1000 * 60 * 60 * 12 }); if (isAdmin(user) && process.env.ADMIN_KEY) res.cookie?.('pr3nt_admin_key', process.env.ADMIN_KEY, { httpOnly: true, sameSite: 'lax', secure: true, maxAge: 1000 * 60 * 60 * 12 }); }
// Meekijken: de admin logt in als een producent of medewerker. De sessie onthoudt wie de admin was (imp),
// ondertekend zoals elke sessie, zodat 'Terug naar beheer' zonder opnieuw inloggen kan.
export function startImpersonation(res, admin, account) { setInternalSession(res, { username: account.username, role: roleOf(account.role), name: account.name || account.username, imp: { username: admin.username, name: admin.name || admin.username } }); }
export function stopImpersonation(res, user) { if (!user?.imp?.username) return false; setInternalSession(res, { username: user.imp.username, role: 'admin', name: user.imp.name || user.imp.username }); return true; }
export function clearInternalSession(res) { res.clearCookie?.(sessionCookie); res.clearCookie?.('pr3nt_worker_key'); }

function defaultSettings() {
  const count = Math.max(1, Number(process.env.PRINTER_COUNT || 2) || 2);
  return { printerCount: count, printers: Array.from({ length: count }, (_, index) => ({ id: `printer-${index + 1}`, name: `Printer ${index + 1}` })), calendarToken: process.env.PRINT_CALENDAR_TOKEN || '', users: [] };
}

export async function readSettings() {
  const saved = (await readJsonFile(settingsFilePath, {})) || {};
  const count = Math.max(1, Math.min(20, Number(saved.printerCount || process.env.PRINTER_COUNT || 2)));
  const existingPrinters = Array.isArray(saved.printers) ? saved.printers : [];
  const printers = Array.from({ length: count }, (_, index) => { const current = existingPrinters[index] || {}; return { id: clean(current.id || `printer-${index + 1}`, 80), name: clean(current.name || `Printer ${index + 1}`, 80) }; });
  const users = Array.isArray(saved.users) ? saved.users.map((user) => ({ username: clean(user.username, 80), name: clean(user.name || user.username, 120), role: roleOf(user.role), company: clean(user.company || '', 120), email: clean(user.email || '', 160), inviteToken: clean(user.inviteToken || '', 80), inviteExpires: clean(user.inviteExpires || '', 40), source: clean(user.source || '', 40), iban: clean(user.iban || '', 40), accountName: clean(user.accountName || '', 120), notifyNew: user.notifyNew === 'off' ? 'off' : '', paused: user.paused === 'on' ? 'on' : '', stockCheck: user.stockCheck === 'off' ? 'off' : '', materials: clean(user.materials || '', 200), phone: clean(user.phone || '', 40), street: clean(user.street || '', 160), postalCode: clean(user.postalCode || '', 12), city: clean(user.city || '', 80), country: clean(user.country || '', 60), labelFormat: user.labelFormat === 'A4' ? 'A4' : '', carrierPref: isCarrierId(user.carrierPref) ? Number(user.carrierPref) : '', passwordHash: clean(user.passwordHash || '', 300) })).filter((user) => user.username) : [];
  return { ...defaultSettings(), ...saved, printerCount: count, printers, users, calendarToken: saved.calendarToken || process.env.PRINT_CALENDAR_TOKEN || '' };
}

function arrayValue(value) { if (Array.isArray(value)) return value; if (value === undefined || value === null) return []; return [value]; }

export async function writeSettingsFromBody(body = {}) {
  const count = Math.max(1, Math.min(20, Number(body.printerCount || 1)));
  const names = arrayValue(body.printerName);
  const usernames = arrayValue(body.userName);
  const displayNames = arrayValue(body.userDisplayName);
  const roles = arrayValue(body.userRole);
  const companies = arrayValue(body.userCompany);
  const passwords = arrayValue(body.userPassword);
  const existingHashes = arrayValue(body.userPasswordHash);
  const deleteUsers = new Set(arrayValue(body.deleteUser).map((value) => String(value)));
  const settings = await readSettings();
  const token = clean(body.calendarToken || settings.calendarToken || randomUUID(), 160);
  const printers = Array.from({ length: count }, (_, index) => ({ id: `printer-${index + 1}`, name: clean(names[index] || settings.printers?.[index]?.name || `Printer ${index + 1}`, 80) }));
  const users = usernames.map((username, index) => {
    const cleanUsername = clean(username, 80).toLowerCase();
    if (!cleanUsername || deleteUsers.has(cleanUsername)) return null;
    const existing = settings.users.find((user) => user.username.toLowerCase() === cleanUsername) || {};
    const password = String(passwords[index] || '');
    const hash = password ? passwordHash(password) : clean(existingHashes[index] || existing.passwordHash || '', 300);
    if (!hash && !existing.inviteToken) return null;
    const keep = { email: existing.email || '', inviteToken: hash && password ? '' : existing.inviteToken || '', inviteExpires: hash && password ? '' : existing.inviteExpires || '', source: existing.source || '', iban: existing.iban || '', accountName: existing.accountName || '', notifyNew: existing.notifyNew || '', paused: existing.paused || '', stockCheck: existing.stockCheck || '', materials: existing.materials || '', phone: existing.phone || '', street: existing.street || '', postalCode: existing.postalCode || '', city: existing.city || '', country: existing.country || '', labelFormat: existing.labelFormat || '', carrierPref: existing.carrierPref || '' };
    return { username: cleanUsername, name: clean(displayNames[index] || cleanUsername, 120), role: roleOf(roles[index]), company: clean(companies[index] ?? existing.company ?? '', 120), ...keep, passwordHash: hash };
  }).filter(Boolean);
  const next = { ...settings, printerCount: count, printers, calendarToken: token, users, ...packagesFromBody(body, settings) };
  await writeJsonFile(settingsFilePath, next);
  return next;
}

// Accounts aanpassen buiten het instellingenformulier om (uitnodigingen voor producenten).
export async function updateUsers(change) {
  const settings = await readSettings();
  const users = change(settings.users.map((user) => ({ ...user }))) || settings.users;
  await writeJsonFile(settingsFilePath, { ...settings, users });
  return users;
}
export { passwordHash };

export async function authenticateUser(username = '', password = '') {
  const cleanUsername = clean(username, 80).toLowerCase();
  const adminUsername = clean(process.env.ADMIN_USERNAME || 'admin', 80).toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || process.env.ADMIN_KEY || '';
  if (adminPassword && cleanUsername === adminUsername && safeEquals(String(password), adminPassword)) return { username: adminUsername, name: 'Admin', role: 'admin' };
  const settings = await readSettings();
  const found = settings.users.find((user) => user.username.toLowerCase() === cleanUsername || (user.email && user.email.toLowerCase() === cleanUsername));
  if (found && verifyPassword(password, found.passwordHash)) return { username: found.username, name: found.name || found.username, role: roleOf(found.role) };
  const legacyWorkerPassword = process.env.PRINT_WORKER_PASSWORD || process.env.PRINT_WORKER_KEY || '';
  if (legacyWorkerPassword && ['productie', 'medewerker', 'werk'].includes(cleanUsername) && safeEquals(String(password), legacyWorkerPassword)) return { username: cleanUsername, name: 'Productie', role: 'worker' };
  return null;
}

// Alleen voor beheerders. Niet ingelogd: naar het inlogscherm; wel ingelogd maar geen beheerder: geen toegang.
export function requireAdminRole(req, res, next) {
  const user = sessionUser(req);
  if (isAdmin(user)) { req.internalUser = user; return next(); }
  if (!user) return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl || '/admin')}`);
  return res.status(403).send('Deze pagina is alleen beschikbaar voor beheerders.');
}

export function registerAccountRoutes(app) {
  app.post('/admin/logout', (_req, res) => { clearInternalSession(res); res.redirect('/admin/login'); });
  // Oude adressen van het productiescherm blijven werken (bladwijzers).
  app.get('/print', (_req, res) => res.redirect('/admin/work'));
  app.post('/print/login', (req, res) => res.redirect(307, '/admin/login'));
  app.post('/print/logout', (req, res) => res.redirect(307, '/admin/logout'));
  app.post('/admin/work/login', (req, res) => res.redirect(307, '/admin/login'));
  app.post('/admin/work/logout', (req, res) => res.redirect(307, '/admin/logout'));
  // Instellingen > Team en productie opslaan (de pagina zelf staat in workview.js).
  app.post('/admin/work/options', requireAdminRole, async (req, res) => { await writeSettingsFromBody(req.body); res.redirect('/admin/work/options?saved=1'); });
}
