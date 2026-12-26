// Welke 'bijna op'-spoelen iemand al heeft gezien. Na een bezoek aan Filament telt de melding in het menu niet meer mee;
// alleen een spoel die daarna (opnieuw) bijna op raakt, geeft weer een melding.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from '../paths.js';
import { writeJsonFile } from '../data/jsonfile.js';

const seenFile = path.join(dataDir, 'filament-seen.json');

export function stockKey(row = {}) {
  return [row.worker, row.type, row.color, row.supplier].map((value) => String(value || '').trim().toLowerCase()).join('|');
}

export async function readSeen() {
  try {
    const data = JSON.parse(await readFile(seenFile, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

// Bewaar precies de spoelen die nu bijna op zijn: wordt er een aangevuld en raakt hij later weer op, dan meldt hij zich opnieuw.
export async function markSeen(username = '', rows = []) {
  const user = String(username || '').toLowerCase();
  if (!user) return;
  const data = await readSeen();
  const keys = rows.map(stockKey).sort();
  if (JSON.stringify(data[user] || []) === JSON.stringify(keys)) return;
  data[user] = keys;
  await writeJsonFile(seenFile, data);
}
