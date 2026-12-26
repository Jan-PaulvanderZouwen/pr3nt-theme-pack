// Eén plek om quotes.json te lezen en te schrijven. Veel onderdelen van de app herschrijven dit bestand.
// Schreven ze tegelijk rechtstreeks (of via hetzelfde tijdelijke bestand), dan kon er een stuk oude tekst achter
// de nieuwe lijst blijven staan en was het hele bestand onleesbaar (26-12-2026). Daarom gaat alles via jsonfile.js:
// schrijven één voor één en in één keer omgewisseld, lezen faalt hard als het bestand onleesbaar is.
import path from 'node:path';
import { readJsonFile, writeJsonFile } from './jsonfile.js';
import { dataDir } from '../paths.js';

export const quotesFilePath = path.join(dataDir, 'quotes.json');

export async function readQuotesFile() {
  const quotes = await readJsonFile(quotesFilePath, []);
  if (!Array.isArray(quotes)) throw new Error('Orders konden niet worden gelezen (quotes.json is geen lijst).');
  return quotes;
}

export function writeQuotesFile(quotes) {
  if (!Array.isArray(quotes)) return Promise.reject(new Error('writeQuotesFile verwacht een lijst.'));
  return writeJsonFile(quotesFilePath, quotes);
}
