import { readFile, writeFile, unlink, mkdir, readdir, copyFile, stat } from 'node:fs/promises';
import { validPackageId } from './packages.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { sendPersonalQuoteMail } from './autoquote.js';
import { carriers } from './carriers.js';
import { sessionUser, isAdmin, fillTrackingFromMyParcel } from './myparcel.js';
import { readClaims, applyClaims, setClaim, releaseClaim } from './claims.js';
import { notifyProducerAssigned, notifyProducerReleased } from './producermail.js';
import { readQuotesFile, writeQuotesFile } from './quotesfile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const uploadDir = path.resolve(appRoot, process.env.UPLOAD_DIR || 'uploads/quotes');
const quotesFilePath = path.join(dataDir, 'quotes.json');
// Vangnet: elke nieuwe aanvraag/order staat ook los in data/quote-inbox/. Overschrijft een ander onderdeel quotes.json
// met een oudere lijst (bijv. een opslag in het beheer die tegelijk liep), dan zet readQuotes hem vanzelf terug.
const inboxDir = path.join(dataDir, 'quote-inbox');
const inboxKeepDays = 7;
const baseUrl = process.env.APP_BASE_URL || 'https://app.pr3nt.nl';
export const archiveRetentionDays = Number(process.env.QUOTE_ARCHIVE_RETENTION_DAYS || 30);

const statuses = [
  ['received', 'Order ontvangen'],
  ['creating_quote', 'Offerte wordt aangemaakt'],
  ['quote_sent', 'Offerte verstuurd'],
  ['accepted', 'Offerte akkoord'],
  ['paid', 'Betaling voltooid'],
  ['print_queue', 'Print in queue'],
  ['ready_to_ship', 'Klaar voor verzending'],
  ['shipped', 'Verzonden'],
  ['delivered', 'Geleverd'],
];

function clean(value = '', max = 3000) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, max);
}

function money(value) {
  const number = Number(String(value || '0').replace(',', '.'));
  return Number.isFinite(number) ? number : 0;
}

function fmt(value) {
  return money(value).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function normalizeQuoteLines(body) {
  const labels = Array.isArray(body.lineLabel) ? body.lineLabel : body.lineLabel ? [body.lineLabel] : [];
  const qtys = Array.isArray(body.lineQty) ? body.lineQty : body.lineQty ? [body.lineQty] : [];
  const units = Array.isArray(body.lineUnit) ? body.lineUnit : body.lineUnit ? [body.lineUnit] : [];
  const descriptions = Array.isArray(body.lineDescription) ? body.lineDescription : body.lineDescription ? [body.lineDescription] : [];
  return labels.map((label, index) => ({
    label: clean(label, 140),
    description: clean(descriptions[index] || '', 300),
    qty: clean(qtys[index] || '1', 30) || '1',
    unit: clean(units[index] || '0', 30) || '0',
  })).filter((line) => line.label || line.description || money(line.unit) > 0);
}

function quoteLines(quote) {
  if (Array.isArray(quote.quoteLines) && quote.quoteLines.length) return quote.quoteLines;
  if (quote.quoteAmount) return [{ label: 'Offertebedrag', description: '', qty: '1', unit: quote.quoteAmount }];
  return [];
}

export function quoteTotal(quote) {
  return quoteLines(quote).reduce((sum, line) => sum + money(line.qty || 1) * money(line.unit || 0), 0);
}

export function ensurePortalToken(quote) {
  if (!quote.portalToken) quote.portalToken = randomUUID();
  return quote.portalToken;
}

export function portalUrl(quote) {
  return `${baseUrl}/portal/${encodeURIComponent(ensurePortalToken(quote))}`;
}

export function applyAutomaticStatus(quote) {
  if (quote.archivedAt || ['print_queue', 'ready_to_ship', 'shipped', 'delivered'].includes(quote.status)) return;
  if (quote.trackingCode) return void (quote.status = 'shipped');
  if (quote.paidAt || quote.status === 'paid') return void (quote.status = 'paid');
  if (quote.acceptedAt || quote.status === 'accepted') return void (quote.status = 'accepted');
  if (quoteTotal(quote) > 0) return void (quote.status = 'quote_sent');
  quote.status = quote.status || 'received';
}

export function archiveDeleteDate(archivedAt = new Date().toISOString()) {
  const date = new Date(archivedAt);
  date.setDate(date.getDate() + archiveRetentionDays);
  return date.toISOString();
}

function quoteStoredFileNames(quote) {
  const names = new Set();
  if (quote.fileStoredName) names.add(quote.fileStoredName);
  if (Array.isArray(quote.files)) {
    quote.files.forEach((file) => {
      if (file?.storedName) names.add(file.storedName);
    });
  }
  return [...names].filter(Boolean);
}

async function deleteQuoteFiles(quote) {
  await Promise.all(quoteStoredFileNames(quote).map((fileName) => unlink(path.join(uploadDir, fileName)).catch(() => {})));
}

const inboxFile = (id) => path.join(inboxDir, `${String(id).replace(/[^a-zA-Z0-9_-]/g, '-')}.json`);

export async function saveQuoteToInbox(quote) {
  if (!quote?.id) return;
  await mkdir(inboxDir, { recursive: true });
  await writeFile(inboxFile(quote.id), JSON.stringify(quote));
}

const inboxName = (id) => path.basename(inboxFile(id));
let inboxCleanedAt = 0;

/** Zet aanvragen terug die wel in de inbox staan maar uit quotes.json zijn verdwenen. Geeft true als er iets veranderde.
 *  Draait bij elke readQuotes, dus zuinig: een inboxbestand van een order die al in quotes.json staat wordt niet gelezen,
 *  en het opruimen van oude inboxbestanden gebeurt hooguit één keer per uur. */
async function restoreFromInbox(quotes) {
  let names = [];
  try { names = (await readdir(inboxDir)).filter((name) => name.endsWith('.json')); } catch { return false; }
  const known = new Set(quotes.map((quote) => inboxName(quote.id)));
  const byId = new Map(quotes.map((quote) => [quote.id, quote]));
  const cleanUp = Date.now() - inboxCleanedAt > 3600_000;
  if (cleanUp) inboxCleanedAt = Date.now();
  const old = Date.now() - inboxKeepDays * 24 * 3600_000;
  let restored = false;
  for (const name of names) {
    const file = path.join(inboxDir, name);
    if (known.has(name)) {
      // Staat veilig in quotes.json en is al een week oud: de inbox hoeft hem niet meer te bewaren.
      if (cleanUp) await stat(file).then((info) => (info.mtimeMs < old ? unlink(file) : null)).catch(() => {});
      continue;
    }
    let quote;
    try { quote = JSON.parse(await readFile(file, 'utf8')); } catch { continue; }
    if (!quote?.id || byId.has(quote.id)) continue;
    quotes.unshift(quote);
    byId.set(quote.id, quote);
    restored = true;
    console.warn(`[orders] ${quote.id} ontbrak in quotes.json en is teruggezet uit de inbox.`);
  }
  return restored;
}

async function purgeExpiredArchives(quotes) {
  const now = Date.now();
  const keep = [];
  let changed = false;
  for (const quote of quotes) {
    if (quote.archivedAt && new Date(quote.deleteAfter || archiveDeleteDate(quote.archivedAt)).getTime() <= now) {
      await deleteQuoteFiles(quote);
      await unlink(inboxFile(quote.id)).catch(() => {});
      changed = true;
    } else {
      keep.push(quote);
    }
  }
  return { quotes: keep, changed };
}

// Elk uur een kopie van quotes.json in data/backups/, 14 dagen bewaard. Zo is er altijd een recente versie om terug te zetten.
const backupDir = path.join(dataDir, 'backups');
const backupKeepDays = 14;

async function backupQuotesFile() {
  try {
    const info = await stat(quotesFilePath);
    if (!info.size) return;
    const stamp = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, '');
    const target = path.join(backupDir, `quotes-${stamp}.json`);
    try { await stat(target); return; } catch { /* nog geen kopie dit uur */ }
    await mkdir(backupDir, { recursive: true });
    // Alleen een leesbaar bestand bewaren; een kapotte kopie heeft niemand iets aan.
    JSON.parse(await readFile(quotesFilePath, 'utf8'));
    await copyFile(quotesFilePath, target);
    const old = Date.now() - backupKeepDays * 24 * 3600_000;
    for (const name of await readdir(backupDir)) {
      const file = path.join(backupDir, name);
      if (name.startsWith('quotes-') && (await stat(file)).mtimeMs < old) await unlink(file).catch(() => {});
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[orders] backup van quotes.json mislukt:', error.message);
  }
}

export async function readQuotes() {
  const quotes = await readQuotesFile();
  const purged = await purgeExpiredArchives(quotes);
  const restored = await restoreFromInbox(purged.quotes);
  if (purged.changed || restored) await writeQuotes(purged.quotes);
  // Een geaccepteerde order blijft van zijn producent, ook als een ander onderdeel quotes.json met oude gegevens overschreef.
  applyClaims(purged.quotes, await readClaims());
  return purged.quotes;
}

// Eerst naar een tijdelijk bestand, dan in één keer omwisselen. Een herstart of volle schijf halverwege laat zo het oude bestand heel.
export async function writeQuotes(quotes) {
  if (!Array.isArray(quotes)) throw new Error('writeQuotes verwacht een lijst.');
  await backupQuotesFile();
  await writeQuotesFile(quotes);
}

async function notifyCustomerQuoteSent(quote) {
  if (!quote.email || quote.quoteSentAt || quoteTotal(quote) <= 0 || quote.archivedAt) return;
  // Een gewone, persoonlijke mail met de prijsopbouw en de betaallink (zie autoquote.js), geen opgemaakte nieuwsbrief.
  await sendPersonalQuoteMail(quote);
  quote.quoteSentAt = new Date().toISOString();
  quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
  quote.messages.push({ from: 'pr3nt', text: 'De offerte is verstuurd naar je e-mailadres.', createdAt: quote.quoteSentAt });
}

export function requireAdmin(req, res, next) {
  const adminKey = process.env.ADMIN_KEY || '';
  const key = String(req.query.key || req.get('x-admin-key') || req.cookies?.pr3nt_admin_key || '');
  if (adminKey && key.length === adminKey.length && timingSafeEqual(Buffer.from(key), Buffer.from(adminKey))) {
    res.cookie?.('pr3nt_admin_key', adminKey, { httpOnly: true, sameSite: 'lax', secure: true, maxAge: 1000 * 60 * 60 * 12 });
    return next();
  }
  if (isAdmin(sessionUser(req))) return next();
  // Zonder ADMIN_KEY staat het beheer alleen open bij lokaal testen, nooit op de server
  if (!adminKey && process.env.NODE_ENV !== 'production') return next();
  return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl || '/admin')}`);
}

export function registerAdminRoutes(app) {
  app.post('/admin/quotes/:id/delete', requireAdmin, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const now = new Date().toISOString();
    quote.archivedAt = now;
    quote.deleteAfter = archiveDeleteDate(now);
    quote.previousStatus = quote.status;
    quote.status = 'archived';
    // Bewaar de oude portallink: bij terugzetten uit het archief werkt de link van de klant dan weer.
    if (quote.portalToken && !String(quote.portalToken).startsWith('archived-')) quote.previousPortalToken = quote.portalToken;
    quote.portalToken = `archived-${randomUUID()}`;
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    quote.messages.push({ from: 'pr3nt', text: 'Aanvraag is verwijderd en 30 dagen gearchiveerd.', createdAt: now });
    await writeQuotes(quotes);
    res.redirect('/admin?deleted=1');
  });

  app.post('/admin/quotes/:id', requireAdmin, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    ensurePortalToken(quote);
    quote.name = clean(req.body.name, 200);
    quote.email = clean(req.body.email, 200);
    quote.phone = clean(req.body.phone, 80);
    quote.customerId = clean(req.body.customerId, 200);
    quote.material = clean(req.body.material, 50);
    quote.color = clean(req.body.color, 120);
    quote.rush = req.body.rush === 'Ja' ? 'Ja' : 'Nee';
    // Alleen een status die je echt hebt gekozen telt: een formulier dat al even openstond, zet een nieuwere status niet terug.
    const statusChosen = typeof req.body.statusWas !== 'string' || req.body.status !== req.body.statusWas;
    if (statusChosen) quote.status = statuses.some(([value]) => value === req.body.status) ? req.body.status : quote.status;
    // Datum vastleggen als de admin zelf op klaar of verzonden zet: daar rekenen vergoeding en statistieken van de producent mee.
    if (statusChosen && quote.status === 'ready_to_ship' && !quote.readyAt) quote.readyAt = new Date().toISOString();
    if (statusChosen && ['shipped', 'delivered'].includes(quote.status) && !quote.shippedAt) quote.shippedAt = new Date().toISOString();
    quote.note = clean(req.body.note, 3000);
    quote.quoteLines = normalizeQuoteLines(req.body);
    const packageSize = validPackageId(req.body.packageSize);
    if (packageSize) quote.packageSize = packageSize;
    quote.quoteAmount = fmt(quoteTotal(quote));
    quote.paymentUrl = clean(req.body.paymentUrl, 1000);
    quote.trackingCode = clean(req.body.trackingCode, 200);
    if (carriers.some((carrier) => carrier.id === req.body.trackingCarrier)) quote.trackingCarrier = req.body.trackingCarrier;
    quote.internalNote = clean(req.body.internalNote, 3000);
    const newMessage = clean(req.body.newMessage, 2000);
    if (newMessage) {
      quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
      quote.messages.push({ from: 'pr3nt', text: newMessage, createdAt: new Date().toISOString(), manual: true });
    }
    let producerChange = null;
    if (typeof req.body.producer === 'string') {
      const producer = clean(req.body.producer, 80).toLowerCase();
      const before = String(quote.producer || '');
      // Stond de keuze nog op wat er bij het openen stond, dan heb je niks gewijzigd. Zo maakt een oud formulier
      // een order die net door een producent is geaccepteerd niet opnieuw vrij (anders krijg je dubbele orders).
      const untouched = typeof req.body.producerWas === 'string' && producer === clean(req.body.producerWas, 80).toLowerCase();
      if (!untouched && producer !== before) {
        const now = new Date().toISOString();
        if (producer) { quote.producer = producer; quote.producerAcceptedAt = now; delete quote.producerFee; if (quote.status === 'paid') quote.status = 'print_queue'; await setClaim(quote.id, { producer, at: now, by: 'admin' }); }
        else { delete quote.producer; delete quote.producerAcceptedAt; delete quote.producerFee; quote.producerReleasedAt = now; if (quote.status === 'print_queue') quote.status = 'paid'; await releaseClaim(quote.id); }
        producerChange = { before, after: producer };
      }
    }
    fillTrackingFromMyParcel(quote);
    applyAutomaticStatus(quote);
    if (quote.status === 'quote_sent') await notifyCustomerQuoteSent(quote);
    quote.updatedAt = new Date().toISOString();
    await writeQuotes(quotes);
    if (producerChange) {
      if (producerChange.before) notifyProducerReleased(producerChange.before, quote).catch((error) => console.warn('[producent] mail niet verstuurd:', error.message));
      if (producerChange.after) notifyProducerAssigned(producerChange.after, quote).catch((error) => console.warn('[producent] mail niet verstuurd:', error.message));
    }
    res.redirect(`/admin/quotes/${encodeURIComponent(quote.id)}?saved=1`);
  });
}
