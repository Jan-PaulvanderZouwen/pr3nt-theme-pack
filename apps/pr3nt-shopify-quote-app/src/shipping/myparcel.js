import { bundlePackage, myParcelOptions, carrierInfo, isCarrierId } from './packages.js';
import { readSettings, requireAdminRole } from '../accounts.js';
import { readClaims, applyClaims } from '../data/claims.js';
import { readQuotesFile, writeQuotesFile } from '../data/quotesfile.js';

const myParcelApiBase = process.env.MYPARCEL_API_BASE || 'https://api.myparcel.nl';
function clean(value = '', max = 300) { return String(value || '').replace(/[<>]/g, '').trim().slice(0, max); }
function money(value) { const number = Number(String(value || '0').replace(',', '.')); return Number.isFinite(number) ? number : 0; }
async function readQuotes() { const quotes = await readQuotesFile(); applyClaims(quotes, await readClaims()); return quotes; }
async function writeQuotes(quotes) { await writeQuotesFile(quotes); }

// ---- MyParcel: zendingen automatisch aanmaken en labels printen ----
// Elke betaalde order die nog verstuurd moet worden krijgt vanzelf een zending in MyParcel (webshop én offerte).
// Het label haalt het beheer telkens vers op als PDF via /admin/quotes/:id/label, zodat een verlopen link nooit een probleem is.

const countryCodes = { nederland: 'NL', netherlands: 'NL', holland: 'NL', belgie: 'BE', 'belgië': 'BE', belgium: 'BE', duitsland: 'DE', germany: 'DE', deutschland: 'DE', frankrijk: 'FR', france: 'FR', luxemburg: 'LU', luxembourg: 'LU', oostenrijk: 'AT', austria: 'AT', spanje: 'ES', spain: 'ES', italie: 'IT', 'italië': 'IT', italy: 'IT', denemarken: 'DK', denmark: 'DK' };
function countryCode(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return 'NL';
  if (/^[a-z]{2}$/i.test(raw)) return raw.toUpperCase();
  return countryCodes[raw.toLowerCase()] || 'NL';
}

function shippingAddress(quote = {}) {
  const shipping = quote.shipping || quote.billing || {};
  const address = shipping.address || [shipping.street, shipping.houseNumber].filter(Boolean).join(' ');
  const match = String(address || '').trim().match(/^(.+?)\s+(\d+)\s*[-/]?\s*([a-zA-Z0-9]{0,6})$/);
  const number = clean(shipping.houseNumber || (match ? match[2] : ''), 20);
  const splitNumber = String(number).match(/^(\d+)\s*[-/]?\s*(.*)$/);
  return {
    person: clean(shipping.name || quote.name, 80),
    company: clean(shipping.company || quote.company, 80),
    street: clean(shipping.street || (match ? match[1] : address), 80),
    number: splitNumber ? splitNumber[1] : number,
    suffix: clean(shipping.houseNumber ? (splitNumber ? splitNumber[2] : '') : (match ? match[3] : ''), 6),
    postalCode: clean(shipping.postalCode || shipping.postalcode || quote.billing?.postalCode, 20).replace(/\s+/g, '').toUpperCase(),
    city: clean(shipping.city || quote.billing?.city, 80),
    country: countryCode(shipping.country || quote.billing?.country),
    email: clean(quote.email, 120),
    phone: clean(quote.phone, 40),
  };
}

// Heeft de klant verzendkosten betaald? Alleen dan komt er een label (anders is het afhalen of gratis zonder pakket).
export function chargedShipping(quote = {}) {
  const lines = Array.isArray(quote.quoteLines) ? quote.quoteLines : [];
  return lines.some((line) => /verzend|shipping|porto/i.test(`${line.label || ''}`) && money(line.qty || 1) * money(line.unit || 0) > 0);
}

export function isPickup(quote = {}) {
  return quote.packageSize === 'pickup' || quote.delivery === 'afhalen' || /afhalen/i.test(String(quote.note || ''));
}

export function canCreateShipment(quote = {}) {
  if (!process.env.MYPARCEL_API_KEY) return { ok: false, reason: 'MYPARCEL_API_KEY ontbreekt in .env.' };
  if (!quote || quote.myParcelShipmentId) return { ok: false, reason: 'Er bestaat al een zending.' };
  if (!quote.paidAt && quote.status !== 'paid') return { ok: false, reason: 'Order is nog niet betaald.' };
  const address = shippingAddress(quote);
  const missing = [];
  if (!address.person) missing.push('naam');
  if (!address.street) missing.push('straat');
  if (!address.number) missing.push('huisnummer');
  if (!address.postalCode) missing.push('postcode');
  if (!address.city) missing.push('plaats');
  if (missing.length) return { ok: false, reason: `Verzendadres mist: ${missing.join(', ')}.` };
  return { ok: true, address };
}

// Moet deze order automatisch een zending krijgen? Alleen lopende, betaalde orders die verstuurd worden.
const shipStatuses = new Set(['paid', 'print_queue', 'ready_to_ship']);
const maxAutoAttempts = 3;
export function needsAutoShipment(quote = {}) {
  if (!quote || quote.archivedAt || quote.myParcelShipmentId) return false;
  if (!quote.paidAt && quote.status !== 'paid') return false;
  if (!shipStatuses.has(quote.status)) return false;
  if (String(quote.trackingCode || '').trim()) return false;
  if (isPickup(quote) || !chargedShipping(quote)) return false;
  if (quote.myParcelStatus === 'error' && !isKeyError(quote.myParcelError) && Number(quote.myParcelAttempts || 0) >= maxAutoAttempts) return false;
  return true;
}

// Welke vervoerder? Een brievenbuspakje blijft altijd PostNL (anders wordt het een duur gewoon pakket).
// Verder: de keuze bij het maken van het label, dan de voorkeur van de producent (Account), dan de pakketmaat.
export function carrierFor(bundle = [], settings = {}, chosen = 0) {
  const size = bundlePackage(bundle, settings);
  if (size.packageType === 2 && Number(size.carrier) === 1) return 1;
  const producer = (settings.users || []).find((user) => String(user.username || '').toLowerCase() === String(bundle[0]?.producer || '').toLowerCase());
  const pick = [chosen, producer?.carrierPref].map(Number).find((id) => isCarrierId(id));
  return pick || carrierInfo(size.carrier).id;
}

export function shipmentPayload(quote, bundle = [quote], settings = {}, choice = {}) {
  const address = shippingAddress(quote);
  const recipient = { cc: address.country, person: address.person, company: address.company, street: address.street, number: address.number, number_suffix: address.suffix, postal_code: address.postalCode, city: address.city, email: address.email, phone: address.phone };
  Object.keys(recipient).forEach((key) => { if (!recipient[key]) delete recipient[key]; });
  // Maat per order (Instellingen > Verzendkosten). MYPARCEL_PACKAGE_TYPE in .env overschrijft alles, voor noodgevallen.
  const size = bundlePackage(bundle, settings);
  const forced = Number(process.env.MYPARCEL_PACKAGE_TYPE || 0);
  const options = forced ? { package_type: forced } : myParcelOptions({ ...size, carrier: Number(process.env.MYPARCEL_CARRIER_ID || 0) || carrierFor(bundle, settings, choice.carrier) });
  // Vervoerder per pakketmaat (Instellingen > Verzendkosten), standaard DHL For You. MYPARCEL_CARRIER_ID in .env is alleen nog een noodknop.
  const carrier = Number(process.env.MYPARCEL_CARRIER_ID || 0) || carrierFor(bundle, settings, choice.carrier);
  const refs = bundle.map((item) => item.webshopOrderId || item.id);
  return { data: { shipments: [{ reference_identifier: clean(bundle.map((item) => item.id).join('+'), 50), recipient, carrier, options: { ...options, label_description: clean(`Pr3nt ${refs.join(' + ')}`, 45) }, physical_properties: { weight: size.weight } }] } };
}
// Sleutel zonder spaties, aanhalingstekens of Windows-regeleinde (komt vaak mee bij plakken in .env).
function apiKey() { return String(process.env.MYPARCEL_API_KEY || '').replace(/["'\r\s]/g, ''); }
function authHeader() { return `basic ${Buffer.from(apiKey()).toString('base64')}`; }
// 401/403: de sleutel wordt geweigerd. Dat ligt niet aan de order, dus telt niet als mislukte poging.
export function isKeyError(message = '') { return /MyParcel API fout 40[13]/.test(String(message)); }
async function myParcelRequest(endpoint, options = {}) {
  return fetch(`${myParcelApiBase}${endpoint}`, { ...options, headers: { Authorization: authHeader(), 'User-Agent': process.env.MYPARCEL_USER_AGENT || 'Pr3ntPortal/1', ...(options.headers || {}) }, signal: AbortSignal.timeout(20_000) });
}
async function myParcelFetch(endpoint, options = {}) {
  const response = await myParcelRequest(endpoint, options);
  const text = await response.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!response.ok) throw new Error(`MyParcel API fout ${response.status}: ${JSON.stringify(body).slice(0, 400)}`);
  return body;
}
function firstShipmentId(result = {}) { const data = result.data || result; const ids = data.ids || data.shipment_ids || data.shipmentIds || data.shipments; if (Array.isArray(ids)) { const first = ids[0]; if (typeof first === 'number' || typeof first === 'string') return String(first); return String(first?.id || first?.shipment_id || first?.shipmentId || ''); } return String(data.id || data.shipment_id || data.shipmentId || ''); }

// A6 = één label van 10 × 15 cm (labelprinter). A4 = gewoon printerpapier, labels vanaf linksboven.
export function labelFormatOf(value = '') {
  const raw = String(value || process.env.MYPARCEL_LABEL_FORMAT || 'A6').toUpperCase();
  return raw === 'A4' ? 'A4' : 'A6';
}
function labelQuery(format, count = 1) {
  const chosen = labelFormatOf(format);
  const positions = chosen === 'A4' ? `&positions=${encodeURIComponent(count > 1 ? '1;2;3;4' : (process.env.MYPARCEL_LABEL_POSITIONS || '1').split(';')[0])}` : '';
  return `?format=${chosen}${positions}`;
}

// Fout bij het label, met de HTTP-status en (bij vooruitbetalen) de betaallink van MyParcel.
export class LabelError extends Error {
  constructor(message, status = 0, body = '') {
    super(message);
    this.status = status;
    let payUrl = '';
    try { payUrl = findUrl(JSON.parse(body)); } catch { /* geen JSON */ }
    this.payUrl = payUrl;
  }
}

// Barcode, status en vervoerder van zendingen. MyParcel-status: 1-2 = nog niet bij de vervoerder,
// 3-6 = onderweg (gescand door de vervoerder), 7+ = afgeleverd. Geeft een Map van zending-id naar info.
export async function shipmentInfo(shipmentIds = []) {
  const ids = [...new Set(shipmentIds.map((id) => String(id || '').replace(/\D/g, '')).filter(Boolean))];
  const found = new Map();
  for (let i = 0; i < ids.length; i += 25) {
    const chunk = ids.slice(i, i + 25);
    const result = await myParcelFetch(`/shipments/${chunk.join(';')}`, { method: 'GET', headers: { Accept: 'application/json;charset=utf-8' } });
    (result?.data?.shipments || []).forEach((shipment) => found.set(String(shipment.id ?? (chunk.length === 1 ? chunk[0] : '')), { barcode: clean(shipment.barcode || '', 60), status: Number(shipment.status) || 0, carrier: Number(shipment.carrier_id ?? shipment.carrier) || 0 }));
  }
  return found;
}

export async function shipmentBarcode(shipmentId) {
  if (!shipmentId) return '';
  try {
    const result = await myParcelFetch(`/shipments/${encodeURIComponent(shipmentId)}`, { method: 'GET', headers: { Accept: 'application/json;charset=utf-8' } });
    const shipment = (result?.data?.shipments || [])[0] || {};
    return clean(shipment.barcode || '', 60);
  } catch { return ''; }
}

// Eén of meer labels als PDF, rechtstreeks van MyParcel. Het label opvragen meldt een concept-zending aan bij de vervoerder.
// MyParcel geeft bij een account met vooruitbetalen status 402 met betaalinstructies terug in plaats van de PDF.
export async function fetchLabelPdf(shipmentIds = [], format = '') {
  const ids = [...new Set(shipmentIds.map((id) => String(id || '').replace(/\D/g, '')).filter(Boolean))];
  if (!ids.length) throw new LabelError('Geen zending om te printen.', 404);
  const response = await myParcelRequest(`/shipment_labels/${ids.join(';')}${labelQuery(format, ids.length)}`, { method: 'GET', headers: { Accept: 'application/pdf' } });
  const type = String(response.headers.get('content-type') || '');
  if (!response.ok || !/pdf|octet-stream/i.test(type)) {
    const text = await response.text();
    const status = response.ok ? (/payment/i.test(text) ? 402 : 502) : response.status;
    throw new LabelError(`MyParcel gaf geen label (${status}): ${text.slice(0, 300)}`, status, text);
  }
  return Buffer.from(await response.arrayBuffer());
}

// Concept-zending weggooien (kost niets zolang hij niet bij de vervoerder is aangemeld). Fouten negeren we:
// een al aangemelde zending kan MyParcel niet meer verwijderen, dan blijft hij gewoon staan.
export async function deleteShipment(shipmentId) {
  if (!shipmentId) return false;
  try { const response = await myParcelRequest(`/shipments/${encodeURIComponent(shipmentId)}`, { method: 'DELETE' }); return response.ok; } catch { return false; }
}

// Zelfde adres? Dan kan het in één pakket met één label.
export function addressKey(quote = {}) {
  const address = shippingAddress(quote);
  return [address.country, address.postalCode, address.number, String(address.suffix || '').toUpperCase()].join('|');
}
export { shippingAddress };

export async function createMyParcelShipmentForQuote(quote, bundle = [quote], choice = {}) {
  const check = canCreateShipment(quote);
  if (!check.ok) return { skipped: true, reason: check.reason };
  const taken = bundle.find((item) => item.myParcelShipmentId);
  if (taken) return { skipped: true, reason: `Order ${taken.id} heeft al een zending.` };
  if (bundle.some((item) => addressKey(item) !== addressKey(quote))) return { skipped: true, reason: 'Deze orders gaan niet naar hetzelfde adres.' };
  const payload = shipmentPayload(quote, bundle, await readSettings(), choice);
  const result = await myParcelFetch('/shipments', { method: 'POST', headers: { 'Content-Type': 'application/vnd.shipment+json;charset=utf-8;version=1.1', Accept: 'application/json;charset=utf-8' }, body: JSON.stringify(payload) });
  const shipmentId = firstShipmentId(result);
  if (!shipmentId) throw new Error(`MyParcel gaf geen zending-id terug: ${JSON.stringify(result).slice(0, 300)}`);
  // De zending staat nu als concept in MyParcel. Pas bij het eerste keer printen meldt MyParcel hem aan bij de vervoerder
  // en krijgt hij een barcode, zodat een geannuleerde order niets kost.
  return { skipped: false, shipmentId, barcode: '', carrier: carrierInfo(payload.data.shipments[0].carrier).code };
}

// Zet het resultaat van een poging op de order (gedeeld door automatisch en de knop in het beheer).
export function applyShipmentResult(quote, outcome, now = new Date().toISOString()) {
  if (outcome.error) {
    quote.myParcelStatus = 'error';
    quote.myParcelError = clean(outcome.error, 500);
    quote.myParcelTriedAt = now;
    quote.myParcelAttempts = Number(quote.myParcelAttempts || 0) + 1;
    return;
  }
  if (outcome.skipped) { quote.myParcelStatus = 'skipped'; quote.myParcelMessage = outcome.reason; return; }
  quote.myParcelStatus = 'created';
  quote.myParcelShipmentId = outcome.shipmentId;
  quote.myParcelBarcode = outcome.barcode || '';
  quote.myParcelCarrier = outcome.carrier || '';
  quote.myParcelCreatedAt = now;
  delete quote.myParcelError;
  delete quote.myParcelMessage;
  delete quote.myParcelLabelUrl;
  quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
  quote.messages.push({ from: 'pr3nt', text: `MyParcel-verzendlabel klaargezet (zending ${outcome.shipmentId}).`, createdAt: now });
}

// Bij Verzonden zonder ingevulde track & trace: neem de MyParcel-barcode over.
export function fillTrackingFromMyParcel(quote = {}, { anyStatus = false } = {}) {
  if ((!anyStatus && quote.status !== 'shipped') || String(quote.trackingCode || '').trim() || !quote.myParcelBarcode) return false;
  quote.trackingCode = quote.myParcelBarcode;
  if (!quote.trackingCarrier) quote.trackingCarrier = quote.myParcelCarrier || 'postnl';
  return true;
}

const myParcelFields = ['myParcelCarrier', 'myParcelStatus', 'myParcelError', 'myParcelMessage', 'myParcelTriedAt', 'myParcelAttempts', 'myParcelShipmentId', 'myParcelBarcode', 'myParcelCreatedAt', 'myParcelLabelUrl'];
let autoRunning = false;
let lastKeyWarning = '';
// Standaard maakt de app géén zendingen meer vanzelf: jij maakt labels zelf (en gebundeld) via Verzenden.
// Wil je het oude gedrag terug, zet dan MYPARCEL_AUTO=on in .env.
export function autoShipmentsOn() { return String(process.env.MYPARCEL_AUTO || 'off').toLowerCase() === 'on'; }
export async function createMissingMyParcelLabels() {
  if (!process.env.MYPARCEL_API_KEY) return { skipped: true, reason: 'MYPARCEL_API_KEY ontbreekt.' };
  if (!autoShipmentsOn()) return { skipped: true, reason: 'MYPARCEL_AUTO staat niet aan' };
  if (autoRunning) return { skipped: true, reason: 'Loopt al.' };
  autoRunning = true;
  try {
    const todo = (await readQuotes()).filter(needsAutoShipment);
    const updates = new Map();
    const results = [];
    for (const quote of todo) {
      const before = JSON.stringify(myParcelFields.map((key) => quote[key]));
      let outcome;
      try { outcome = await createMyParcelShipmentForQuote(quote); } catch (error) { outcome = { error: error.message }; }
      if (outcome.error && isKeyError(outcome.error)) {
        // Geen zin om de rest ook te proberen: meld het één keer en probeer het bij de volgende ronde opnieuw.
        if (lastKeyWarning !== outcome.error.slice(0, 24)) console.warn(`[myparcel] MyParcel weigert de API-sleutel (fout ${(outcome.error.match(/40\d/) || [''])[0]}). Controleer MYPARCEL_API_KEY in .env en herstart. Orders blijven wachten.`);
        lastKeyWarning = outcome.error.slice(0, 24);
        break;
      }
      lastKeyWarning = '';
      if (outcome.skipped && quote.myParcelStatus === 'skipped' && quote.myParcelMessage === outcome.reason) continue;
      applyShipmentResult(quote, outcome);
      if (JSON.stringify(myParcelFields.map((key) => quote[key])) !== before) updates.set(quote.id, quote);
      results.push({ id: quote.id, ...outcome });
      if (outcome.shipmentId) console.log(`[myparcel] zending ${outcome.shipmentId} aangemaakt voor ${quote.id}`);
      if (outcome.error) console.warn(`[myparcel] ${quote.id}: ${outcome.error}`);
    }
    if (updates.size) {
      // Opnieuw inlezen en alleen de MyParcel-velden zetten, zodat een opslag in het beheer tussendoor niet verloren gaat.
      const latest = await readQuotes();
      for (const quote of latest) {
        const ours = updates.get(quote.id);
        if (!ours || quote.myParcelShipmentId) continue;
        for (const key of myParcelFields) { if (ours[key] === undefined) delete quote[key]; else quote[key] = ours[key]; }
        if (ours.myParcelShipmentId) quote.messages = [...(Array.isArray(quote.messages) ? quote.messages : []), ours.messages[ours.messages.length - 1]];
      }
      await writeQuotes(latest);
    }
    return { skipped: false, results };
  } finally {
    autoRunning = false;
  }
}

export function startMyParcelAuto() {
  if (!autoShipmentsOn()) return;
  const minutes = Math.max(1, Number(process.env.MYPARCEL_AUTO_MINUTES || 2) || 2);
  const run = () => createMissingMyParcelLabels().catch((error) => console.warn('[myparcel] automatisch aanmaken mislukt:', error.message));
  setTimeout(run, 30_000).unref?.();
  setInterval(run, minutes * 60_000).unref?.();
}

function quoteLines(quote = {}) { return Array.isArray(quote.quoteLines) ? quote.quoteLines : []; }
// Geschatte printuren uit de offerteregels (als er geen vaste waarde bij de order staat).
export function estimatedPrintHours(quote = {}) { const explicit = money(quote.estimatedPrintHours || quote.printHours || 0); if (explicit > 0) return explicit; const line = quoteLines(quote).find((item) => /print\s*-?\s*uren|printuren|print uur|printtijd/i.test(`${item.label || ''} ${item.description || ''}`)); if (line) { const qty = money(line.qty || 0); if (qty > 0) return qty; const unit = money(line.unit || 0); const total = money(line.total || 0); if (unit > 0 && total > 0) return total / unit; } return 1; }

function findUrl(value) {
  if (!value || typeof value !== 'object') return '';
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && /url|link|checkout/i.test(key) && /^https:\/\//.test(item)) return item;
    const nested = findUrl(item);
    if (nested) return nested;
  }
  return '';
}
export function registerMyParcelRoutes(app) {
  app.use('/api/mollie/webhook', (req, res, next) => { res.on('finish', () => { createMissingMyParcelLabels().catch((error) => console.warn('MyParcel automatische labels mislukt:', error.message)); }); next(); });
  app.post('/admin/quotes/:id/myparcel', requireAdminRole, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (!quote) return res.status(404).send('Order niet gevonden');
    let outcome;
    try { outcome = await createMyParcelShipmentForQuote(quote); } catch (error) { outcome = { error: error.message }; }
    applyShipmentResult(quote, outcome);
    if (outcome.error) quote.myParcelAttempts = 0; // handmatig geprobeerd: automatisch mag het daarna weer opnieuw
    await writeQuotes(quotes);
    if (outcome.shipmentId) import('../producers/producermail.js').then(({ notifyLabelsReady }) => notifyLabelsReady([quote])).catch((error) => console.warn('[producent-mail] labelmail niet verstuurd:', error.message));
    res.redirect(`/admin/quotes/${encodeURIComponent(quote.id)}?saved=1`);
  });
  // Labels printen, downloaden en mailen staat in labels.js.
  startMyParcelAuto();
}
