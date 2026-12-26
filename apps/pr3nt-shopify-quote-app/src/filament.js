import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readJsonFile, writeJsonFile } from './jsonfile.js';
import { readQuotesFile } from './quotesfile.js';
import { fetchBambuPrices } from './bambuprices.js';
import { sessionUser as teamSessionUser, isTeam, isProducer, isAdmin, isWorker } from './myparcel.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const filamentFilePath = path.join(dataDir, 'filament.json');

function clean(value = '', max = 300) { return String(value || '').replace(/[<>]/g, '').trim().slice(0, max); }
function grams(value) { const number = Number(String(value || '0').replace(',', '.')); return Number.isFinite(number) ? Math.max(0, number) : 0; }
function fmtGrams(value) { return `${Math.round(grams(value)).toLocaleString('nl-NL')} g`; }
function requireInternal(req, res, next) { const user = teamSessionUser(req); if (isWorker(user)) { req.internalUser = user; return next(); } return res.redirect('/admin/login'); }
function requireAdmin(req, res, next) { const user = teamSessionUser(req); if (isAdmin(user)) { req.internalUser = user; return next(); } return res.status(403).send('Geen toegang'); }

const readQuotes = readQuotesFile;
export async function readFilament() { const data = (await readJsonFile(filamentFilePath, {})) || {}; const options = data.options && typeof data.options === 'object' ? data.options : {}; return { requests: Array.isArray(data.requests) ? data.requests : [], deliveries: Array.isArray(data.deliveries) ? data.deliveries : [], usage: Array.isArray(data.usage) ? data.usage : [], options: { color: listOf(options.color), type: listOf(options.type), supplier: listOf(options.supplier) }, shop: shopOf(data.shop) }; }
async function writeFilament(data) { await writeJsonFile(filamentFilePath, { requests: Array.isArray(data.requests) ? data.requests : [], deliveries: Array.isArray(data.deliveries) ? data.deliveries : [], usage: Array.isArray(data.usage) ? data.usage : [], options: data.options || {}, shop: shopOf(data.shop) }); }
function listOf(value) { return Array.isArray(value) ? value.map((item) => clean(item, 120)).filter(Boolean) : []; }

// ---------- Keuzelijsten (kleur, type, leverancier) ----------
// Vaste startwaarden plus alles wat al eens is ingevoerd of als optie is toegevoegd.
export const defaultOptions = { color: ['Zwart', 'Wit', 'Grijs', 'Rood', 'Blauw', 'Groen', 'Geel', 'Oranje'], type: ['PLA', 'PLA Matte', 'PETG'], supplier: ['Bambu Lab', 'Pr3nt'] };
// Vergelijkbare schrijfwijzen worden één optie: 'zwart', ' Zwart ', 'ZWART' en 'Petg' / 'PET-G'.
export function normalizeOption(value = '') { return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9+]/g, ''); }
export function optionList(data, key) {
  const seen = new Map();
  const all = [...defaultOptions[key], ...(data.options?.[key] || []), ...[...data.deliveries, ...data.usage, ...data.requests].map((item) => item[key])];
  for (const raw of all) { const value = clean(raw, 120); const norm = normalizeOption(value); if (norm && !seen.has(norm)) seen.set(norm, value); }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'nl'));
}
// Kies de bestaande schrijfwijze als een nieuwe waarde (vrijwel) gelijk is aan een bestaande optie.
export function canonicalOption(data, key, value) {
  const text = clean(value, 120);
  const norm = normalizeOption(text);
  if (!norm) return '';
  return optionList(data, key).find((option) => normalizeOption(option) === norm) || text;
}
// Waarde uit een keuzelijst met 'Nieuwe optie': bij nieuw komt de tekst uit het extra veld en wordt hij bewaard.
// Materialen toevoegen mag alleen de admin; anderen kiezen uit de bestaande lijst.
function pickOption(data, body, key, { allowNew = true } = {}) {
  const raw = body?.[key] === '__new' ? (allowNew ? body?.[`${key}New`] : '') : body?.[key];
  const value = canonicalOption(data, key, raw);
  if (!allowNew && value && !optionList(data, key).includes(value)) return '';
  if (value && !optionList(data, key).includes(value)) { data.options = data.options || {}; data.options[key] = [...(data.options[key] || []), value]; }
  return value;
}

export function workerLabel(username = '', settings = { users: [] }) { if (username === 'admin') return 'Admin'; const found = settings.users.find((user) => user.username === username); return found?.name || username || '-'; }
function keyFor(item = {}) { return [item.worker || item.username || '', item.type || '', item.color || '', item.supplier || ''].map((value) => clean(value, 120).toLowerCase()).join('|'); }
function quoteFilamentUsage(quotes = []) { return quotes.filter((quote) => !quote.archivedAt).map((quote) => { const worker = clean(quote.assignedWorker || quote.productionWorker || quote.employee || '', 80).toLowerCase(); const used = grams(quote.filamentGrams || quote.materialGrams || quote.printGrams || quote.gramsUsed || 0); if (!worker || !used) return null; return { id: `quote-${quote.id}`, worker, type: clean(quote.material || quote.filamentType || '', 80), color: clean(quote.color || quote.filamentColor || '', 120), supplier: clean(quote.filamentSupplier || '', 120), grams: used, orderId: quote.id, createdAt: quote.updatedAt || quote.createdAt || '' }; }).filter(Boolean); }
// Verbruik zonder leverancier telt mee bij de spoel van dezelfde kleur en hetzelfde type (met de meeste voorraad).
export function stockRows(data, quotes, settings, user) { const delivered = new Map(); const used = new Map(); const usage = [...data.usage, ...quoteFilamentUsage(quotes)]; for (const item of data.deliveries) { const key = keyFor(item); delivered.set(key, (delivered.get(key) || 0) + grams(item.grams)); } for (const item of usage) { let key = keyFor(item); if (!delivered.has(key) && !clean(item.supplier)) { const prefix = key.slice(0, -1); const match = [...delivered.keys()].filter((candidate) => candidate.startsWith(prefix)).sort((a, b) => ((delivered.get(b) || 0) - (used.get(b) || 0)) - ((delivered.get(a) || 0) - (used.get(a) || 0)))[0]; if (match) key = match; } used.set(key, (used.get(key) || 0) + grams(item.grams)); } const keys = new Set([...delivered.keys(), ...used.keys()]); const rows = [...keys].map((key) => { const [worker, type, color, supplier] = key.split('|'); const deliveredGrams = delivered.get(key) || 0; const usedGrams = used.get(key) || 0; return { worker, type, color, supplier, deliveredGrams, usedGrams, availableGrams: deliveredGrams - usedGrams }; }); return rows.filter((row) => isAdmin(user) || row.worker === String(user.username || '').toLowerCase()).sort((a, b) => `${a.worker}${a.type}${a.color}`.localeCompare(`${b.worker}${b.type}${b.color}`)); }

// ---------- Filament via Pr3nt (voor producenten) ----------
// Prijs = Bambu Lab-prijs per spoel + verzendkosten van Bambu Lab, plus 10% marge. De admin past de prijzen aan op Filament.
// Bambu Lab EU rekent voor filament € 5 verzending onder € 55 en niets daarboven (shipping policy; NL-rij niet ingevuld, buurlanden wel).
// Standaard: navulling 1 kg volgens eu.store.bambulab.com/nl (2026-12-11). 'spool' = met spoel rekenen waar die bestaat.
export const shopDefaults = { items: [{ type: 'PLA Matte', price: 16.99 }, { type: 'PLA', price: 16.99 }, { type: 'PETG', price: 15.99 }], shipping: 5, freeFrom: 55, margin: 10, spool: false };
function euroNumber(value, fallback) { if (value === undefined || value === null || String(value).trim() === '') return fallback; const number = Number(String(value ?? '').replace(',', '.')); return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) / 100 : fallback; }
// Per kleur kan een eigen prijs gelden (uit de Bambu Lab-webshop of zelf ingevuld); anders de prijs van het materiaal.
export function shopOf(raw = {}) {
  const items = Array.isArray(raw?.items) && raw.items.length ? raw.items.map((item) => ({ type: clean(item.type, 60), price: euroNumber(item.price, 0) })).filter((item) => item.type && item.price > 0) : shopDefaults.items;
  const colors = Array.isArray(raw?.colors) ? raw.colors.map((item) => ({ type: clean(item.type, 60), color: clean(item.color, 60), price: euroNumber(item.price, 0), url: /^https:\/\/eu\.store\.bambulab\.com\//.test(String(item.url || '')) ? String(item.url).slice(0, 300) : '' })).filter((item) => item.type && item.color && item.price > 0) : [];
  return { items: items.length ? items : shopDefaults.items, colors, shipping: euroNumber(raw?.shipping, shopDefaults.shipping), freeFrom: euroNumber(raw?.freeFrom, shopDefaults.freeFrom), margin: euroNumber(raw?.margin, shopDefaults.margin), spool: raw?.spool === true || raw?.spool === 'on', fetchedAt: clean(raw?.fetchedAt, 40) };
}
export function shopColors(shop, type) { return shop.colors.filter((entry) => normalizeOption(entry.type) === normalizeOption(type)); }
// 'Kleur 24,99' per regel, zoals in het prijzenvenster.
export function parseColorLines(type, text = '') {
  return String(text || '').split(/\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = line.match(/^(.*?)[\s:=;€]+(\d+(?:[.,]\d{1,2})?)\s*$/);
    return match ? { type, color: clean(match[1].replace(/[\s:=;€-]+$/, ''), 60), price: euroNumber(match[2], 0) } : null;
  }).filter((item) => item && item.color && item.price > 0);
}
export function shopQuote(shop, type, kilos, color = '') {
  const item = shop.items.find((entry) => normalizeOption(entry.type) === normalizeOption(type));
  if (!item) return null;
  const own = color ? shopColors(shop, item.type).find((entry) => normalizeOption(entry.color) === normalizeOption(color)) : null;
  const price = own?.price || item.price;
  const kg = Math.max(1, Math.min(20, Math.round(Number(kilos) || 1)));
  const goods = kg * price;
  const shipping = shop.freeFrom > 0 && goods >= shop.freeFrom ? 0 : shop.shipping;
  const base = goods + shipping;
  const amount = Math.round(base * (1 + shop.margin / 100) * 100) / 100;
  return { type: item.type, kg, price, shipping, margin: shop.margin, amount, url: own?.url || '' };
}

// ---------- Kan ik deze order printen? ----------
// Materiaalfamilie: 'PLA Basic', 'pla+' en 'PLA mat' tellen als PLA; 'PET-G' als PETG.
const families = ['petg', 'pla', 'abs', 'asa', 'tpu', 'pc', 'pa', 'nylon', 'hips', 'pva'];
export function materialFamily(value = '') {
  const norm = normalizeOption(value).replace(/\+/g, '');
  if (!norm) return '';
  return families.find((family) => norm.startsWith(family)) || norm;
}
function sameColor(a = '', b = '') {
  const left = normalizeOption(a);
  const right = normalizeOption(b);
  return Boolean(left && right && (left === right || left.includes(right) || right.includes(left)));
}
// Gram filament van een order: uit de offerteregel 'filament/materiaal/gram', anders uit een los veld.
export function orderGrams(quote = {}) {
  const lines = Array.isArray(quote.quoteLines) ? quote.quoteLines : [];
  const line = lines.find((item) => /fil+ament|materiaal|gram/i.test(`${item.label || ''} ${item.description || ''}`));
  const fromLine = grams(line?.qty || line?.quantity || 0);
  return fromLine || grams(quote.filamentGrams || quote.materialGrams || quote.printGrams || 0);
}
// Waarschuwing vóór accepteren: heeft deze gebruiker genoeg van het juiste materiaal in de juiste kleur?
// Alleen een indicatie: de producent kan altijd 'Toch printen'.
export function filamentCheck(quote = {}, username = '', data = { deliveries: [], usage: [], requests: [] }) {
  const type = clean(quote.material, 80);
  const color = clean(quote.color, 120);
  const need = orderGrams(quote);
  if (!type && !color) return { ok: true, unknown: true, need, have: 0, label: '', text: '' };
  const me = String(username || '').toLowerCase();
  const rows = stockRows(data, [], { users: [] }, { username: me, role: 'producer' });
  const family = materialFamily(type);
  const sameType = rows.filter((row) => !family || materialFamily(row.type) === family);
  const match = sameType.filter((row) => !color || sameColor(row.color, color));
  const have = Math.max(0, match.reduce((sum, row) => sum + row.availableGrams, 0));
  const label = [type, color].filter(Boolean).join(' ');
  const ok = need ? have >= need : have > 0;
  let text = '';
  if (!ok) {
    if (!sameType.some((row) => row.availableGrams > 0)) text = `Geen ${type || 'filament'} op voorraad`;
    else if (!have) text = `Geen ${label} op voorraad`;
    else text = `Te weinig ${label}: ${fmtGrams(have)} over, nodig ${fmtGrams(need)}`;
  }
  return { ok, unknown: false, need, have, label, text };
}

// Spoel waar een order van geprint wordt: zelfde materiaalfamilie en kleur, met de meeste voorraad.
export function orderSpool(quote = {}, username = '', data = { deliveries: [], usage: [], requests: [] }) {
  const me = String(username || '').toLowerCase();
  if (!me) return null;
  const family = materialFamily(clean(quote.material, 80));
  const color = clean(quote.color, 120);
  const rows = stockRows(data, [], { users: [] }, { username: me, role: 'producer' })
    .filter((row) => row.deliveredGrams > 0 && (!family || materialFamily(row.type) === family) && (!color || sameColor(row.color, color)));
  return rows.sort((a, b) => b.availableGrams - a.availableGrams)[0] || null;
}

// Is het filament van deze order al van de voorraad gehaald?
export function orderDeducted(quote = {}, data = { usage: [] }) {
  return data.usage.some((item) => item.orderId === quote.id);
}

// Na 'Print is klaar': het verbruik van de order van de voorraad van de producent afhalen.
export async function deductForOrder(quote = {}, username = '', amount = 0, by = '') {
  const data = await readFilament();
  const used = grams(amount);
  if (!used || orderDeducted(quote, data)) return false;
  const spool = orderSpool(quote, username, data);
  if (!spool) return false;
  const original = (key) => [...data.deliveries].map((item) => clean(item[key], 120)).find((text) => text.toLowerCase() === spool[key]) || spool[key];
  data.usage.unshift({ id: randomUUID(), worker: spool.worker, type: original('type'), color: original('color'), supplier: spool.supplier ? original('supplier') : '', grams: used, orderId: quote.id, createdAt: new Date().toISOString(), createdBy: by || username });
  await writeFilament(data);
  return true;
}

// Opslaan: eigen team én producenten. Een producent registreert alleen voor zichzelf; alleen de admin kiest een ander.
function requireTeam(req, res, next) { const user = teamSessionUser(req); if (isTeam(user)) { req.internalUser = user; return next(); } return res.redirect('/admin/login'); }
const back = (req) => '/admin/filament?saved=1';
function ownerOf(req) { return isAdmin(req.internalUser) ? clean(req.body.worker || req.internalUser.username, 80).toLowerCase() : String(req.internalUser.username || '').toLowerCase(); }

// Een producent koppelt verbruik alleen aan zijn eigen orders.
async function ownOrderId(req) { const id = clean(req.body.orderId, 120); if (!id || !isProducer(req.internalUser)) return id; const quote = (await readQuotes()).find((item) => item.id === id); return String(quote?.producer || '').toLowerCase() === String(req.internalUser.username || '').toLowerCase() ? id : ''; }

export function registerFilamentRoutes(app) {
  app.post('/admin/filament/request', requireInternal, async (req, res) => { const data = await readFilament(); const color = pickOption(data, req.body, 'color'); const type = pickOption(data, req.body, 'type', { allowNew: isAdmin(req.internalUser) }); if (!color || !type) return res.redirect('/admin/filament'); data.requests.unshift({ id: randomUUID(), worker: req.internalUser.username, workerName: req.internalUser.name || req.internalUser.username, color, type, grams: grams(req.body.grams), supplier: pickOption(data, req.body, 'supplier'), note: clean(req.body.note, 500), status: 'aangevraagd', createdAt: new Date().toISOString() }); await writeFilament(data); res.redirect(back(req)); });
  app.post('/admin/filament/use', requireTeam, async (req, res) => { const data = await readFilament(); const color = pickOption(data, req.body, 'color'); const type = pickOption(data, req.body, 'type', { allowNew: isAdmin(req.internalUser) }); if (!color || !type || !grams(req.body.grams)) return res.redirect('/admin/filament'); data.usage.unshift({ id: randomUUID(), worker: ownerOf(req), color, type, grams: grams(req.body.grams), supplier: pickOption(data, req.body, 'supplier'), orderId: await ownOrderId(req), createdAt: new Date().toISOString(), createdBy: req.internalUser.imp?.username || req.internalUser.username }); await writeFilament(data); res.redirect(back(req)); });
  // Levering of eigen voorraad: de admin voor iedereen, een producent voor zichzelf (eigen gekochte spoelen).
  app.post('/admin/filament/delivery', requireTeam, async (req, res) => { if (!isAdmin(req.internalUser) && !isProducer(req.internalUser)) return res.status(403).send('Geen toegang'); const data = await readFilament(); const color = pickOption(data, req.body, 'color'); const type = pickOption(data, req.body, 'type', { allowNew: isAdmin(req.internalUser) }); if (!color || !type || !grams(req.body.grams)) return res.redirect('/admin/filament'); data.deliveries.unshift({ id: randomUUID(), worker: ownerOf(req), color, type, grams: grams(req.body.grams), supplier: pickOption(data, req.body, 'supplier'), reference: clean(req.body.reference, 160), createdAt: new Date().toISOString(), createdBy: req.internalUser.imp?.username || req.internalUser.username }); await writeFilament(data); res.redirect(back(req)); });
  app.post('/admin/filament/prijzen', requireTeam, async (req, res) => { if (!isAdmin(req.internalUser)) return res.status(403).send('Geen toegang'); const data = await readFilament(); const types = [].concat(req.body.shopType || []); const prices = [].concat(req.body.shopPrice || []); const items = types.map((type, index) => ({ type, price: prices[index] })); const colorTexts = [].concat(req.body.shopColors || []); const colors = types.flatMap((type, index) => parseColorLines(clean(type, 60), colorTexts[index] || '')).map((entry) => ({ ...entry, url: (data.shop.colors || []).find((old) => normalizeOption(old.type) === normalizeOption(entry.type) && normalizeOption(old.color) === normalizeOption(entry.color))?.url || '' })); data.shop = shopOf({ items, colors, shipping: req.body.shopShipping, freeFrom: req.body.shopFreeFrom, margin: req.body.shopMargin, spool: req.body.shopSpool === 'on', fetchedAt: data.shop?.fetchedAt }); await writeFilament(data); res.redirect(back(req)); });
  // Prijzen per kleur ophalen bij de Bambu Lab-webshop. Lukt dat niet, dan blijven de ingevulde prijzen staan.
  app.post('/admin/filament/prijzen/ophalen', requireTeam, async (req, res) => {
    if (!isAdmin(req.internalUser)) return res.status(403).send('Geen toegang');
    const data = await readFilament();
    const spool = req.body?.shopSpool === 'on';
    data.shop.spool = spool;
    const result = await fetchBambuPrices(data.shop.items.map((item) => item.type), { spool });
    if (result.colors.length) {
      const fetchedTypes = new Set(result.colors.map((item) => normalizeOption(item.type)));
      const items = data.shop.items.map((item) => { const list = result.colors.filter((entry) => normalizeOption(entry.type) === normalizeOption(item.type)); return list.length ? { ...item, price: Math.min(...list.map((entry) => entry.price)) } : item; });
      data.shop = shopOf({ ...data.shop, items, colors: [...data.shop.colors.filter((entry) => !fetchedTypes.has(normalizeOption(entry.type))), ...result.colors], fetchedAt: new Date().toISOString() });
      await writeFilament(data);
    }
    const query = result.colors.length ? `bambu=${result.colors.length}${result.failed.length ? `&mist=${encodeURIComponent(result.failed.join(', '))}` : ''}` : `bambu=0&fout=${encodeURIComponent(result.error || 'geen prijzen gevonden')}`;
    res.redirect(`/admin/filament?${query}`);
  });
  app.post('/admin/filament/request/:id/status', requireAdmin, async (req, res) => { const data = await readFilament(); const request = data.requests.find((item) => item.id === req.params.id); if (request) { const allowed = new Set(['aangevraagd', 'besteld', 'geleverd', 'afgewezen']); if (allowed.has(req.body.status)) request.status = req.body.status; request.updatedAt = new Date().toISOString(); request.updatedBy = req.internalUser.username; if (request.status === 'geleverd' && req.body.registerDelivery === '1' && !request.deliveryId) { request.deliveryId = randomUUID(); data.deliveries.unshift({ id: request.deliveryId, worker: clean(request.worker || 'admin', 80).toLowerCase(), color: clean(request.color, 120), type: clean(request.type, 80), grams: grams(request.grams), supplier: clean(request.supplier || '', 120), reference: `Aanvraag ${request.id.slice(0, 8)}`, createdAt: request.updatedAt, createdBy: req.internalUser.username }); } } await writeFilament(data); res.redirect('/admin/filament?saved=1'); });
}

// Filament dat Pr3nt naar een producent stuurt (aanvraag via de uitbetaling), komt meteen op zijn voorraad.
export async function addProducerDelivery(charge = {}) {
  if (!charge.producer || !charge.kilos) return;
  const data = await readFilament();
  const id = `charge-${charge.id}`;
  if (data.deliveries.some((item) => item.id === id)) return;
  data.deliveries.unshift({ id, worker: String(charge.producer).toLowerCase(), color: canonicalOption(data, 'color', charge.color), type: canonicalOption(data, 'type', charge.type), grams: grams(charge.kilos) * 1000, supplier: 'Pr3nt', reference: 'Via Pr3nt', createdAt: new Date().toISOString(), createdBy: 'admin' });
  await writeFilament(data);
}
