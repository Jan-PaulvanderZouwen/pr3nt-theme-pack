import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readQuotesFile, writeQuotesFile } from '../data/quotesfile.js';
import { dataDir } from '../paths.js';

function money(value) {
  const number = Number(String(value || '0').replace(',', '.'));
  return Number.isFinite(number) ? number : 0;
}

function fmt(value) {
  return money(value).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function setting(name, fallback) {
  const value = money(process.env[name]);
  return value > 0 ? value : fallback;
}

function quoteLines(quote = {}) {
  if (Array.isArray(quote.quoteLines) && quote.quoteLines.length) return quote.quoteLines;
  if (quote.quoteAmount) return [{ label: 'Offertebedrag', qty: '1', unit: quote.quoteAmount }];
  return [];
}

function lineTotal(line = {}) {
  return money(line.qty || 1) * money(line.unit || 0);
}

function quoteSubtotal(quote = {}) {
  return quoteLines(quote).reduce((sum, line) => sum + lineTotal(line), 0);
}

function labelIncludes(line = {}, words = []) {
  const text = `${line.label || ''} ${line.description || ''}`.toLowerCase();
  return words.some((word) => text.includes(word));
}

function sumQty(quote, words) {
  return quoteLines(quote).filter((item) => labelIncludes(item, words)).reduce((sum, item) => sum + money(item.qty || item.quantity || 0), 0);
}

const gramWords = ['fillament', 'filament', 'materiaal', 'gram'];
const hourWords = ['print-uren', 'printuren', 'print uren', 'printtijd', 'print time'];

// De offerte rekent bewust ruim (marge op filament en printuren, zie Offerteberekening). Die marge is voor Pr3nt;
// de producent krijgt betaald over wat hij echt print.
function marginFactors() {
  try {
    const saved = JSON.parse(readFileSync(path.join(dataDir, 'autoquote.json'), 'utf8'));
    return { grams: money(saved.gramFactor) || 1.5, hours: money(saved.hourFactor) || 2 };
  } catch {
    return { grams: 1.5, hours: 2 };
  }
}

// Echte slicerwaarden uit de automatische offerte, als elk model berekend kon worden.
function slicerTotals(quote = {}) {
  const files = Array.isArray(quote.autoQuote?.files) ? quote.autoQuote.files : [];
  if (!files.length || files.some((file) => file.error || !(money(file.slicerGrams) > 0))) return null;
  const qty = (file) => Math.max(1, money(file.qty) || 1);
  const grams = files.reduce((sum, file) => sum + money(file.slicerGrams) * qty(file), 0);
  const hours = files.reduce((sum, file) => sum + money(file.slicerHours) * qty(file), 0);
  // Is de offerte na de berekening aangepast (bijvoorbeeld een tweede exemplaar erbij), dan schaalt de vergoeding mee
  // met de filament- en printuurregels zoals ze nu in de offerte staan.
  const autoLines = { quoteLines: Array.isArray(quote.autoQuote?.lines) ? quote.autoQuote.lines : [] };
  const ratio = (words) => {
    const before = sumQty(autoLines, words);
    const now = sumQty(quote, words);
    return before > 0 && now > 0 ? now / before : 1;
  };
  return { grams: grams * ratio(gramWords), hours: hours * ratio(hourWords) };
}

// Grammen en printuren waarover de producent betaald krijgt: de slicer, anders de offerteregels zonder de marge.
function printedAmounts(quote = {}) {
  const slicer = slicerTotals(quote);
  if (slicer) return { ...slicer, source: 'slicer' };
  const factors = marginFactors();
  const grams = sumQty(quote, gramWords);
  const hours = sumQty(quote, hourWords);
  return { grams: grams / factors.grams, hours: hours / factors.hours, source: 'offerte' };
}

export function calculateProductionPrice(quote = {}) {
  const subtotal = quoteSubtotal(quote);
  if (subtotal <= 0) return { amount: 0, hours: 0, grams: 0, subtotal: 0, capped: false };

  const { grams, hours, source } = printedAmounts(quote);
  // Jan-Paul, 27-12-2026: €0,04 per gram, €0,20 per printuur en €1,50 start, over de echte slicerwaarden.
  const hourlyRate = setting('PRODUCTION_HOUR_RATE', 0.20);
  const gramRate = setting('PRODUCTION_GRAM_RATE', 0.04);
  const startFee = setting('PRODUCTION_START_FEE', 1.50);
  const fallbackPercentage = setting('PRODUCTION_FALLBACK_PERCENTAGE', 0.45);
  const maxPercentage = setting('PRODUCTION_MAX_PERCENTAGE', 0.65);

  let calculated = (hours * hourlyRate) + (grams * gramRate) + startFee;
  if (!hours && !grams) calculated = subtotal * fallbackPercentage;

  const maxAmount = subtotal * maxPercentage;
  const amount = Math.max(0, Math.min(calculated, maxAmount));

  return {
    amount,
    hours,
    grams,
    source,
    subtotal,
    hourlyRate,
    gramRate,
    startFee,
    fallbackPercentage,
    maxPercentage,
    capped: calculated > maxAmount,
  };
}

export function applyAutomaticProductionPrice(quote = {}) {
  const current = String(quote.productionAmount || '').trim();
  if (current && quote.productionAmountSource !== 'auto') return false;

  const result = calculateProductionPrice(quote);
  if (result.amount <= 0) return false;

  const nextAmount = fmt(result.amount);
  const changed = quote.productionAmount !== nextAmount || quote.productionAmountSource !== 'auto';
  quote.productionAmount = nextAmount;
  quote.productionAmountSource = 'auto';
  quote.productionHours = String(Math.round(result.hours * 100) / 100 || '');
  quote.productionGrams = String(Math.round(result.grams * 10) / 10 || '');
  quote.productionPricing = {
    subtotal: fmt(result.subtotal),
    hourlyRate: fmt(result.hourlyRate),
    gramRate: fmt(result.gramRate),
    startFee: fmt(result.startFee),
    maxPercentage: result.maxPercentage,
    capped: result.capped,
  };
  return changed;
}

export async function updateMissingProductionPrices() {
  const quotes = await readQuotesFile();

  let changed = false;
  for (const quote of quotes) {
    if (quote.archivedAt) continue;
    if (applyAutomaticProductionPrice(quote)) changed = true;
  }
  if (changed) await writeQuotesFile(quotes);
  return changed;
}

// Na elk opslaan van een order in het beheer: ontbrekende productieprijzen bijwerken (de pagina's doen dit zelf bij het openen).
export function registerProductionPricingRoutes(app) {
  app.use('/admin/quotes', (req, res, next) => {
    if (req.method === 'POST') {
      res.on('finish', () => {
        updateMissingProductionPrices().catch((error) => console.warn('Productieprijs automatisch berekenen mislukt:', error.message));
      });
    }
    next();
  });
}
