// Moet als eerste: zet in de testomgeving mail en uitgaande verzoeken dicht vóór de rest laadt (zie testmode.js)
import { registerTestMode, isTestMode } from './testmode.js';
import { normalizePrintOptions, printOptionRows, hasCustomPrintOptions } from './printoptions.js';
import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import nodemailer from 'nodemailer';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerAdminRoutes, saveQuoteToInbox, readQuotes, writeQuotes } from './admin.js';
import { manualOrderPage, manualStartStatuses } from './manualorder.js';
import { adminOnly, renderAdmin, pageHead } from './ui/adminshell.js';
import { adminContext } from './ui/orders.js';
import { sessionUser, isProducer } from './myparcel.js';
import { isMine, phaseOf } from './producers.js';
import { registerSiteContentRoutes } from './sitecontent.js';
import { registerPortalRoutes } from './portal.js';
import { registerSelfServiceRoutes } from './selfservice.js';
import { registerPortalDomFixRoutes } from './portaldomfix.js';
import { registerStatusMailRoutes } from './statusmails.js';
import { registerQuoteContextRoutes } from './quotecontext.js';
import { registerShippingContextRoutes } from './shippingcontext.js';
import { registerMollieRoutes } from './mollie.js';
import { registerMyParcelRoutes } from './myparcel.js';
import { registerQuoteTemplateRoutes } from './quotetemplate.js';
import { registerProductionPricingRoutes } from './productionpricing.js';
import { registerFilamentRoutes } from './filament.js';
import { registerPortalViewRoutes } from './portalview.js';
import { registerAdminViewRoutes } from './adminview.js';
import { registerWorkViewRoutes } from './workview.js';
import { registerCmsRoutes } from './cms/routes.js';
import { post as cmsPost } from './cms/client.js';
import { mailFrom, transactionalMailOptions } from './mailutils.js';
import { startWebshopSync } from './webshopsync.js';
import { registerProducerInviteRoutes } from './producerinvite.js';
import { registerProducerViewRoutes } from './producerview.js';
import { registerPayoutViewRoutes } from './payoutview.js';
import { registerProducerMailingRoutes } from './producermailing.js';
import { registerMailSignatureRoutes } from './mailsignature.js';
import { startProducerMail } from './producermail.js';
import { registerPackageRoutes } from './packageroutes.js';
import { registerLabelRoutes } from './labels.js';
import { startTrackingSync } from './tracking.js';
import { registerQuoteReminderRoutes, startQuoteReminders } from './quotereminders.js';
import { registerAutoQuoteRoutes, priceForRequest } from './autoquote.js';
import { readQuotesFile, writeQuotesFile } from './quotesfile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');

const config = {
  port: Number(process.env.PORT || 3000),
  baseUrl: process.env.APP_BASE_URL || 'http://localhost:3000',
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'https://pr3nt.nl',
  shop: process.env.SHOPIFY_SHOP || 'pr3nd.myshopify.com',
  shopifyToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || '',
  shopifyClientId: process.env.SHOPIFY_CLIENT_ID || '',
  shopifyClientSecret: process.env.SHOPIFY_CLIENT_SECRET || '',
  shopifyVersion: process.env.SHOPIFY_API_VERSION || '2025-10',
  customersEnabled: String(process.env.SHOPIFY_CUSTOMERS_ENABLED || 'false') === 'true',
  metaobjectsEnabled: String(process.env.SHOPIFY_METAOBJECTS_ENABLED || 'false') === 'true',
  successUrl: process.env.SUCCESS_URL || 'https://pr3nt.nl/pages/offerte-aanvraag-ontvangen',
  maxFileSizeMb: Number(process.env.MAX_FILE_SIZE_MB || 50),
  maxFiles: Number(process.env.MAX_FILES || 8),
  uploadDir: path.resolve(appRoot, process.env.UPLOAD_DIR || 'uploads/quotes'),
  dataDir: path.resolve(appRoot, process.env.DATA_DIR || 'data'),
  metaobjectType: process.env.QUOTE_METAOBJECT_TYPE || 'pr3nt_quote_request',
};

let cachedAdminToken = null;
let cachedAdminTokenExpiresAt = 0;
const allowedExtensions = new Set(['.stl', '.3mf', '.obj', '.step', '.stp', '.jpg', '.jpeg', '.png', '.webp', '.pdf', '.heic']);

await mkdir(config.uploadDir, { recursive: true });
await mkdir(config.dataDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.uploadDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${randomUUID()}${path.extname(file.originalname || '').toLowerCase()}`),
  }),
  limits: { fileSize: config.maxFileSizeMb * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!allowedExtensions.has(ext)) return cb(new Error('Ongeldig bestandstype. Upload STL, 3MF, OBJ, STEP, STP, JPG, PNG, WEBP, PDF of HEIC.'));
    cb(null, true);
  },
});

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, crossOriginResourcePolicy: false }));
app.use(cors({ origin: config.allowedOrigin, methods: ['POST', 'GET', 'OPTIONS'] }));
app.use(cookieParser());
registerTestMode(app, { adminOnly });

// Rem op spam en het raden van wachtwoorden: per IP een maximum aantal pogingen per tijdvak (in geheugen).
// 'trust proxy' = 1, dus req.ip is het adres dat nginx doorgeeft, niet wat de bezoeker zelf meestuurt.
const attempts = new Map();
function limit(name, max, windowMs, message) {
  return (req, res, next) => {
    const key = `${name}:${req.ip}`;
    const now = Date.now();
    const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
    list.push(now);
    attempts.set(key, list);
    if (attempts.size > 5000) attempts.clear();
    if (list.length <= max) return next();
    res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
    if (req.path.startsWith('/api/')) return res.status(429).json({ ok: false, error: message });
    return res.status(429).send(`<!doctype html><meta charset="utf-8"><title>Even wachten</title><p style="font-family:sans-serif;padding:40px">${message}</p>`);
  };
}
app.post('/admin/login', limit('login', 10, 15 * 60_000, 'Te veel inlogpogingen. Probeer het over een kwartier opnieuw.'));
app.post('/api/quote', limit('quote', 20, 60 * 60_000, 'Je hebt veel aanvragen achter elkaar verstuurd. Probeer het later opnieuw of mail ons.'));
// Ruim genoeg voor lange artikelen en pagina's uit het website-CMS
app.use(express.urlencoded({ extended: true, limit: '5mb', parameterLimit: 20000 }));
app.use(express.json({ limit: '5mb' }));

function clean(value, max = 2000) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, max);
}

function escapeHtml(value = '') {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function normalizeKey(value = '') {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function bodyValue(body = {}, keys = []) {
  for (const key of keys) {
    const value = body[key];
    if (value !== undefined && value !== null && String(value).trim()) return value;
  }
  const normalized = new Map(Object.entries(body || {}).map(([key, value]) => [normalizeKey(key), value]));
  for (const key of keys) {
    const value = normalized.get(normalizeKey(key));
    if (value !== undefined && value !== null && String(value).trim()) return value;
  }
  return '';
}

function descriptionFromBody(body = {}) {
  return clean(bodyValue(body, ['description', 'omschrijving', 'message', 'bericht', 'note', 'opmerking', 'contact[body]', 'body']), 3000);
}

const shippingLabels = {
  name: ['naam ontvanger', 'ontvanger', 'verzendnaam', 'shipping name', 'shippingname'],
  company: ['bedrijf', 'company', 'organisatie'],
  address: ['adres', 'straat en huisnummer', 'straat huisnummer', 'verzendadres', 'address', 'shipping address'],
  street: ['straat', 'street'],
  houseNumber: ['huisnummer', 'nummer', 'house number', 'housenumber'],
  postalCode: ['postcode', 'postal code', 'zipcode', 'zip'],
  city: ['plaats', 'woonplaats', 'stad', 'city'],
  country: ['land', 'country'],
};

function labeledValue(text = '', labels = []) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const cleaned = line.trim();
    if (!cleaned) continue;
    for (const label of labels) {
      const pattern = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:=-]\\s*(.+)$`, 'i');
      const match = cleaned.match(pattern);
      if (match?.[1]) return match[1].trim();
    }
  }
  return '';
}

function shippingFromDescription(text = '') {
  return {
    name: labeledValue(text, shippingLabels.name),
    company: labeledValue(text, shippingLabels.company),
    address: labeledValue(text, shippingLabels.address),
    street: labeledValue(text, shippingLabels.street),
    houseNumber: labeledValue(text, shippingLabels.houseNumber),
    postalCode: labeledValue(text, shippingLabels.postalCode),
    city: labeledValue(text, shippingLabels.city),
    country: labeledValue(text, shippingLabels.country),
  };
}

function stripShippingFromDescription(text = '') {
  const allLabels = Object.values(shippingLabels).flat().map(normalizeKey);
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const normalized = normalizeKey(line.split(/[:=-]/)[0] || '');
      if (!line.trim()) return true;
      if (['verzendgegevens', 'verzendadres', 'adresgegevens', 'shippingaddress'].includes(normalized)) return false;
      return !allLabels.includes(normalized);
    })
    .join('\n')
    .trim();
}

function normalizeShipping(body = {}, fallbackName = '', rawDescription = '') {
  const parsed = shippingFromDescription(rawDescription);
  const street = clean(bodyValue(body, ['shipping_street', 'shippingStreet', 'street', 'straat', 'adres_straat', 'address_street']) || parsed.street, 180);
  const houseNumber = clean(bodyValue(body, ['shipping_house', 'shippingHouse', 'shipping_house_number', 'shippingHouseNumber', 'houseNumber', 'huisnummer', 'number']) || parsed.houseNumber, 40);
  const address = clean(bodyValue(body, ['shipping_address', 'shippingAddress', 'shipping_address1', 'shippingAddress1', 'shippingAddressLine1', 'address', 'adres', 'street_address', 'straat_huisnummer']) || parsed.address || [street, houseNumber].filter(Boolean).join(' '), 240);
  const postalCode = clean(bodyValue(body, ['shipping_postal', 'shippingPostal', 'shipping_postal_code', 'shippingPostalCode', 'postalCode', 'postcode', 'zip']) || parsed.postalCode, 40);
  const city = clean(bodyValue(body, ['shipping_city', 'shippingCity', 'city', 'plaats', 'woonplaats']) || parsed.city, 120);
  const country = clean(bodyValue(body, ['shipping_country', 'shippingCountry', 'country', 'land']) || parsed.country || 'Nederland', 120);
  return {
    name: clean(bodyValue(body, ['shipping_name', 'shippingName', 'shipping_recipient', 'shippingRecipient', 'recipient', 'ontvanger']) || parsed.name || fallbackName, 200),
    company: clean(bodyValue(body, ['shipping_company', 'shippingCompany', 'company', 'bedrijf']) || parsed.company, 200),
    address,
    street,
    houseNumber,
    postalCode,
    city,
    country,
  };
}

function quoteStatusLabel(status = 'received') {
  const labels = { received: 'Order ontvangen', creating_quote: 'Offerte wordt aangemaakt', quote_sent: 'Offerte verstuurd', accepted: 'Offerte akkoord', paid: 'Betaling voltooid', print_queue: 'Print in queue', ready_to_ship: 'Print is klaar voor verzending', shipped: 'Print is verzonden', delivered: 'Print is geleverd' };
  return labels[status] || labels.received;
}

function isShopifyAccessDenied(error) {
  return String(error?.message || '').toLowerCase().includes('access denied');
}

function requestTypeLabel(quote) {
  return quote.requestType === 'no_model' ? 'Nog geen 3D-bestand' : '3D-bestand aanwezig';
}

function shippingSummary(shipping = {}) {
  const line1 = shipping.address || [shipping.street, shipping.houseNumber].filter(Boolean).join(' ');
  const line2 = [shipping.postalCode, shipping.city].filter(Boolean).join(' ');
  return [shipping.name, shipping.company, line1, line2, shipping.country].filter(Boolean).join(' · ') || '-';
}

function filesSummary(files = []) {
  if (!files.length) return '-';
  if (files.length === 1) return escapeHtml(files[0].originalName);
  return `${files.length} bestanden: ${files.map(file => escapeHtml(file.originalName)).join(', ')}`;
}

function filesLinksHtml(files = []) {
  if (!files.length) return '-';
  return `<ul style="margin:0;padding-left:18px">${files.map(file => `<li><a href="${escapeHtml(file.url)}">${escapeHtml(file.originalName)}</a></li>`).join('')}</ul>`;
}

function normalizeUploadedFiles(req) {
  const allowedFieldNames = new Set(['file', 'files', 'file[]', 'upload', 'uploads']);
  const files = (req.files || []).filter((file) => allowedFieldNames.has(file.fieldname));
  if (files.length > config.maxFiles) throw new Error(`Upload maximaal ${config.maxFiles} bestanden.`);
  return files;
}

async function getShopifyAdminToken() {
  if (config.shopifyToken) return config.shopifyToken;
  if (!config.shopifyClientId || !config.shopifyClientSecret) throw new Error('Shopify token ontbreekt. Vul SHOPIFY_ADMIN_ACCESS_TOKEN of SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET in.');
  const now = Date.now();
  if (cachedAdminToken && cachedAdminTokenExpiresAt > now + 60_000) return cachedAdminToken;
  const response = await fetch(`https://${config.shop}/admin/oauth/access_token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: config.shopifyClientId, client_secret: config.shopifyClientSecret }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) throw new Error(`Shopify client credentials token ophalen mislukt: ${JSON.stringify(body)}`);
  cachedAdminToken = body.access_token;
  cachedAdminTokenExpiresAt = now + Number(body.expires_in || 86400) * 1000;
  return cachedAdminToken;
}

async function shopifyGraphQL(query, variables = {}) {
  const token = await getShopifyAdminToken();
  const response = await fetch(`https://${config.shop}/admin/api/${config.shopifyVersion}/graphql.json`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token }, body: JSON.stringify({ query, variables }) });
  const body = await response.json();
  if (!response.ok || body.errors) throw new Error(`Shopify API error: ${JSON.stringify(body.errors || body)}`);
  return body.data;
}

async function findCustomerByEmail(email) {
  const data = await shopifyGraphQL(`query FindCustomer($query: String!) { customers(first: 1, query: $query) { nodes { id email firstName lastName } } }`, { query: `email:${email}` });
  return data.customers.nodes[0] || null;
}

async function createCustomer({ name, email, phone }) {
  const parts = name.split(/\s+/).filter(Boolean);
  const firstName = parts.shift() || name;
  const lastName = parts.join(' ');
  const input = { email, firstName, lastName, tags: ['pr3nt-offerte'], emailMarketingConsent: { marketingState: 'NOT_SUBSCRIBED', marketingOptInLevel: 'SINGLE_OPT_IN' } };
  if (phone) input.phone = phone;
  const data = await shopifyGraphQL(`mutation CustomerCreate($input: CustomerInput!) { customerCreate(input: $input) { customer { id email firstName lastName } userErrors { field message } } }`, { input });
  const errors = data.customerCreate.userErrors;
  if (errors.length) throw new Error(errors.map(e => e.message).join(', '));
  return data.customerCreate.customer;
}

async function findOrCreateCustomer(input) {
  if (!config.customersEnabled) return null;
  try {
    const existing = await findCustomerByEmail(input.email);
    if (existing) return existing;
    return createCustomer(input);
  } catch (error) {
    if (isShopifyAccessDenied(error)) {
      console.warn('Shopify customer access denied. Offerte wordt zonder customer-koppeling verwerkt.');
      return null;
    }
    throw error;
  }
}

async function createQuoteMetaobject(quote) {
  if (!config.metaobjectsEnabled) return null;
  const fields = [
    { key: 'quote_id', value: quote.id }, { key: 'status', value: quote.status }, { key: 'status_label', value: quoteStatusLabel(quote.status) }, { key: 'customer_id', value: quote.customerId || '' }, { key: 'name', value: quote.name }, { key: 'email', value: quote.email }, { key: 'phone', value: quote.phone }, { key: 'material', value: quote.material }, { key: 'color', value: quote.color }, { key: 'rush', value: quote.rush }, { key: 'note', value: quote.note || '' }, { key: 'file_name', value: quote.fileOriginalName || '' }, { key: 'file_url', value: quote.fileUrl || '' }, { key: 'created_at', value: quote.createdAt },
  ];
  const data = await shopifyGraphQL(`mutation CreateQuoteMetaobject($metaobject: MetaobjectCreateInput!) { metaobjectCreate(metaobject: $metaobject) { metaobject { id handle type } userErrors { field message code } } }`, { metaobject: { type: config.metaobjectType, handle: quote.id, fields } });
  const errors = data.metaobjectCreate.userErrors;
  if (errors.length) throw new Error(`Metaobject niet aangemaakt: ${errors.map(e => e.message).join(', ')}`);
  return data.metaobjectCreate.metaobject;
}

async function saveQuoteLocally(quote) {
  // Nooit een lege lijst bij een kapot bestand: dan zou deze ene aanvraag alle orders overschrijven.
  // De aanvraag zelf staat dan nog in data/quote-inbox en komt terug zodra quotes.json hersteld is.
  const list = await readQuotesFile();
  list.unshift(quote);
  await writeQuotesFile(list);
}

function transporter() {
  return nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.transip.email', port: Number(process.env.SMTP_PORT || 465), secure: String(process.env.SMTP_SECURE || 'true') === 'true', auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
}

function adminEmailHtml(quote) {
  const adminUrl = `${config.baseUrl}/admin/quotes/${encodeURIComponent(quote.id)}`;
  const portalUrl = quote.portalToken ? `${config.baseUrl}/portal/${quote.portalToken}` : `${config.baseUrl}/portal/${quote.id}`;
  const rows = [['Quote ID', quote.id], ['Aanvraagtype', requestTypeLabel(quote)], ['Naam', quote.name], ['E-mail', quote.email], ['Telefoon', quote.phone || '-'], ['Materiaal', quote.material], ['Kleur', quote.color], ['Printopties', escapeHtml(hasCustomPrintOptions(quote) ? printOptionRows(quote).filter((row) => row.custom).map((row) => `${row.label}: ${row.value}`).join(', ') : 'Standaard')], ['Spoed', quote.rush], ['Verzendadres', shippingSummary(quote.shipping)], ['Omschrijving', quote.description || '-'], ['Bestand(en)', filesSummary(quote.files)], ['Download(s)', filesLinksHtml(quote.files)], ['Open aanvraag', adminUrl], ['Klantportaal', portalUrl], ['Opmerking', quote.note || '-'], ['Shopify customer ID', quote.customerId || '-'], ['Metaobject ID', quote.metaobjectId || '-']];
  if (quote.customerNote) rows.push(['Klantkoppeling', quote.customerNote]);
  if (quote.metaobjectError) rows.push(['Shopify waarschuwing', quote.metaobjectError]);
  return `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#101820"><h1>Nieuwe offerte-aanvraag via pr3nt.nl</h1><p><strong>Status:</strong> ${quoteStatusLabel(quote.status)}</p><p><a href="${adminUrl}" style="display:inline-block;background:#101820;color:#fff;text-decoration:none;padding:12px 18px;border-radius:999px;font-weight:700">Open in pr3nt Dashboard</a></p><table cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:760px">${rows.map(([label, value]) => `<tr><td style="border-bottom:1px solid #eee;font-weight:bold;width:180px">${label}</td><td style="border-bottom:1px solid #eee">${value || '-'}</td></tr>`).join('')}</table></div>`;
}

function customerEmailHtml(quote) {
  const portalUrl = quote.portalToken ? `${config.baseUrl}/portal/${quote.portalToken}` : `${config.baseUrl}/portal/${quote.id}`;
  const intro = quote.requestType === 'no_model' ? 'We bekijken je omschrijving en eventuele referentiebestanden. Daarna laten we weten of we dit kunnen tekenen of printen.' : 'We gaan je 3D-bestand bekijken en zetten de volgende stap klaar in je portaal.';
  return `<div style="margin:0;padding:0;background:#f4f6f5;font-family:Arial,sans-serif;color:#101820"><div style="max-width:640px;margin:0 auto;padding:28px 16px"><div style="background:#ffffff;border-radius:24px;overflow:hidden;border:1px solid #e5e7eb"><div style="padding:28px;background:#101820;color:#ffffff"><div style="font-size:24px;font-weight:900;letter-spacing:-.04em">pr3nt.nl</div><h1 style="margin:22px 0 8px;font-size:32px;line-height:1.05">Je aanvraag is ontvangen</h1><p style="margin:0;color:#d7dde0;font-size:16px">${intro}</p></div><div style="padding:28px"><p style="font-size:16px;line-height:1.6">Hoi ${quote.name},</p><p style="font-size:16px;line-height:1.6">Je 3D-print aanvraag is goed binnengekomen. Via je persoonlijke portaal kun je de status volgen, je offerte bekijken, berichten sturen en later je verzending volgen.</p><p style="margin:24px 0"><a href="${portalUrl}" style="display:inline-block;background:#00d084;color:#082115;text-decoration:none;padding:14px 20px;border-radius:999px;font-weight:800">Open mijn klantportaal</a></p><div style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:18px;padding:16px;margin-top:18px"><strong>Samenvatting</strong><br>Aanvraagtype: ${requestTypeLabel(quote)}<br>Materiaal: ${quote.material}<br>Kleur: ${quote.color}<br>${hasCustomPrintOptions(quote) ? `Printopties: ${escapeHtml(printOptionRows(quote).filter((row) => row.custom).map((row) => `${row.label} ${row.value}`).join(', '))}<br>` : ''}Spoed: ${quote.rush}<br>Bestand(en): ${filesSummary(quote.files)}</div><p style="font-size:14px;color:#667085;line-height:1.5;margin-top:22px">Werkt de knop niet? Kopieer deze link naar je browser:<br><span style="word-break:break-all">${portalUrl}</span></p><p style="font-size:16px;line-height:1.6">Groet,<br><strong>pr3nt.nl</strong></p></div></div></div></div>`;
}

async function sendEmails(quote) {
  const mailer = transporter();
  const from = mailFrom();
  const to = process.env.MAIL_TO || 'bestellingen@pr3nt.nl';
  const adminHtml = adminEmailHtml(quote);
  const customerHtml = customerEmailHtml(quote);
  await mailer.sendMail(transactionalMailOptions({ from, to, replyTo: quote.email, subject: `Nieuwe offerte-aanvraag van ${quote.name}`, html: adminHtml, entityRefId: `pr3nt-admin-${quote.id}` }));
  await mailer.sendMail(transactionalMailOptions({ from, to: quote.email, replyTo: to, subject: 'Je pr3nt-aanvraag is ontvangen', html: customerHtml, entityRefId: `pr3nt-customer-${quote.id}` }));
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, app: 'pr3nt-shopify-quote-app', testMode: isTestMode, auth: config.shopifyToken ? 'admin-access-token' : 'client-credentials', customersEnabled: config.customersEnabled, metaobjectsEnabled: config.metaobjectsEnabled });
});

app.use('/assets', express.static(path.join(appRoot, 'public'), { maxAge: '1h' }));

// Nieuw klantportaal. Staat bovenaan zodat de oude HTML-aanpassende middleware deze pagina's niet meer raakt.
// Terug naar het oude portaal: zet PORTAL_DESIGN=classic in .env en herstart.
if (process.env.PORTAL_DESIGN !== 'classic') registerPortalViewRoutes(app);

// Nieuw beheer (orders, productie, planning, filament, instellingen, cijfers, website). Alleen de pagina's (GET) en het inloggen;
// opslaan loopt nog via de bestaande routes hieronder. Terug naar het oude beheer: zet ADMIN_DESIGN=classic in .env en herstart.
// Website-CMS voor pr3nt.nl op /admin/website (altijd aan, ook in het oude beheer)
registerCmsRoutes(app);
if (process.env.ADMIN_DESIGN !== 'classic' && process.env.PORTAL_DESIGN !== 'classic') {
  registerAdminViewRoutes(app);
  registerProducerViewRoutes(app);
  registerPayoutViewRoutes(app);
  registerProducerMailingRoutes(app);
  registerMailSignatureRoutes(app);
  registerWorkViewRoutes(app);
}

registerPackageRoutes(app);
registerLabelRoutes(app);
registerQuoteReminderRoutes(app);
registerQuoteContextRoutes(app);
registerShippingContextRoutes(app);
registerFilamentRoutes(app);
registerProductionPricingRoutes(app);
registerProducerInviteRoutes(app);
registerMyParcelRoutes(app);
registerMollieRoutes(app);

// Automatische offerte: rekent na elke aanvraag, en bewaart de mailtekst vóór de opslaan-route (zie autoquote.js).
registerAutoQuoteRoutes(app, { adminOnly, renderAdmin, pageHead, adminContext });

// Statusmail middleware must run before admin routes so it can detect changes after admin saves.
registerStatusMailRoutes(app);
registerQuoteTemplateRoutes(app);
registerAdminRoutes(app);
registerSiteContentRoutes(app);

// Customer portal routes. Keep the final portal DOM layer before the base portal renderer.
registerPortalDomFixRoutes(app);
registerSelfServiceRoutes(app);
registerPortalRoutes(app);

app.get('/files/:quoteId/:fileName', async (req, res) => {
  const { quoteId, fileName } = req.params;
  const safeQuoteId = quoteId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '');
  // Een ingelogde producent mag via deze links alleen bestanden van zijn eigen, geaccepteerde orders halen.
  const user = sessionUser(req);
  if (isProducer(user)) {
    const quote = (await readQuotes()).find((item) => item.id === safeQuoteId);
    if (!quote || !isMine(user, quote) || phaseOf(quote) === 'new') return res.status(403).send('Dit bestand hoort niet bij een order van jou.');
  }
  res.download(path.join(config.uploadDir, `${safeQuoteId}-${safeFileName}`));
});

app.post('/api/quote', upload.any(), async (req, res) => {
  try {
    const uploadedFiles = normalizeUploadedFiles(req);
    const name = clean(req.body.name, 200);
    const rawDescription = descriptionFromBody(req.body);
    const description = clean(stripShippingFromDescription(rawDescription), 3000);
    const shipping = normalizeShipping(req.body, name, rawDescription);
    const requestType = clean(req.body.request_type, 40) === 'no_model' ? 'no_model' : '3d_file';
    if (requestType === '3d_file' && !uploadedFiles.length) throw new Error('Upload minimaal één 3D-bestand.');
    if (requestType === 'no_model' && !description && !rawDescription) throw new Error('Omschrijf kort wat je nodig hebt.');

    const quoteId = `quote-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const files = [];

    for (const uploadedFile of uploadedFiles) {
      const ext = path.extname(uploadedFile.originalname).toLowerCase();
      const safeOriginalName = uploadedFile.originalname.replace(/[^a-zA-Z0-9._-]/g, '-');
      const finalFileName = `${quoteId}-${safeOriginalName}`;
      await rename(uploadedFile.path, path.join(config.uploadDir, finalFileName));
      files.push({ originalName: clean(uploadedFile.originalname, 200), safeOriginalName, storedName: finalFileName, extension: ext, url: `${config.baseUrl}/files/${quoteId}/${encodeURIComponent(safeOriginalName)}` });
    }

    const firstFile = files[0] || {};
    const quote = { id: quoteId, portalToken: randomUUID(), status: 'received', createdAt: new Date().toISOString(), requestType, description, shipping, name, email: clean(req.body.email, 200), phone: clean(req.body.phone, 80), material: clean(req.body.material, 20) || 'PLA', color: clean(req.body.color, 120), printOptions: normalizePrintOptions(req.body), rush: clean(req.body.rush, 10) || 'Nee', note: clean(req.body.note, 3000), billing: { name, address: shipping.address || [shipping.street, shipping.houseNumber].filter(Boolean).join(' '), postalCode: shipping.postalCode, city: shipping.city, country: shipping.country || 'Nederland' }, messages: [], files, fileOriginalName: filesSummary(files), fileStoredName: firstFile.storedName || '', fileExtension: firstFile.extension || '', fileUrl: firstFile.url || '' };
    // Nodig: geldig e-mailadres, telefoonnummer en een kleur ("In overleg" kan niet meer; een eigen kleur intypen mag wel).
    // Het verzendadres mag de klant later in het portaal invullen.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(quote.email)) throw new Error('Vul een geldig e-mailadres in, dan sturen we je offerte daarheen.');
    if (quote.phone.replace(/\D/g, '').length < 8) throw new Error('Vul je telefoonnummer in, dan kunnen we je bellen als er iets onduidelijk is.');
    if (!quote.color || /^in overleg$/i.test(quote.color)) throw new Error('Kies een kleur, of typ zelf de kleur die je wilt.');
    if (!quote.name) quote.name = quote.email.split('@')[0];
    if (!quote.shipping.name) quote.shipping.name = quote.name;
    if (!quote.billing.name) quote.billing.name = quote.name;

    // Eerst veilig wegzetten: wat er hierna ook misgaat (Shopify, mail), de aanvraag komt in Orders.
    await saveQuoteToInbox(quote);
    // Shopify is bijzaak: lukt de klantkoppeling niet, dan gaat de aanvraag gewoon door.
    const customer = await findOrCreateCustomer(quote).catch((error) => { console.warn('[offerte] Shopify-klant niet gekoppeld:', error.message); return null; });
    if (customer) quote.customerId = customer.id;
    else { quote.customerId = ''; quote.customerNote = config.customersEnabled ? 'Klant kon niet automatisch worden gekoppeld.' : 'Klant wordt handmatig aangemaakt in Shopify.'; }
    if (config.metaobjectsEnabled) {
      try { const metaobject = await createQuoteMetaobject(quote); quote.metaobjectId = metaobject?.id || ''; } catch (error) { quote.metaobjectError = error.message; console.warn(error.message); }
    } else quote.metaobjectId = '';
    await saveQuoteLocally(quote);
    // De aanvraag staat er al; een mislukte mail mag de klant geen foutmelding geven (dan stuurt hij hem nog eens).
    await sendEmails(quote).catch((error) => console.error(`[offerte] mail voor ${quote.id} niet verstuurd:`, error.message));
    // Vinkje "tips en aanbiedingen" in het offerteformulier: op de mailinglijst van pr3nt.nl
    if (clean(req.body.nieuwsbrief, 5) === '1') cmsPost('mailing/subscribers', { email: quote.email, name: quote.name, source: 'offerte' }).catch((error) => console.warn('[nieuwsbrief]', error.message));
    // Meteen een prijs (max. 35 s, ruim onder de 60 s van nginx): het model wordt nu gesliced en bij succes gaat de offerte direct per mail (zie autoquote.js).
    // price.status: 'ready' (met bedragen en betaallink), 'manual' (Pr3nt kijkt zelf) of 'later' (duurt langer, komt per mail).
    const price = requestType === '3d_file' ? await priceForRequest(quoteId) : { status: 'manual', message: 'We bekijken je aanvraag en mailen je zo snel mogelijk een prijs.' };
    const portalUrl = `${config.baseUrl}/portal/${quote.portalToken}`;
    res.json({ ok: true, quoteId, redirect: price.status === 'ready' ? portalUrl : config.successUrl, portalUrl, price });
  } catch (error) {
    console.error(error);
    res.status(400).json({ ok: false, error: error.message || 'De aanvraag kon niet worden verwerkt.' });
  }
});

// Eigen order invoeren vanuit het beheer (/admin/orders/nieuw). Geen enkel veld is verplicht, zolang je maar iets invult
// waaraan je de order terugvindt. Daarna ga je naar de order zelf om de offerteregels en de rest aan te vullen.
const adminForManual = adminOnly({ allowOpen: true });
app.get('/admin/orders/nieuw', adminForManual, async (req, res) => {
  res.send(manualOrderPage({ user: req.internalUser, context: await adminContext(req.internalUser) }));
});
app.post('/admin/orders/nieuw', adminForManual, (req, res, next) => upload.array('files', 20)(req, res, (error) => { req.uploadError = error; next(); }), async (req, res) => {
  const values = Object.fromEntries(Object.entries(req.body || {}).map(([key, value]) => [key, clean(value, 3000)]));
  const fail = async (message) => {
    await Promise.all((req.files || []).map((file) => unlink(file.path).catch(() => {})));
    res.status(400).send(manualOrderPage({ user: req.internalUser, context: await adminContext(req.internalUser), error: message, values }));
  };
  try {
    if (req.uploadError) return await fail(req.uploadError.message || 'Een bestand kon niet worden geüpload.');
    const uploadedFiles = req.files || [];
    const email = clean(req.body.email, 200);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return await fail('Dat e-mailadres klopt niet. Laat het leeg of vul een geldig adres in.');
    const name = clean(req.body.name, 200) || (email ? email.split('@')[0] : '');
    const description = clean(req.body.description, 3000);
    if (!name && !description && !uploadedFiles.length && !clean(req.body.phone, 80)) return await fail('Vul minstens een naam, telefoonnummer, omschrijving of bestand in, zodat je de order terugvindt.');

    const quoteId = `quote-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const files = [];
    for (const uploadedFile of uploadedFiles) {
      const ext = path.extname(uploadedFile.originalname).toLowerCase();
      const safeOriginalName = uploadedFile.originalname.replace(/[^a-zA-Z0-9._-]/g, '-');
      const finalFileName = `${quoteId}-${safeOriginalName}`;
      await rename(uploadedFile.path, path.join(config.uploadDir, finalFileName));
      files.push({ originalName: clean(uploadedFile.originalname, 200), safeOriginalName, storedName: finalFileName, extension: ext, url: `${config.baseUrl}/files/${quoteId}/${encodeURIComponent(safeOriginalName)}`, uploadedAt: new Date().toISOString() });
    }
    const address = clean(req.body.address, 240);
    const shipping = { name, company: clean(req.body.company, 200), address, street: '', houseNumber: '', postalCode: clean(req.body.postalCode, 40), city: clean(req.body.city, 120), country: clean(req.body.country, 120) || 'Nederland' };
    const status = manualStartStatuses.some(([key]) => key === req.body.status) ? req.body.status : 'received';
    const now = new Date().toISOString();
    const firstFile = files[0] || {};
    const quote = {
      id: quoteId, portalToken: randomUUID(), status, createdAt: now, updatedAt: now, source: 'manual', createdBy: req.internalUser?.username || 'admin',
      requestType: files.length ? '3d_file' : 'no_model', description, shipping, name, email, phone: clean(req.body.phone, 80),
      material: clean(req.body.material, 20), color: clean(req.body.color, 120), rush: req.body.rush === 'Ja' ? 'Ja' : 'Nee', note: '',
      internalNote: clean(req.body.internalNote, 3000),
      billing: { name, address, postalCode: shipping.postalCode, city: shipping.city, country: shipping.country },
      messages: [], files, fileOriginalName: filesSummary(files), fileStoredName: firstFile.storedName || '', fileExtension: firstFile.extension || '', fileUrl: firstFile.url || '',
    };
    if (status === 'paid') quote.paidAt = now;
    await saveQuoteToInbox(quote);
    // readQuotes zet orders uit de inbox al terug; dan staat deze er al en voegen we hem niet dubbel toe.
    const quotes = await readQuotes();
    if (!quotes.some((item) => item.id === quote.id)) quotes.unshift(quote);
    await writeQuotes(quotes);
    if (req.body.mailCustomer === '1' && email) {
      const mailer = transporter();
      await mailer.sendMail(transactionalMailOptions({ from: mailFrom(), to: email, replyTo: process.env.MAIL_TO || 'bestellingen@pr3nt.nl', subject: 'Je pr3nt-aanvraag is ontvangen', html: customerEmailHtml(quote), entityRefId: `pr3nt-customer-${quote.id}` }))
        .catch((error) => console.error(`[eigen order] mail voor ${quote.id} niet verstuurd:`, error.message));
    }
    res.redirect(`/admin/quotes/${encodeURIComponent(quote.id)}?saved=1`);
  } catch (error) {
    console.error('[eigen order]', error);
    await fail(error.message || 'De order kon niet worden opgeslagen.');
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(400).json({ ok: false, error: error.message || 'Er ging iets mis.' });
});

app.listen(config.port, () => console.log(`pr3nt quote app running on port ${config.port}`));

// Betaalde webshoporders van pr3nt.nl naar Orders, herinneringen voor onbetaalde (zie webshopsync.js)
startWebshopSync();
startProducerMail();
startTrackingSync();
// Offerteherinneringen na 3 en 7 dagen, sluiten na 10 dagen zonder reactie (zie quotereminders.js)
startQuoteReminders();
