// Eén plek om quotes.json te lezen en te schrijven. Veel onderdelen van de app herschrijven dit bestand.
// Schreven ze tegelijk rechtstreeks (of via hetzelfde tijdelijke bestand), dan kon er een stuk oude tekst achter
// de nieuwe lijst blijven staan en was het hele bestand onleesbaar (26-12-2026). Daarom:
//  - schrijven gaat altijd één voor één (wachtrij) via een eigen tijdelijk bestand, dat in één keer wordt omgewisseld;
//  - lezen faalt hard als het bestand onleesbaar is, zodat niemand een lege lijst over alle orders heen schrijft.
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const quotesFilePath = path.join(path.resolve(appRoot, process.env.DATA_DIR || 'data'), 'quotes.json');

let queue = Promise.resolve();
let counter = 0;

export async function readQuotesFile() {
  let raw;
  try {
    raw = await readFile(quotesFilePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let quotes;
  try {
    quotes = JSON.parse(raw);
  } catch (error) {
    console.error('[orders] quotes.json is niet leesbaar; er wordt niets opgeslagen tot dit is opgelost:', error.message);
    throw new Error('Orders konden niet worden gelezen (quotes.json is beschadigd). Zie data/backups/.');
  }
  if (!Array.isArray(quotes)) throw new Error('Orders konden niet worden gelezen (quotes.json is geen lijst).');
  return quotes;
}

export function writeQuotesFile(quotes) {
  if (!Array.isArray(quotes)) return Promise.reject(new Error('writeQuotesFile verwacht een lijst.'));
  const text = JSON.stringify(quotes, null, 2);
  const job = queue.then(async () => {
    counter += 1;
    const temp = `${quotesFilePath}.${process.pid}.${Date.now()}.${counter}.tmp`;
    try {
      await writeFile(temp, text);
      await rename(temp, quotesFilePath);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  });
  queue = job.catch(() => {});
  return job;
}
