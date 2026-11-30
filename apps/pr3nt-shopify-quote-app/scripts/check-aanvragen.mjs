// Overzicht van de aanvragen van de afgelopen dagen, om te zien of er iets ontbreekt in Orders.
// Gebruik: node scripts/check-aanvragen.mjs [dagen]   (standaard 30)
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const days = Number(process.argv[2] || 30);
const from = Date.now() - days * 24 * 3600_000;
const json = async (file, fallback) => { try { return JSON.parse(await readFile(path.join(dataDir, file), 'utf8')); } catch { return fallback; } };

const quotes = await json('quotes.json', []);
const sync = await json('webshop-sync.json', { orders: {} });
const ids = new Set(quotes.map((q) => q.id));
const recent = quotes.filter((q) => new Date(q.createdAt || 0).getTime() >= from);

console.log(`Aanvragen en orders van de afgelopen ${days} dagen in quotes.json: ${recent.length}`);
for (const q of recent) console.log(`  ${String(q.createdAt).slice(0, 16)}  ${q.source || 'formulier'}  ${q.status}${q.archivedAt ? ' (gearchiveerd)' : ''}  ${q.email || '-'}  ${q.id}`);

const lost = Object.entries(sync.orders || {}).filter(([, e]) => e.quoteId && !ids.has(e.quoteId));
console.log(`\nWebsite-orders gemarkeerd als geïmporteerd maar niet in quotes.json: ${lost.length}`);
for (const [id, e] of lost) console.log(`  website-order ${id} -> ${e.quoteId} (gezien ${e.seenAt || '?'})`);
if (sync.lastError) console.log(`\nLaatste fout van de webshop-koppeling: ${sync.lastError}`);

let inbox = [];
try { inbox = (await readdir(path.join(dataDir, 'quote-inbox'))).filter((n) => n.endsWith('.json')); } catch {}
const missing = inbox.map((n) => n.slice(0, -5)).filter((id) => !ids.has(id));
console.log(`\nIn de inbox maar (nog) niet in quotes.json: ${missing.length}${missing.length ? ` (${missing.join(', ')})` : ''}`);
