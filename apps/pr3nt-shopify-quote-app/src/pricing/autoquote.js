// Automatische offerte: na een aanvraag rekent de app per model filament en printuren uit (PrusaSlicer, anders een
// schatting), kiest de pakketmaat en zet de offerteregels klaar. De offertemail is een gewone, persoonlijke mail.
// Automatisch versturen staat uit tot het bij Offerteberekening wordt aangezet; dan blijft het een concept dat je bij
// de order controleert en met Opslaan verstuurt.
import { readFile, stat, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { parseMesh, meshStats, estimateFromStats, meshExtensions, read3mfParts, toBinaryStl } from './meshinfo.js';
import { sliceModel, modelInfo, slicerPath, slicerExtensions } from './slicer.js';
import { packageOptions, shippingLineFor, validPackageId, isShippingLine } from '../shipping/packages.js';
import { fileVersions } from '../orders/orderfiles.js';
import { money, fmt, quoteLines, quoteSubtotalExVat, quoteTotalInclVat } from './vat.js';
import { mailFrom, transactionalMailOptions } from '../mailutils.js';
import { withPrintDefaults } from '../orders/printoptions.js';
import { dataDir, uploadDir } from '../paths.js';
import { writeJsonFile } from '../data/jsonfile.js';

const settingsFile = path.join(dataDir, 'autoquote.json');
const baseUrl = process.env.APP_BASE_URL || 'https://app.pr3nt.nl';

// ---------- Instellingen ----------

export const defaultIntro = `Bedankt voor je offerte-aanvraag en interesse in Pr3nt.nl.

Ik heb je {bestanden} bekeken. {Ze zijn} goed aangeleverd en kunnen goed gesliced worden, top!

We printen het in {materiaal} {kleur}, de levertijd is gemiddeld {levertijd} dagen.`;

export const autoQuoteDefaults = {
  autoSend: true,
  gramPrice: '0,12',
  hourPrice: '0,35',
  processing: '7,50',
  smallBelow: '15,00',
  smallProcessing: '4,95',
  bulkFromGrams: '500',
  bulkDiscount: '0,04',
  minMargin: '0',
  minMarginPct: '40',
  packing: '3,50',
  startMinutes: '5',
  gramFactor: '1,5',
  hourFactor: '2',
  leadDays: '5',
  signature: 'Jan-Paul van der Zouwen',
  intro: defaultIntro,
};

export async function readAutoQuoteSettings() {
  try {
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'));
    // Jan-Paul wil dat de klant meteen een prijs krijgt: standaard aan. Alleen een keuze die op de instellingenpagina is
    // opgeslagen (autoSendChosen) zet het uit.
    return { ...autoQuoteDefaults, ...saved, autoSend: saved.autoSendChosen ? saved.autoSend === true : true };
  } catch {
    return { ...autoQuoteDefaults };
  }
}

async function writeAutoQuoteSettings(settings) {
  await writeJsonFile(settingsFile, settings);
}

// Printopties van de klant (zie printoptions.js); wat de klant niet koos is de pr3nt-standaard.
export function printOptionsOf(quote = {}) {
  const { layerHeight, infill, walls, supports } = withPrintDefaults(quote);
  return { layerHeight: Number(layerHeight) || 0.2, infill: Number(infill ?? 15), walls: Number(walls) || 2, supports: ['auto', 'ja', 'nee'].includes(supports) ? supports : 'auto', material: quote.material || 'PLA' };
}

// ---------- Rekenen ----------

const round = (value, step) => Math.ceil(value / step - 1e-9) * step;
const nl = (value, decimals = 2) => Number(value).toLocaleString('nl-NL', { minimumFractionDigits: 0, maximumFractionDigits: decimals });
const cleanName = (name = '') => String(name).replace(/\.(stl|obj|3mf|step|stp)$/i, '').replace(/[_-]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase()) || 'Model';

function quantityOf(file = {}, quote = {}) {
  const qty = Math.floor(Number(file.quantity || file.qty || quote.quantity || 1));
  return qty > 0 && qty < 10000 ? qty : 1;
}

async function analyseFile(file, options) {
  const ext = String(file.extension || path.extname(file.storedName || file.originalName || '')).toLowerCase();
  const filePath = path.join(uploadDir, file.storedName || '');
  const result = { name: file.originalName || file.storedName || 'Model', ext };
  if (!slicerExtensions.includes(ext)) return { ...result, error: `${ext || 'Dit bestand'} kan niet automatisch worden berekend.` };
  try {
    await stat(filePath);
  } catch {
    return { ...result, error: 'Het bestand staat niet (meer) op de server.' };
  }
  let stats = null;
  let tris = null;
  let parts = 1;
  if (meshExtensions.includes(ext)) {
    try {
      const buffer = await readFile(filePath);
      if (ext === '.3mf') {
        // Elk onderdeel apart (ook verdeeld over meerdere platen); de maat is die van het grootste onderdeel.
        const list = read3mfParts(buffer);
        parts = list.length;
        tris = parseMesh(buffer, ext);
        stats = meshStats(tris);
        const sizes = list.map((part) => meshStats(part).size);
        stats.size = sizes.reduce((big, size) => (size[0] * size[1] * size[2] > big[0] * big[1] * big[2] ? size : big), sizes[0]);
      } else {
        stats = meshStats(parseMesh(buffer, ext));
      }
    } catch (error) { result.warning = error.message; }
  }
  if (stats) result.size = stats.size;
  if (parts > 1) result.parts = parts;
  let sliced = null;
  try {
    sliced = await sliceModel(filePath, options);
  } catch (error) {
    result.warning = `Slicer: ${String(error.message || error).slice(0, 200)}`;
  }
  // PrusaSlicer opent geen 3MF-projecten uit Bambu Studio (meshes in 3D/Objects). Dan de onderdelen als STL slicen.
  if (!sliced && tris && ext === '.3mf') {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pr3nt-3mf-'));
    try {
      const stl = path.join(dir, 'model.stl');
      await writeFile(stl, toBinaryStl(tris));
      sliced = await sliceModel(stl, options);
      if (sliced) delete result.warning;
    } catch { /* dan de schatting */ } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (sliced) {
    if (!result.size) result.size = (await modelInfo(filePath).catch(() => null))?.size;
    return { ...result, ...sliced };
  }
  if (!stats) return { ...result, error: result.warning || 'Dit model kon niet worden gelezen.' };
  return { ...result, ...estimateFromStats(stats, options) };
}

// Past het model (met wat speling voor verpakking) in een doos van deze maten?
function fits(size, box, margin) {
  const part = [...size].map((value) => value + margin).sort((a, b) => b - a);
  const room = [...box].sort((a, b) => b - a);
  return part.every((value, i) => value <= room[i]);
}

// Binnenmaten in mm. Brievenbus: PostNL 38 × 26,5 × 3,2 cm. Een klein pakket is een doos tot ongeveer 35 × 25 × 15 cm.
const boxes = {
  mailbox: { dims: [380, 265, 32], margin: 4, grams: 1800 },
  small: { dims: [350, 250, 150], margin: 15, grams: 1800 },
};

export function choosePackage(files = []) {
  const ok = files.filter((file) => Array.isArray(file.size) && file.size.every((value) => value > 0));
  if (!ok.length || ok.length < files.length) return { id: '', reason: 'Niet alle maten zijn bekend' };
  const grams = ok.reduce((sum, file) => sum + (file.gramsEach || 0) * (file.qty || 1), 0);
  const volume = ok.reduce((sum, file) => sum + file.size.reduce((a, b) => a * b, 1) * (file.qty || 1), 0);
  for (const id of ['mailbox', 'small']) {
    const box = boxes[id];
    const room = box.dims.reduce((a, b) => a * b, 1);
    if (ok.every((file) => fits(file.size, box.dims, box.margin)) && volume <= room * 0.5 && grams <= box.grams) {
      return { id, reason: id === 'mailbox' ? 'Past door de brievenbus' : 'Past in een kleine doos' };
    }
  }
  return { id: 'large', reason: 'Te groot of te zwaar voor een kleine doos' };
}

export async function calculateAutoQuote(quote, settings = {}, shopSettings = {}) {
  const options = printOptionsOf(quote);
  const files = fileVersions(quote).current.map((item) => item.file);
  const results = [];
  for (const file of files) {
    const result = await analyseFile(file, options);
    result.qty = quantityOf(file, quote);
    if (!result.error) {
      // Bewust ruim rekenen: de slicer is optimistisch (Bambu-snelheden, geen misprints of nabewerking).
      result.slicerGrams = Math.round(result.grams * 10) / 10;
      result.slicerHours = Math.round((result.minutes / 60) * 100) / 100;
      result.gramsEach = Math.max(1, Math.ceil(result.grams * (money(settings.gramFactor) || 1)));
      result.hoursEach = (result.minutes / 60) * (money(settings.hourFactor) || 1);
      if (result.size && result.size.some((value) => value > 256)) result.warning = 'Groter dan het printbed (25,6 cm): moet in delen of geschaald.';
      if (result.size && Math.max(...result.size) < 3) result.warning = 'Erg klein (onder 3 mm): misschien in de verkeerde eenheid getekend.';
    }
    results.push(result);
  }
  const good = results.filter((item) => !item.error);
  const startHours = (money(settings.startMinutes) || 0) / 60;
  const lines = [];
  // Bulkkorting: vanaf een flinke hoeveelheid filament gaat er korting per gram af, anders wordt het onnodig duur.
  const orderGrams = good.reduce((sum, item) => sum + item.gramsEach * item.qty, 0);
  const basePrice = money(settings.gramPrice || autoQuoteDefaults.gramPrice);
  const bulk = money(settings.bulkFromGrams) > 0 && orderGrams >= money(settings.bulkFromGrams) && money(settings.bulkDiscount) > 0;
  const gramPrice = bulk ? fmt(Math.max(0.01, basePrice - money(settings.bulkDiscount))) : fmt(basePrice);
  for (const [index, item] of good.entries()) {
    const label = `${cleanName(item.name)}${item.qty > 1 ? ` · ${item.qty} stuks` : ''}`;
    const grams = item.gramsEach * item.qty;
    // Opstarten (kalibreren, opwarmen) één keer per order, bij het eerste model.
    const hours = Math.max(0.05, round(item.hoursEach * item.qty + (index === 0 ? startHours : 0), 0.05));
    lines.push({ label: 'Filament', description: label, qty: String(grams), unit: gramPrice });
    lines.push({ label: 'Print-uren', description: label, qty: nl(hours), unit: settings.hourPrice || autoQuoteDefaults.hourPrice });
  }
  if (good.length) {
    // Kleine order: lagere verwerkingskosten, anders gaan zulke orders vaak niet door.
    const printPart = lines.reduce((sum, line) => sum + money(line.qty) * money(line.unit), 0);
    const small = money(settings.smallBelow) > 0 && printPart < money(settings.smallBelow);
    lines.push({ label: 'Verwerkingskosten', description: '', qty: '1', unit: small ? (settings.smallProcessing || autoQuoteDefaults.smallProcessing) : (settings.processing || autoQuoteDefaults.processing) });
    lines.push({ label: 'Verpakkingskosten', description: '', qty: '1', unit: settings.packing || autoQuoteDefaults.packing });
  }
  const pkg = choosePackage(good);
  const pickup = /afhal|ophal|pickup/i.test(String(quote.shipping?.method || quote.shippingMethod || quote.delivery || ''));
  const packageSize = pickup ? 'pickup' : validPackageId(pkg.id) || '';
  if (good.length && packageSize && packageSize !== 'pickup') {
    const size = packageOptions(shopSettings).find((item) => item.id === packageSize);
    if (size) lines.push(shippingLineFor(size));
  }
  // Wat er voor Pr3nt overblijft (excl. btw): het totaal min de verzendregel en de vergoeding voor de producent.
  // Is dat minder dan de minimale marge, dan gaan de verwerkingskosten omhoog tot de marge er wel is.
  let margin = null;
  if (good.length) {
    const { calculateProductionPrice } = await import('./productionpricing.js');
    const { shipFee } = await import('../producers/producers.js');
    const sum = (list) => list.reduce((total, line) => total + money(line.qty || 1) * money(line.unit || 0), 0);
    const producerOf = () => calculateProductionPrice({ quoteLines: lines.filter((line) => !isShippingLine(line)), autoQuote: { files: results } }).amount + (lines.some(isShippingLine) ? shipFee() : 0);
    const left = () => sum(lines) - sum(lines.filter(isShippingLine)) - producerOf();
    const processing = lines.find((line) => line.label === 'Verwerkingskosten');
    // Minimaal een vast bedrag, en minimaal een percentage van de totaalprijs excl. btw (wat erbij komt telt ook mee).
    const minimum = money(settings.minMargin);
    const share = Math.min(0.9, Math.max(0, money(settings.minMarginPct) / 100));
    const needed = Math.max(minimum - left(), share > 0 ? (share * sum(lines) - left()) / (1 - share) : 0);
    if (processing && needed > 0) processing.unit = fmt(Math.ceil((money(processing.unit) + needed) * 2 - 1e-9) / 2);
    margin = { producer: Math.round(producerOf() * 100) / 100, pr3nt: Math.round(left() * 100) / 100 };
  }
  const total = { grams: good.reduce((sum, item) => sum + item.gramsEach * item.qty, 0), hours: Math.round(good.reduce((sum, item) => sum + item.hoursEach * item.qty, 0) * 100) / 100 };
  return {
    at: new Date().toISOString(),
    options,
    slicer: Boolean(await slicerPath()),
    files: results.map(({ grams, minutes, ...rest }) => ({ ...rest, size: rest.size ? rest.size.map((value) => Math.round(value * 10) / 10) : undefined, hoursEach: rest.hoursEach ? Math.round(rest.hoursEach * 100) / 100 : undefined })),
    lines,
    packageSize,
    margin,
    packageReason: pickup ? 'Klant haalt af' : pkg.reason,
    total,
    // Alleen compleet als elk model te berekenen was; anders altijd eerst zelf kijken.
    complete: results.length > 0 && good.length === results.length && !results.some((item) => item.warning && /printbed|eenheid/.test(item.warning)),
  };
}

// ---------- De persoonlijke offertemail ----------

function firstName(quote = {}) {
  const name = String(quote.name || '').trim();
  if (!name || name.includes('@')) return '';
  return name.split(/\s+/)[0];
}

function closing(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('nl-NL', { timeZone: 'Europe/Amsterdam', hour: 'numeric', hour12: false }).format(date));
  if (hour >= 18 || hour < 5) return 'Nog een prettige avond!';
  if (hour >= 12) return 'Nog een fijne middag!';
  return 'Nog een fijne dag!';
}

export function fillIntro(text, quote = {}, settings = {}) {
  const color = String(quote.color || '').trim();
  const single = fileVersions(quote).current.length <= 1;
  return String(text || '')
    .replaceAll('{materiaal}', quote.material || 'PLA')
    .replaceAll('{kleur}', /overleg/i.test(color) ? '' : color)
    .replaceAll('{levertijd}', settings.leadDays || autoQuoteDefaults.leadDays)
    .replaceAll('{naam}', firstName(quote))
    .replaceAll('{bestanden}', single ? 'bestand' : 'bestanden')
    .replaceAll('{Ze zijn}', single ? 'Het is' : 'Ze zijn')
    .replace(/ +,/g, ',')
    .replace(/ {2,}/g, ' ');
}

function priceText(line) {
  return fmt(money(line.qty || 1) * money(line.unit || 0));
}

// Het prijsdeel van de mail, opgebouwd uit de offerteregels zoals ze nu zijn opgeslagen.
export function priceBreakdown(quote) {
  const lines = quoteLines(quote);
  const blocks = [];
  const used = new Set();
  const isFilament = (line) => /fil+ament/i.test(line.label || '');
  const isHours = (line) => /print.?ur/i.test(line.label || '');
  const groups = new Map();
  lines.forEach((line, index) => {
    if (!isFilament(line) && !isHours(line)) return;
    const key = String(line.description || '').trim();
    if (!groups.has(key)) groups.set(key, {});
    groups.get(key)[isFilament(line) ? 'filament' : 'hours'] = line;
    used.add(index);
  });
  for (const [description, group] of groups) {
    const count = Number((description.match(/(\d+)\s*stuks/) || [])[1]) || 1;
    const title = description.replace(/\s*·?\s*\d+\s*stuks/, '').trim();
    const rows = [];
    if (title) rows.push(title);
    if (group.filament) rows.push(`${nl(money(group.filament.qty) / count, 1)} gram filament à € ${fmt(group.filament.unit)} per gram;`);
    if (group.hours) rows.push(`${nl(money(group.hours.qty) / count)} print-uren à € ${fmt(group.hours.unit)} per uur;`);
    if (count > 1) rows.push(`Voor ${count} stuks kom je dan uit op: ${group.hours ? `${nl(money(group.hours.qty))} uur` : ''}${group.hours && group.filament ? ' en ' : ''}${group.filament ? `${nl(money(group.filament.qty), 0)} gram filament` : ''}`);
    blocks.push(rows.join('\n'));
  }
  const rest = lines.filter((_, index) => !used.has(index)).map((line) => {
    const label = String(line.label || 'Overig').trim();
    const tt = /track/i.test(line.description || '') ? ' incl. T&T' : '';
    const qty = money(line.qty || 1);
    const each = qty !== 1 ? ` (${nl(qty)} × € ${fmt(line.unit)})` : '';
    return `${label} ${/en$|kosten$/i.test(label) ? 'zijn' : 'is'} € ${priceText(line)}${each}${tt};`;
  });
  if (rest.length) rest[rest.length - 1] = rest[rest.length - 1].replace(/;$/, '.');
  if (rest.length) blocks.push(rest.join('\n'));
  return blocks.join('\n\n');
}

export function quoteMailText(quote, settings = {}, { now = new Date() } = {}) {
  const name = firstName(quote);
  const intro = fillIntro(quote.quoteMailIntro || settings.intro || defaultIntro, quote, settings).trim();
  const payUrl = `${baseUrl}/portal/${encodeURIComponent(quote.portalToken || quote.id)}/pay`;
  return [
    name ? `Hoi ${name},` : 'Hoi,',
    intro,
    'De prijs is opgebouwd uit de volgende onderdelen:',
    priceBreakdown(quote),
    `Totaal kom je dan uit op € ${fmt(quoteSubtotalExVat(quote))}, inclusief btw is dat € ${fmt(quoteTotalInclVat(quote))}.`,
    `Ik hoor graag of dit je vragen beantwoord heeft.\nWe kunnen starten met printen zodra er via deze link betaald is:\n${payUrl}`,
    closing(now),
    `Met creatieve groet,\n${settings.signature || autoQuoteDefaults.signature}\nPr3nt.nl`,
  ].filter(Boolean).join('\n\n');
}

const escapeHtml = (value = '') => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// Zo kaal mogelijk, zodat het eruitziet als een mail die je zelf typt.
export function quoteMailHtml(text) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${text.split('\n\n').map((block) => `<p style="margin:0 0 14px">${escapeHtml(block).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replaceAll('\n', '<br>')}</p>`).join('')}</div>`;
}

function transporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.transip.email',
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

function personalFrom(settings) {
  const from = mailFrom();
  const address = (from.match(/<([^>]+)>/) || [])[1] || from;
  const name = String(settings.signature || '').replace(/["<>]/g, '').trim();
  return name ? `"${name} | Pr3nt.nl" <${address}>` : from;
}

export async function sendPersonalQuoteMail(quote) {
  const settings = await readAutoQuoteSettings();
  const text = quoteMailText(quote, settings);
  await transporter().sendMail(transactionalMailOptions({
    from: personalFrom(settings),
    to: quote.email,
    replyTo: process.env.MAIL_TO || undefined,
    subject: 'Je offerte-aanvraag bij Pr3nt.nl',
    text,
    html: quoteMailHtml(text),
    entityRefId: `pr3nt-quote-${quote.id}`,
  }));
}

// ---------- Na een aanvraag: berekenen en (als het aanstaat) versturen ----------

let adminModule;
async function store() {
  adminModule = adminModule || await import('../orders/admin.js');
  return adminModule;
}

async function shopSettings() {
  const { readSettings } = await import('../accounts.js');
  return readSettings().catch(() => ({}));
}

// Eén berekening per order tegelijk: het formulier wacht erop en de achtergrondtaak mag hem niet dubbel doen (dubbele mail).
const running = new Map();
export function runAutoQuote(quoteId, options = {}) {
  if (running.has(quoteId)) return running.get(quoteId);
  const task = runAutoQuoteNow(quoteId, options).finally(() => running.delete(quoteId));
  running.set(quoteId, task);
  return task;
}

// Voor het aanvraagformulier: reken meteen, wacht hooguit even, en geef de prijs terug als die er is.
export async function priceForRequest(quoteId, { waitMs = 35_000 } = {}) {
  const timeout = new Promise((resolve) => setTimeout(() => resolve('later'), waitMs).unref?.());
  const result = await Promise.race([runAutoQuote(quoteId).catch((error) => { console.warn(`[offerte] direct berekenen ${quoteId} mislukt:`, error.message); return null; }), timeout]);
  if (result === 'later') return { status: 'later', message: 'We rekenen je prijs nog uit. Je krijgt hem binnen een paar minuten per mail.' };
  const { readQuotes } = await store();
  const quote = (await readQuotes()).find((item) => item.id === quoteId);
  if (!quote || !quote.quoteSentAt || !quoteLines(quote).length) {
    return { status: 'manual', message: 'We bekijken je bestand zelf en mailen je zo snel mogelijk een prijs.' };
  }
  return {
    status: 'ready',
    subtotalExVat: fmt(quoteSubtotalExVat(quote)),
    totalInclVat: fmt(quoteTotalInclVat(quote)),
    lines: quoteLines(quote).map((line) => ({ label: line.label, description: line.description, qty: line.qty, unit: line.unit, total: fmt(money(line.qty || 1) * money(line.unit || 0)) })),
    payUrl: `${baseUrl}/portal/${encodeURIComponent(quote.portalToken || quote.id)}/pay`,
    portalUrl: `${baseUrl}/portal/${encodeURIComponent(quote.portalToken || quote.id)}`,
    message: 'Je prijs staat klaar en is ook naar je gemaild.',
  };
}

async function runAutoQuoteNow(quoteId, { force = false } = {}) {
  const { readQuotes, writeQuotes } = await store();
  const before = (await readQuotes()).find((item) => item.id === quoteId);
  if (!before || before.archivedAt || before.source === 'webshop') return null;
  if (before.autoQuote && !force) return before.autoQuote;
  const settings = await readAutoQuoteSettings();
  const result = await calculateAutoQuote(before, settings, await shopSettings());
  // Opnieuw inlezen: het slicen duurt even en intussen kan er iets aan de order zijn veranderd.
  const quotes = await readQuotes();
  const quote = quotes.find((item) => item.id === quoteId);
  if (!quote) return null;
  quote.autoQuote = result;
  if (result.packageSize && !quote.packageSizeChosen && !quoteLines(quote).length) quote.packageSize = result.packageSize;
  const canSend = settings.autoSend && result.complete && result.lines.length && !quoteLines(quote).length && !quote.quoteSentAt
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(quote.email || '')) && !/overleg/i.test(String(quote.color || '')) && quote.status === 'received'
    // Alleen verse aanvragen gaan vanzelf de deur uit. Een teruggezette of oudere order (bijv. via 'Opnieuw berekenen') niet.
    && !quote.recovered && Date.now() - Date.parse(quote.createdAt || 0) < 3 * 86400000;
  if (canSend) {
    quote.quoteLines = result.lines;
    quote.quoteAmount = fmt(quoteSubtotalExVat(quote));
    quote.status = 'quote_sent';
    await sendPersonalQuoteMail(quote);
    quote.quoteSentAt = new Date().toISOString();
    quote.autoQuote.sentAutomatically = quote.quoteSentAt;
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    quote.messages.push({ from: 'pr3nt', text: 'De offerte is verstuurd naar je e-mailadres.', createdAt: quote.quoteSentAt });
  }
  quote.updatedAt = new Date().toISOString();
  await writeQuotes(quotes);
  return quote.autoQuote;
}

function afterQuoteRequest(app) {
  app.use('/api/quote', (req, res, next) => {
    if (req.method !== 'POST') return next();
    const json = res.json.bind(res);
    res.json = (body) => {
      if (body?.ok && body.quoteId) {
        const id = body.quoteId;
        setTimeout(() => runAutoQuote(id).catch((error) => console.warn(`[offerte] automatisch berekenen ${id} mislukt:`, error.message)), 1500);
      }
      return json(body);
    };
    next();
  });
}

// ---------- Beheer ----------

function settingsForm(settings, { saved = false, slicer = '' } = {}) {
  const field = (name, label, hint = '') => `<label class="field"><span>${label}</span><input name="${name}" value="${escapeHtml(settings[name])}" inputmode="decimal">${hint ? `<small class="muted">${hint}</small>` : ''}</label>`;
  return `${saved ? '<div class="notice">Opgeslagen.</div>' : ''}
<div class="detail-layout"><div class="stack">
<section class="panel"><div class="panel-head"><h2>Prijzen</h2></div><div class="panel-body">
${field('gramPrice', 'Filament per gram (excl. btw)')}${field('hourPrice', 'Per print-uur (excl. btw)')}${field('processing', 'Verwerkingskosten')}${field('smallProcessing', 'Verwerkingskosten bij een kleine order')}${field('smallBelow', 'Kleine order: filament + printuren onder (€)')}${field('minMarginPct', 'Minimaal voor Pr3nt (% van de prijs excl. btw)', 'Wat er na verzending en de producentvergoeding over moet blijven. Is het minder, dan gaan de verwerkingskosten omhoog.')}${field('minMargin', 'En minimaal per order (€, excl. btw)', 'Laat op 0 staan als het percentage genoeg is.')}${field('bulkFromGrams', 'Bulkkorting vanaf (gram)')}${field('bulkDiscount', 'Bulkkorting per gram (€)', 'Gaat van de gramprijs af, voor de hele order.')}${field('packing', 'Verpakkingskosten')}${field('gramFactor', 'Marge op filament (keer)', 'Bijv. 1,5 = 50% meer gram dan de slicer zegt.')}${field('hourFactor', 'Marge op printuren (keer)', 'Bijv. 2 = twee keer de slicertijd.')}${field('startMinutes', 'Opstarttijd per order (minuten)', 'Kalibreren en opwarmen, komt één keer bij de printuren.')}${field('leadDays', 'Levertijd in dagen')}
</div></section>
<section class="panel"><div class="panel-head"><h2>Mail</h2></div><div class="panel-body">
<label class="field"><span>Standaardtekst boven de prijs</span><textarea name="intro" rows="7" data-autosize>${escapeHtml(settings.intro)}</textarea><small class="muted">{materiaal}, {kleur}, {levertijd}, {bestanden} en {Ze zijn} worden ingevuld. Per order kun je de tekst nog aanpassen.</small></label>
${field('signature', 'Ondertekening')}
</div></section>
</div><div class="stack">
<section class="panel"><div class="panel-head"><h2>Versturen</h2></div><div class="panel-body">
<label class="check"><input type="checkbox" name="autoSend" value="1" ${settings.autoSend ? 'checked' : ''}> Offerte meteen naar de klant mailen</label>
<p class="muted small">De klant ziet de prijs dan meteen na het insturen en krijgt hem per mail. Alleen als elk model te berekenen was en de klant een kleur koos. Anders, of als dit uit staat, staat de berekening klaar bij de order en verstuur je hem met Opslaan.</p>
</div></section>
<section class="panel"><div class="panel-head"><h2>Slicer</h2></div><div class="panel-body">
<p class="small">${slicer ? `PrusaSlicer gevonden (${escapeHtml(slicer)}). Er wordt gerekend met Bambu Lab-snelheden, 0,2 mm lagen, 15% vulling en 2 wanden, tenzij de klant iets anders koos.` : 'Geen slicer gevonden, dus de app schat het uit het model (ongeveer 20% nauwkeurig). Installeer PrusaSlicer op de server voor echte slicertijden: <code>apt install prusa-slicer</code>.'}</p>
</div></section>
</div></div>`;
}

export function registerAutoQuoteRoutes(app, { adminOnly, renderAdmin, pageHead, adminContext }) {
  afterQuoteRequest(app);
  const admin = adminOnly({ allowOpen: true });

  app.get('/admin/offerte-berekening', admin, async (req, res) => {
    const settings = await readAutoQuoteSettings();
    const body = `${pageHead({ eyebrow: '<a class="back" href="/admin">← Orders</a>', title: 'Offerteberekening', text: 'Hoe de automatische offerte rekent en wat er in de mail staat.' })}
<form method="post" action="/admin/offerte-berekening">${settingsForm(settings, { saved: req.query.saved === '1', slicer: await slicerPath() })}<div class="btn-row" style="margin-top:16px"><button class="btn btn-primary" type="submit">Opslaan</button></div></form>`;
    res.send(renderAdmin({ title: 'Offerteberekening', user: req.internalUser, active: 'options', context: await adminContext(req.internalUser), body }));
  });

  app.post('/admin/offerte-berekening', admin, async (req, res) => {
    const body = req.body || {};
    const current = await readAutoQuoteSettings();
    const amount = (value, fallback) => (/^\d{1,4}([.,]\d{1,2})?$/.test(String(value || '').trim()) ? String(value).trim().replace('.', ',') : fallback);
    const next = {
      autoSend: body.autoSend === '1',
      autoSendChosen: true,
      gramPrice: amount(body.gramPrice, current.gramPrice),
      hourPrice: amount(body.hourPrice, current.hourPrice),
      processing: amount(body.processing, current.processing),
      smallProcessing: amount(body.smallProcessing, current.smallProcessing),
      smallBelow: amount(body.smallBelow, current.smallBelow),
      bulkFromGrams: amount(body.bulkFromGrams, current.bulkFromGrams),
      bulkDiscount: amount(body.bulkDiscount, current.bulkDiscount),
      minMargin: String(body.minMargin || '').trim() === '0' ? '0' : amount(body.minMargin, current.minMargin),
      minMarginPct: String(body.minMarginPct || '').trim() === '0' ? '0' : amount(body.minMarginPct, current.minMarginPct),
      packing: amount(body.packing, current.packing),
      startMinutes: amount(body.startMinutes, current.startMinutes),
      gramFactor: amount(body.gramFactor, current.gramFactor),
      hourFactor: amount(body.hourFactor, current.hourFactor),
      leadDays: amount(body.leadDays, current.leadDays),
      signature: String(body.signature || '').replace(/[<>]/g, '').trim().slice(0, 120) || current.signature,
      intro: String(body.intro || '').replace(/\r\n/g, '\n').trim().slice(0, 3000) || defaultIntro,
    };
    await writeAutoQuoteSettings(next);
    res.redirect('/admin/offerte-berekening?saved=1');
  });

  // Opnieuw berekenen, bijvoorbeeld na een nieuw bestand of andere printopties.
  app.post('/admin/quotes/:id/berekenen', admin, async (req, res) => {
    await runAutoQuote(req.params.id, { force: true }).catch((error) => console.warn('[offerte] berekenen mislukt:', error.message));
    res.redirect(`/admin/quotes/${encodeURIComponent(req.params.id)}?berekend=1#offerte`);
  });

  // De tekst van de mail per order bewaren (veld in het offertepaneel), vóór de gewone opslaan-route.
  app.use('/admin/quotes/:id', async (req, _res, next) => {
    if (req.method !== 'POST' || typeof req.body?.quoteMailIntro !== 'string') return next();
    const { readQuotes, writeQuotes } = await store();
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (quote) {
      const settings = await readAutoQuoteSettings();
      const text = req.body.quoteMailIntro.replace(/\r\n/g, '\n').trim().slice(0, 4000);
      const standard = fillIntro(settings.intro, quote, settings).trim();
      if (text && text !== standard) quote.quoteMailIntro = text;
      else delete quote.quoteMailIntro;
      if (req.body.packageSize && req.body.packageSize !== req.body.packageSizeWas) quote.packageSizeChosen = true;
      await writeQuotes(quotes);
    }
    next();
  });
}

// ---------- Voor het offertepaneel bij de order ----------

const hoursNl = (hours) => {
  const minutes = Math.round(hours * 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} u ${String(minutes % 60).padStart(2, '0')}`;
};

export function autoQuoteSummary(quote, { e = escapeHtml } = {}) {
  const auto = quote.autoQuote;
  if (!auto) {
    if (!fileVersions(quote).current.length) return '';
    return `<div class="autoquote" style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px"><span class="muted small">Nog niet uit het model berekend.</span><button class="btn btn-quiet" type="submit" form="autoquote-again">Berekenen</button></div>`;
  }
  const rows = (auto.files || []).map((file) => {
    if (file.error) return `<li><strong>${e(file.name)}</strong> <span class="muted small">${e(file.error)}</span></li>`;
    const size = Array.isArray(file.size) ? `${file.size.map((value) => nl(value / 10, 1)).join(' × ')} cm` : '';
    const bits = [size, `${nl(file.gramsEach, 0)} g`, hoursNl(file.hoursEach), file.qty > 1 ? `${file.qty} stuks` : '', file.support ? 'met support' : 'zonder support', file.slicerGrams ? `${file.source === 'schatting' ? 'zonder marge' : 'slicer'} ${nl(file.slicerGrams, 0)} g, ${hoursNl(file.slicerHours)}` : ''].filter(Boolean).join(' · ');
    return `<li><strong>${e(file.name)}</strong> <span class="muted small">${e(bits)}${file.source === 'schatting' ? ' · geschat' : ''}</span>${file.warning ? `<br><span class="small" style="color:#b54708">${e(file.warning)}</span>` : ''}</li>`;
  }).join('');
  const opts = auto.options || {};
  const supportText = { auto: 'support waar nodig', ja: 'met support', nee: 'zonder support' }[opts.supports] || '';
  const settingsText = [`${nl(opts.layerHeight)} mm`, `${nl(opts.infill, 0)}% vulling`, `${opts.walls} wanden`, supportText].filter(Boolean).join(' · ');
  const pkg = `${auto.packageReason ? ` · ${e(auto.packageReason)}` : ''}${auto.margin ? ` · producent € ${e(fmt(auto.margin.producer))}, voor Pr3nt € ${e(fmt(auto.margin.pr3nt))} (excl. btw)` : ''}`;
  return `<div class="autoquote" style="border:1px solid var(--bs-border-color,#e5e7eb);border-radius:10px;padding:10px 12px;margin-bottom:12px"><div class="d-flex justify-content-between align-items-start gap-2" style="display:flex;justify-content:space-between;gap:8px"><div><strong>Berekend uit het model</strong><div class="muted small">${e(settingsText)}${pkg}</div></div><button class="btn btn-quiet" type="submit" form="autoquote-again">Opnieuw berekenen</button></div><ul style="margin:8px 0 0;padding-left:18px">${rows}</ul></div>`;
}

export function autoQuoteAgainForm(quote) {
  return `<form id="autoquote-again" method="post" action="/admin/quotes/${encodeURIComponent(quote.id)}/berekenen" hidden></form>`;
}

export function mailIntroField(quote, settings, { e = escapeHtml } = {}) {
  if (quote.quoteSentAt) return '';
  const value = quote.quoteMailIntro || fillIntro(settings.intro || defaultIntro, quote, settings).trim();
  return `<label class="field" style="margin-top:12px"><span>Tekst in de offertemail <small class="muted">(boven de prijsopbouw; de regels, het totaal en de betaallink komen er vanzelf onder)</small></span><textarea name="quoteMailIntro" form="quote-form" rows="6" data-autosize>${e(value)}</textarea></label>`;
}
