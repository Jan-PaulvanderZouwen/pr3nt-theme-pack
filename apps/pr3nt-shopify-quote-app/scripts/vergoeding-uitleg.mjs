// Laat zien hoe de producentvergoeding van een order is opgebouwd. Verandert niets en verstuurt geen mail.
// Gebruik (in de app-map): node scripts/vergoeding-uitleg.mjs <naam of ordernummer>
import 'dotenv/config';
import { readQuotesFile } from '../src/data/quotesfile.js';
import { calculateProductionPrice } from '../src/pricing/productionpricing.js';
import { producerFee } from '../src/producers/producers.js';

const search = process.argv.slice(2).join(' ').trim().toLowerCase();
if (!search) { console.log('Gebruik: node scripts/vergoeding-uitleg.mjs <naam of ordernummer>'); process.exit(1); }

const euro = (value) => `€ ${Number(value || 0).toFixed(2).replace('.', ',')}`;
const quotes = (await readQuotesFile()).filter((quote) => `${quote.id} ${quote.name || ''} ${quote.email || ''}`.toLowerCase().includes(search));
if (!quotes.length) console.log(`Geen order gevonden met "${search}".`);

for (const quote of quotes.slice(-5)) {
  const printLines = (quote.quoteLines || []).filter((line) => !/verzend|shipping|porto/i.test(`${line.label || ''}`));
  const calc = calculateProductionPrice({ ...quote, quoteLines: printLines });
  const fee = producerFee(quote);
  console.log(`\nOrder ${quote.id} · ${quote.name || ''} · status ${quote.status}${quote.producer ? ` · producent ${quote.producer}` : ''}`);
  for (const line of quote.quoteLines || []) console.log(`  regel: ${line.label} ${line.description ? `(${line.description}) ` : ''}${line.qty} x ${line.unit}`);
  console.log(`  slicer: ${(quote.autoQuote?.files || []).map((file) => `${file.name || 'model'} ${file.slicerGrams ?? '?'} g / ${file.slicerHours ?? '?'} u x${file.qty || 1}${file.error ? ` (fout: ${file.error})` : ''}`).join(', ') || 'geen'}`);
  if (quote.producerFee?.total) console.log(`  VASTGEZET bij accepteren: ${euro(quote.producerFee.print)} printen + ${euro(quote.producerFee.ship)} verzenden`);
  if (quote.productionAmountSource !== 'auto' && quote.productionAmount) console.log(`  HANDMATIG ingevuld bedrag: ${quote.productionAmount}`);
  const how = !calc.hours && !calc.grams ? `geen grammen/uren gevonden, dus ${Math.round(calc.fallbackPercentage * 100)}% van de prijs` : `${calc.grams.toFixed(1)} g x ${euro(calc.gramRate)} + ${calc.hours.toFixed(2)} u x ${euro(calc.hourlyRate)} + start ${euro(calc.startFee)} (bron: ${calc.source})`;
  console.log(`  berekening nu: ${how} = ${euro(calc.amount)}${calc.capped ? ` (afgetopt op ${Math.round(calc.maxPercentage * 100)}%)` : ''}`);
  console.log(`  producent krijgt: ${euro(fee.total)} (${euro(fee.print)} printen + ${euro(fee.ship)} verzenden)`);
}
