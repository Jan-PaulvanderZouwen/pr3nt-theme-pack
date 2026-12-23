// Herstelt orders die ten onrechte op "Nieuw" staan.
//
//   node scripts/herstel-orders.mjs                      -> alleen laten zien wat er zou veranderen
//   node scripts/herstel-orders.mjs --uit <backup.json>  -> idem, maar met een oudere quotes.json als bron
//   ... --schrijf                                        -> echt opslaan (maakt eerst data/quotes.voor-herstel-<tijd>.json)
//
// Met --uit: elke order uit de backup komt terug. Orders die er sinds de backup bij kwamen blijven staan.
// Staat een order in beide, dan wint de versie die verder is in het proces; berichten van beide worden samengevoegd.
// Zonder --uit: de status wordt afgeleid uit wat er al op de order staat (offerte verstuurd, betaald, producent, track & trace).
// Zet de app stil (pm2 stop pr3nt-quote-app) voordat je --schrijf gebruikt, en start hem daarna weer.
import { readFileSync, writeFileSync, copyFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const quotesFile = path.join(dataDir, 'quotes.json');
const args = process.argv.slice(2);
const write = args.includes('--schrijf');
const fromIndex = args.indexOf('--uit');
const backupFile = fromIndex >= 0 ? args[fromIndex + 1] : '';

const order = ['received', 'creating_quote', 'quote_sent', 'accepted', 'paid', 'print_queue', 'ready_to_ship', 'shipped', 'delivered'];
const rank = (quote) => (quote?.archivedAt ? -1 : Math.max(0, order.indexOf(quote?.status)));

function lines(quote) { return Array.isArray(quote.quoteLines) ? quote.quoteLines.filter((line) => line && (line.label || line.unit)) : []; }

// Hoe ver is deze order echt, afgaande op de velden?
function derivedStatus(quote) {
  if (quote.deliveredAt) return 'delivered';
  if (quote.shippedAt || String(quote.trackingCode || '').trim()) return 'shipped';
  if (quote.readyAt) return 'ready_to_ship';
  if (quote.producer && (quote.paidAt || quote.source === 'webshop')) return 'print_queue';
  if (quote.paidAt) return 'paid';
  if (quote.acceptedAt || quote.customerAcceptedAt) return 'accepted';
  if (quote.quoteSentAt || lines(quote).length) return 'quote_sent';
  return quote.status || 'received';
}

function mergeMessages(a = [], b = []) {
  const seen = new Set();
  return [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]
    .filter((m) => { const key = `${m?.createdAt}|${m?.from}|${m?.text}`; if (!m || seen.has(key)) return false; seen.add(key); return true; })
    .sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || '')));
}

const current = JSON.parse(readFileSync(quotesFile, 'utf8'));
let result;
const report = [];

if (backupFile) {
  // Gearchiveerde orders waarvan de bewaartermijn voorbij is, waren al terecht weg: die komen niet terug.
  const backup = JSON.parse(readFileSync(path.resolve(backupFile), 'utf8'))
    .filter((q) => !(q.archivedAt && q.deleteAfter && Date.parse(q.deleteAfter) <= Date.now()));
  const now = new Map(current.map((q) => [q.id, q]));
  result = backup.map((old) => {
    const fresh = now.get(old.id);
    now.delete(old.id);
    if (!fresh) { report.push(`${old.id}: terug uit backup (${old.status})`); return old; }
    const pick = rank(fresh) > rank(old) ? fresh : rank(fresh) < rank(old) ? old : (String(fresh.updatedAt || '') >= String(old.updatedAt || '') ? fresh : old);
    const other = pick === fresh ? old : fresh;
    const merged = { ...other, ...pick, messages: mergeMessages(old.messages, fresh.messages) };
    if (pick === old && fresh.status !== old.status) report.push(`${old.id}: ${fresh.status} -> ${old.status} (uit backup)`);
    return merged;
  });
  for (const fresh of now.values()) { result.unshift(fresh); report.push(`${fresh.id}: nieuw sinds de backup, blijft staan (${fresh.status})`); }
} else {
  result = current.map((quote) => {
    if (quote.archivedAt) return quote;
    const status = derivedStatus(quote);
    if (order.indexOf(status) > order.indexOf(quote.status)) { report.push(`${quote.id}: ${quote.status} -> ${status}`); return { ...quote, status }; }
    return quote;
  });
}

console.log(report.join('\n') || 'Niets te herstellen.');
console.log(`\nNu ${current.length} orders, na herstel ${result.length}.`);
if (!write) { console.log('Alleen bekeken. Voeg --schrijf toe om op te slaan.'); process.exit(0); }
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
copyFileSync(quotesFile, path.join(dataDir, `quotes.voor-herstel-${stamp}.json`));
const temp = `${quotesFile}.herstel.tmp`;
writeFileSync(temp, JSON.stringify(result, null, 2));
renameSync(temp, quotesFile);
console.log(`Opgeslagen. De vorige versie staat in data/quotes.voor-herstel-${stamp}.json`);
