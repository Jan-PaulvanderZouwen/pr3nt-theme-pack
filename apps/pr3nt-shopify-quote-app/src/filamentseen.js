// Welke 'bijna op'-spoelen iemand al heeft gezien. Na een bezoek aan Filament telt de melding in het menu niet meer mee;
// alleen een spoel die daarna (opnieuw) bijna op raakt, geeft weer een melding.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seenFile = path.join(path.resolve(appRoot, process.env.DATA_DIR || 'data'), 'filament-seen.json');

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
  await writeFile(seenFile, JSON.stringify(data, null, 2));
}
