// Bouwt verloren orders opnieuw op uit wat er nog is, na het dataverlies van 23-12-2026.
// Bronnen: aanvraagmails in de mailbox (SMTP_USER), Mollie-betalingen, MyParcel-zendingen, webshoporders van de website,
// en op de server data/claims, data/quote-reminders.json, data/payouts.json, data/webshop-sync.json en uploads/quotes.
//
// Draaien vanuit de app-map (dan leest hij .env):
//   node scripts/herbouw-orders.mjs                -> alleen een overzicht, schrijft /root/herbouwde-orders.json
//   node scripts/herbouw-orders.mjs --schrijf      -> zet het resultaat in data/quotes.json (zet de app eerst stil)
//
// De orders die nu in quotes.json staan blijven leidend: daar komen alleen ontbrekende gegevens en een verdere status bij.
// Er gaan geen mails naar klanten. Voor de mailbox is imapflow + mailparser nodig in /root/herstel (zie de uitleg in de thread).
import 'dotenv/config';
import { readFile, readdir, writeFile, rename, copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const uploadDir = path.resolve(appRoot, process.env.UPLOAD_DIR || 'uploads/quotes');
const baseUrl = process.env.APP_BASE_URL || 'https://app.pr3nt.nl';
const write = process.argv.includes('--schrijf');
const output = process.env.HERSTEL_OUT || '/root/herbouwde-orders.json';
const order = ['received', 'creating_quote', 'quote_sent', 'accepted', 'paid', 'print_queue', 'ready_to_ship', 'shipped', 'delivered'];
const rank = (status) => Math.max(0, order.indexOf(status));
const log = (...args) => console.log(...args);
const readJson = async (file, fallback) => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; } };
const idFromText = (text = '') => String(text).match(/\b(quote-\d{10,}-[0-9a-f]{8}|webshop-[A-Za-z0-9_-]+)\b/)?.[1] || '';
const tokenFromText = (text = '') => String(text).match(/\/portal\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] || '';
const createdFromId = (id) => { const ms = Number(String(id).match(/^quote-(\d{12,})-/)?.[1]); return ms ? new Date(ms).toISOString() : ''; };
const exVat = (incl) => (Math.round((Number(incl) / 1.21) * 100) / 100).toFixed(2).replace('.', ',');

const found = new Map(); // id -> { quote, sources:Set }
function entry(id) {
  if (!found.has(id)) found.set(id, { quote: { id, createdAt: createdFromId(id), messages: [] }, sources: new Set(), status: 'received' });
  return found.get(id);
}
function fill(target, data) { for (const [key, value] of Object.entries(data)) if (value !== undefined && value !== null && value !== '' && (target[key] === undefined || target[key] === '' || target[key] === null)) target[key] = value; }
function raise(e, status) { if (rank(status) > rank(e.status)) e.status = status; }

// ---------- 1. Mailbox: "Nieuwe offerte-aanvraag van ..." ----------
async function fromMailbox() {
  let ImapFlow; let simpleParser;
  try {
    const req = createRequire('/root/herstel/');
    ({ ImapFlow } = req('imapflow'));
    ({ simpleParser } = req('mailparser'));
  } catch { log('Mailbox overgeslagen: imapflow/mailparser niet gevonden in /root/herstel.'); return; }
  const client = new ImapFlow({ host: process.env.IMAP_HOST || String(process.env.SMTP_HOST || 'smtp.transip.email').replace(/^smtp\./, 'imap.'), port: Number(process.env.IMAP_PORT || 993), secure: true, auth: { user: process.env.IMAP_USER || process.env.SMTP_USER, pass: process.env.IMAP_PASS || process.env.SMTP_PASS }, logger: false });
  await client.connect();
  let count = 0;
  try {
    const boxes = (await client.list()).filter((box) => !/junk|spam|trash|prullenbak|verwijderd|deleted/i.test(box.path));
    for (const box of boxes) {
      const lock = await client.getMailboxLock(box.path);
      try {
        const uids = await client.search({ or: [{ subject: 'offerte-aanvraag' }, { subject: 'pr3nt-aanvraag' }] }, { uid: true }).catch(() => []);
        if (!uids?.length) continue;
        for await (const message of client.fetch(uids, { source: true, envelope: true }, { uid: true })) {
          const mail = await simpleParser(message.source);
          const html = String(mail.html || '');
          const text = String(mail.text || '');
          const id = idFromText(html) || idFromText(text);
          if (!id) continue;
          const subject = String(mail.subject || '');
          const e = entry(id);
          e.sources.add('mail');
          if (/Nieuwe offerte-aanvraag/i.test(subject)) {
            const rows = {};
            for (const match of html.matchAll(/<tr><td[^>]*>([^<]+)<\/td><td[^>]*>([\s\S]*?)<\/td><\/tr>/g)) rows[match[1].trim()] = match[2].replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
            fill(e.quote, {
              name: rows.Naam, email: rows['E-mail'], phone: rows.Telefoon === '-' ? '' : rows.Telefoon, material: rows.Materiaal, color: rows.Kleur,
              rush: rows.Spoed, description: rows.Omschrijving === '-' ? '' : rows.Omschrijving, portalToken: tokenFromText(html),
              createdAt: mail.date ? mail.date.toISOString() : '', shippingText: rows.Verzendadres,
            });
            count += 1;
          } else if (/aanvraag is ontvangen/i.test(subject)) {
            fill(e.quote, { portalToken: tokenFromText(html), email: mail.to?.value?.[0]?.address || '' });
          }
        }
      } finally { lock.release(); }
    }
  } finally { await client.logout().catch(() => {}); }
  log(`Mailbox: ${count} aanvraagmails gevonden.`);
}

// ---------- 2. Mollie ----------
async function fromMollie() {
  if (!process.env.MOLLIE_API_KEY) { log('Mollie overgeslagen: geen MOLLIE_API_KEY.'); return; }
  let url = 'https://api.mollie.com/v2/payments?limit=250';
  let count = 0;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.MOLLIE_API_KEY}` } });
    if (!res.ok) { log('Mollie fout', res.status, (await res.text()).slice(0, 200)); return; }
    const body = await res.json();
    for (const payment of body._embedded?.payments || []) {
      const id = payment.metadata?.quoteId || idFromText(payment.description);
      if (!id) continue;
      const e = entry(id);
      e.sources.add('mollie');
      count += 1;
      fill(e.quote, { portalToken: tokenFromText(payment.redirectUrl), createdAt: createdFromId(id) || payment.createdAt });
      raise(e, 'accepted');
      if (payment.status === 'paid' || payment.paidAt) {
        const amount = Number(payment.amount?.value || 0) - Number(payment.amountRefunded?.value || 0);
        e.paidAmount = Math.max(e.paidAmount || 0, amount);
        fill(e.quote, { paidAt: payment.paidAt, molliePaymentId: payment.id, acceptedAt: payment.createdAt });
        raise(e, 'paid');
      }
    }
    url = body._links?.next?.href || '';
  }
  log(`Mollie: ${count} betalingen bij orders.`);
}

// ---------- 3. MyParcel ----------
async function fromMyParcel() {
  if (!process.env.MYPARCEL_API_KEY) { log('MyParcel overgeslagen: geen MYPARCEL_API_KEY.'); return; }
  const base = process.env.MYPARCEL_API_BASE || 'https://api.myparcel.nl';
  const auth = `basic ${Buffer.from(process.env.MYPARCEL_API_KEY).toString('base64')}`;
  let count = 0;
  for (let page = 1; page < 50; page += 1) {
    const res = await fetch(`${base}/shipments?page=${page}&size=100`, { headers: { Authorization: auth, Accept: 'application/json;charset=utf-8', 'User-Agent': process.env.MYPARCEL_USER_AGENT || 'Pr3ntPortal/1' } });
    if (!res.ok) { log('MyParcel fout', res.status, (await res.text()).slice(0, 200)); return; }
    const shipments = (await res.json())?.data?.shipments || [];
    if (!shipments.length) break;
    for (const shipment of shipments) {
      const ids = String(shipment.reference_identifier || '').split('+').map((part) => part.trim()).filter((part) => /^(quote|webshop)-/.test(part));
      for (const id of ids) {
        const e = entry(id);
        e.sources.add('myparcel');
        count += 1;
        const r = shipment.recipient || {};
        fill(e.quote, {
          name: r.person, email: r.email, phone: r.phone,
          shipping: { name: r.person, company: r.company || '', street: r.street, houseNumber: [r.number, r.number_suffix].filter(Boolean).join(''), address: [r.street, r.number, r.number_suffix].filter(Boolean).join(' '), postalCode: r.postal_code, city: r.city, country: r.cc === 'NL' ? 'Nederland' : r.cc },
          myParcelShipmentId: String(shipment.id), myParcelCreatedAt: shipment.created, myParcelBarcode: shipment.barcode || '',
          trackingCode: shipment.barcode || '', myParcelCarrier: shipment.carrier_id,
        });
        const status = Number(shipment.status) || 0;
        if (status >= 7 && status < 10) { raise(e, 'delivered'); fill(e.quote, { deliveredAt: shipment.modified, shippedAt: shipment.modified }); }
        else if (status >= 3 || shipment.barcode) { raise(e, 'shipped'); fill(e.quote, { shippedAt: shipment.modified || shipment.created }); }
        else raise(e, 'ready_to_ship');
      }
    }
  }
  log(`MyParcel: ${count} zendingen bij orders.`);
}

// ---------- 4. Website (webshoporders) ----------
async function fromWebsite() {
  const { cmsReady, get } = await import('../src/cms/client.js');
  if (!cmsReady()) { log('Website overgeslagen: geen CMS_TOKEN.'); return; }
  const { quoteFromWebshopOrder, readSyncState } = await import('../src/webshopsync.js');
  const sync = await readSyncState();
  const { orders = [] } = await get('orders');
  let count = 0;
  for (const listed of orders) {
    const state = sync.orders[String(listed.id)] || {};
    if (listed.kind === 'filament' && listed.paid_at) {
      const { order: full } = await get(`orders/${encodeURIComponent(listed.id)}`);
      const quote = quoteFromWebshopOrder(full, full.paid_at || full.created_at);
      const e = entry(state.quoteId || quote.id);
      e.sources.add('website');
      delete quote.id; delete quote.portalToken; delete quote.messages;
      fill(e.quote, quote);
      raise(e, quote.trackingCode ? 'shipped' : /verzonden|shipped/i.test(listed.status) ? 'shipped' : /afgerond|geleverd|delivered|completed/i.test(listed.status) ? 'delivered' : 'paid');
      count += 1;
    } else if (state.quoteId) {
      const e = entry(state.quoteId);
      e.sources.add('website');
      const c = listed.customer || {};
      fill(e.quote, { source: 'website-reserve', webshopOrderId: String(listed.id), name: c.name, email: c.email, phone: c.phone, createdAt: listed.created_at });
      count += 1;
    }
  }
  log(`Website: ${count} orders gekoppeld.`);
}

// ---------- 5. Wat er nog op de server staat ----------
async function fromServer() {
  let names = [];
  try { names = await readdir(path.join(dataDir, 'claims')); } catch { /* geen claims */ }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const claim = await readJson(path.join(dataDir, 'claims', name), null);
    if (!claim?.id || !claim.producer) continue;
    const e = entry(String(claim.id));
    e.sources.add('claim');
    fill(e.quote, { producer: claim.producer, producerAcceptedAt: claim.at, producerFee: claim.fee?.total ? claim.fee : undefined });
    e.claimed = true;
  }
  const reminders = await readJson(path.join(dataDir, 'quote-reminders.json'), { quotes: {} });
  for (const [id, item] of Object.entries(reminders.quotes || {})) {
    const e = entry(id);
    e.sources.add('herinneringen');
    // Precies dezelfde quoteSentAt als in de herinneringen: dan herkent die module de offerte en stuurt hij niets dubbel.
    if (item.sentAt) fill(e.quote, { quoteSentAt: item.sentAt });
    raise(e, 'quote_sent');
    if (item.closedAt) e.closedAt = item.closedAt;
  }
  const payouts = await readJson(path.join(dataDir, 'payouts.json'), { payouts: [] });
  for (const payout of payouts.payouts || []) for (const item of payout.orders || []) {
    if (!item?.id) continue;
    const e = entry(String(item.id));
    e.sources.add('uitbetaling');
    fill(e.quote, { producer: payout.producer });
    raise(e, 'shipped');
  }
  let files = [];
  try { files = await readdir(uploadDir); } catch { /* geen uploads */ }
  for (const storedName of files) {
    const id = storedName.match(/^(quote-\d{10,}-[0-9a-f]{8})-(.+)$/);
    if (!id) continue;
    const e = entry(id[1]);
    e.sources.add('bestanden');
    e.files = e.files || [];
    const safeOriginalName = id[2];
    e.files.push({ originalName: safeOriginalName, safeOriginalName, storedName, extension: path.extname(safeOriginalName).toLowerCase(), url: `${baseUrl}/files/${id[1]}/${encodeURIComponent(safeOriginalName)}` });
  }
}

// Wat de order zelf al laat zien (offerte verstuurd, betaald, producent, track & trace).
function ownStatus(quote) {
  if (quote.archivedAt) return quote.status;
  if (quote.deliveredAt) return 'delivered';
  if (quote.shippedAt || String(quote.trackingCode || '').trim()) return 'shipped';
  if (quote.readyAt) return 'ready_to_ship';
  if (quote.producer && (quote.paidAt || quote.source === 'webshop')) return 'print_queue';
  if (quote.paidAt) return 'paid';
  if (quote.acceptedAt || quote.customerAcceptedAt) return 'accepted';
  if (quote.quoteSentAt) return 'quote_sent';
  return quote.status || 'received';
}

// ---------- Samenvoegen ----------
const steps = [['mailbox', fromMailbox], ['Mollie', fromMollie], ['MyParcel', fromMyParcel], ['website', fromWebsite], ['server', fromServer]];
for (const [name, step] of steps) {
  try { await step(); } catch (error) { log(`${name} mislukt:`, error.message); }
}

const currentFile = path.join(dataDir, 'quotes.json');
const current = await readJson(currentFile, []);
const byId = new Map(current.map((quote) => [quote.id, quote]));
const now = new Date().toISOString();
const rebuilt = [];
const report = { teruggezet: 0, bijgewerkt: 0, onbekend: 0, statussen: {} };

for (const [id, e] of found) {
  const quote = e.quote;
  if (e.claimed && rank(e.status) <= rank('paid')) e.status = 'print_queue'; // een producent accepteert alleen betaalde orders
  if (e.files && !quote.files) { quote.files = e.files; quote.fileOriginalName = e.files.map((f) => f.originalName).join(', '); quote.fileStoredName = e.files[0].storedName; quote.fileUrl = e.files[0].url; }
  if (e.paidAmount && !quote.quoteLines) quote.quoteLines = [{ label: 'Offertebedrag', description: 'Hersteld uit Mollie (betaald bedrag incl. btw)', qty: '1', unit: exVat(e.paidAmount) }];
  const existing = byId.get(id);
  if (existing) {
    // Bestaande order: niets overschrijven, alleen aanvullen en de status vooruit zetten als de bronnen dat laten zien.
    const before = existing.status;
    fill(existing, { ...quote, messages: undefined });
    if (rank(e.status) > rank(existing.status)) existing.status = e.status;
    const own = ownStatus(existing);
    if (rank(own) > rank(existing.status)) existing.status = own;
    if (existing.status !== before) { report.bijgewerkt += 1; log(`  ${id}: ${before} -> ${existing.status} (${[...e.sources].join(', ')})`); }
    continue;
  }
  if ([...e.sources].every((source) => source === 'bestanden')) continue; // alleen een los bestand: te weinig
  quote.status = e.closedAt ? 'archived' : e.status;
  if (e.closedAt) { quote.archivedAt = e.closedAt; quote.previousStatus = 'quote_sent'; quote.deleteAfter = new Date(Date.now() + 365 * 86400000).toISOString(); }
  quote.createdAt = quote.createdAt || now;
  quote.updatedAt = now;
  quote.requestType = quote.requestType || (quote.files?.length ? '3d_file' : 'no_model');
  quote.material = quote.material || 'PLA';
  quote.messages = [];
  quote.recovered = { at: now, sources: [...e.sources] };
  quote.internalNote = `Hersteld op 23-12-2026 na dataverlies, uit: ${[...e.sources].join(', ')}. Controleer prijs en gegevens.`;
  if (!quote.portalToken) { const { randomUUID } = await import('node:crypto'); quote.portalToken = randomUUID(); quote.recovered.newPortalLink = true; }
  // Betaald maar van niemand: dan zou hij als nieuwe order bij alle producenten verschijnen. Eerst zelf bekijken.
  if (quote.status === 'paid' && !quote.producer) { quote.producer = 'pr3nt'; quote.internalNote += ' Tijdelijk op producent "pr3nt" gezet zodat producenten hem niet als nieuwe order zien; geef hem vrij als hij nog geprint moet worden.'; report.vastgehouden = (report.vastgehouden || 0) + 1; }
  if (quote.source === 'webshop') quote.webshopPushedStatus = quote.status;
  if (quote.shippingText && !quote.shipping) quote.shipping = { address: quote.shippingText };
  delete quote.shippingText;
  if (rank(quote.status) <= rank('received') && !quote.archivedAt) report.onbekend += 1;
  report.statussen[quote.status] = (report.statussen[quote.status] || 0) + 1;
  report.teruggezet += 1;
  rebuilt.push(quote);
}

const result = [...current, ...rebuilt].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
await writeFile(output, JSON.stringify(result, null, 2));
log(`\nNu ${current.length} orders. Teruggevonden: ${report.teruggezet}`, report.statussen);
log(`Bestaande orders met een betere status: ${report.bijgewerkt}. Teruggevonden zonder bekende status (staan op Nieuw): ${report.onbekend}.`);
log(`Betaald zonder producent, vastgehouden voor jou: ${report.vastgehouden || 0}.`);
log(`Zonder oude klantportaal-link: ${rebuilt.filter((q) => q.recovered.newPortalLink).length}.`);
log(`Totaal straks: ${result.length}. Opgeslagen in ${output}`);
if (!write) { log('Alleen bekeken. Voeg --schrijf toe om het in quotes.json te zetten (app eerst stilzetten).'); process.exit(0); }
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
await copyFile(currentFile, path.join(dataDir, `quotes.voor-herstel-${stamp}.json`));
await writeFile(`${currentFile}.herstel.tmp`, JSON.stringify(result, null, 2));
await rename(`${currentFile}.herstel.tmp`, currentFile);
log(`In quotes.json gezet. De vorige versie staat in data/quotes.voor-herstel-${stamp}.json`);
