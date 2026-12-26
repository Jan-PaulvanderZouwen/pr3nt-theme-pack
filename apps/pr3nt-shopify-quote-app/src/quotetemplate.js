import path from 'node:path';
import { calculateProductionPrice } from './productionpricing.js';
import { readQuotesFile, writeQuotesFile } from './quotesfile.js';

// Leest zowel "12,50", "12.50" als "1.234,56" (zo toont de automatische berekening bedragen).
function parseAmount(value = '') {
  let text = String(value || '').replace(/[^0-9,.-]/g, '');
  if (text.includes(',')) text = text.replace(/\./g, '').replace(',', '.');
  const number = Number(text);
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : 0;
}

// Lezen en schrijven via quotesfile.js: veilig bij gelijktijdig schrijven, en nooit een lege lijst bij een kapot bestand.
const readQuotes = readQuotesFile;
const writeQuotes = writeQuotesFile;

export function registerQuoteTemplateRoutes(app) {

  app.use('/admin/quotes/:id', async (req, _res, next) => {
    if (req.method !== 'POST') return next();
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'productionAmount')) return next();
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (quote) {
      const amount = parseAmount(req.body.productionAmount);
      // Alleen een bedrag dat je echt hebt veranderd telt. Zonder 'manual' zag de rest van de app het nog als
      // automatisch: de herberekening na opslaan zette je bedrag terug en de producent zag het oude bedrag.
      if (amount !== parseAmount(quote.productionAmount)) {
        if (amount > 0) {
          quote.productionAmount = amount.toFixed(2).replace('.', ',');
          quote.productionAmountSource = 'manual';
        } else {
          // Leeg gemaakt: weer automatisch laten berekenen.
          quote.productionAmount = '';
          quote.productionAmountSource = 'auto';
        }
        // Al geaccepteerd? Dan staat de vergoeding vast; pas het printdeel aan (verzenden blijft gelijk).
        if (quote.producerFee && quote.producerFee.total) {
          const ship = Math.round(Number(quote.producerFee.ship || 0) * 100) / 100;
          const print = amount > 0 ? amount : calculateProductionPrice({ ...quote, quoteLines: (quote.quoteLines || []).filter((line) => !/verzend|shipping|porto/i.test(`${line.label || ''}`)) }).amount || 0;
          const printRounded = Math.round(print * 100) / 100;
          quote.producerFee = { ...quote.producerFee, print: printRounded, ship, total: Math.round((printRounded + ship) * 100) / 100 };
        }
        quote.updatedAt = new Date().toISOString();
        await writeQuotes(quotes);
      }
    }
    return next();
  });

}
