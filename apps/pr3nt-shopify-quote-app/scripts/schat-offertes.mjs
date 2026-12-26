// Rekent de laatste aanvragen met een 3D-bestand opnieuw door met de automatische offerte en zet dat naast
// de offerte die er echt is verstuurd. Verandert niets aan de orders en verstuurt geen mail.
// Gebruik (in de app-map): node scripts/schat-offertes.mjs [aantal]   (standaard 8)
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateAutoQuote, readAutoQuoteSettings } from '../src/pricing/autoquote.js';
import { slicerPath } from '../src/pricing/slicer.js';
import { readSettings } from '../src/accounts.js';
import { money, fmt, quoteSubtotalExVat } from '../src/pricing/vat.js';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quotesFile = path.join(path.resolve(appRoot, process.env.DATA_DIR || 'data'), 'quotes.json');
const count = Math.max(1, Number(process.argv[2]) || 8);

const quotes = JSON.parse(await readFile(quotesFile, 'utf8'));
const picked = quotes
  .filter((quote) => quote.source !== 'webshop' && Array.isArray(quote.files) && quote.files.some((file) => /\.(stl|obj|3mf|step|stp)$/i.test(file.storedName || file.originalName || '')))
  .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  .slice(0, count);

const settings = await readAutoQuoteSettings();
const shop = await readSettings().catch(() => ({}));
const sum = (lines, re) => lines.filter((line) => re.test(line.label || '')).reduce((total, line) => total + money(line.qty), 0);
const nl = (value, d = 1) => Number(value).toLocaleString('nl-NL', { maximumFractionDigits: d });

console.log(`Slicer: ${(await slicerPath()) || 'niet gevonden, dus geschat uit het model'}`);
console.log(`${picked.length} aanvragen\n`);
for (const quote of picked) {
  const auto = await calculateAutoQuote(quote, settings, shop);
  const own = Array.isArray(quote.quoteLines) ? quote.quoteLines : [];
  const autoQuote = { quoteLines: auto.lines };
  console.log(`## ${quote.name || quote.email || quote.id} (${String(quote.createdAt || '').slice(0, 10)}, ${quote.material || ''} ${quote.color || ''})`);
  for (const file of auto.files) {
    if (file.error) { console.log(`- ${file.name}: ${file.error}`); continue; }
    const size = file.size ? `${file.size.map((v) => nl(v / 10)).join(' x ')} cm` : 'maat onbekend';
    console.log(`- ${file.name}: ${size}, ${file.gramsEach} g, ${nl(file.hoursEach, 2)} uur${file.qty > 1 ? `, ${file.qty} stuks` : ''}, ${file.support ? 'met' : 'zonder'} support (${file.source})${file.warning ? ` LET OP: ${file.warning}` : ''}`);
  }
  console.log(`  Automatisch: ${nl(sum(auto.lines, /fil+ament/i), 0)} g, ${nl(sum(auto.lines, /print.?ur/i), 2)} uur, pakket ${auto.packageSize || '?'}, € ${fmt(quoteSubtotalExVat(autoQuote))} excl. btw`);
  if (own.length) console.log(`  Jouw offerte: ${nl(sum(own, /fil+ament/i), 0)} g, ${nl(sum(own, /print.?ur/i), 2)} uur, pakket ${quote.packageSize || '?'}, € ${fmt(quoteSubtotalExVat(quote))} excl. btw`);
  else console.log('  Jouw offerte: nog geen regels');
  console.log('');
}
