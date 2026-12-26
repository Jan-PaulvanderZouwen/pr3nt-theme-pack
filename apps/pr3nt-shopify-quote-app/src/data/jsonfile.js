// Veilig lezen en schrijven van de JSON-bestanden in data/ (orders, accounts, uitbetalingen, filament, instellingen).
// Twee regels, allebei geleerd van het dataverlies in december 2026:
//  - Schrijven gaat per bestand één voor één (wachtrij), via een eigen tijdelijk bestand dat in één keer wordt
//    omgewisseld. Een herstart, volle schijf of twee gelijktijdige opslagen laten zo nooit een half bestand achter.
//  - Lezen valt alleen terug op de standaardwaarde als het bestand nog niet bestaat. Is het bestand onleesbaar,
//    dan volgt een fout, zodat niemand een lege lijst over de echte gegevens heen schrijft.
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const queues = new Map();
let counter = 0;

export async function readJsonFile(file, fallback) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error(`[data] ${path.basename(file)} is niet leesbaar; er wordt niets opgeslagen tot dit is opgelost:`, error.message);
    throw new Error(`${path.basename(file)} is beschadigd en kon niet worden gelezen. Zie data/backups/ of de dagelijkse back-up.`);
  }
}

export function writeJsonFile(file, data) {
  const text = JSON.stringify(data, null, 2);
  const previous = queues.get(file) || Promise.resolve();
  const job = previous.then(async () => {
    counter += 1;
    const temp = `${file}.${process.pid}.${Date.now()}.${counter}.tmp`;
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, text);
      await rename(temp, file);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  });
  const settled = job.catch(() => {});
  queues.set(file, settled);
  // Wachtrij opruimen zodra er niets meer achter staat, zodat de Map niet blijft groeien.
  settled.then(() => { if (queues.get(file) === settled) queues.delete(file); });
  return job;
}
