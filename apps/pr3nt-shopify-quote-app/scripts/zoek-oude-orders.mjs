// Zoekt oude versies van orders op de schijf zelf. quotes.json werd steeds opnieuw geschreven; de oude inhoud
// blijft vaak nog op vrijgekomen plekken van de schijf staan tot iets anders daar overheen schrijft.
// Dit script leest alleen (de schijf wordt niet aangepast) en schrijft het resultaat naar één bestand.
//
//   node scripts/zoek-oude-orders.mjs /dev/vda1 /root/gevonden-orders.json
//
// Per order bewaart het de versie die het verst in het proces is (daarna: meeste berichten, laatst bijgewerkt).
import { openSync, readSync, fstatSync, writeFileSync, closeSync } from 'node:fs';
import { execSync } from 'node:child_process';

const device = process.argv[2] || '/dev/vda1';
const output = process.argv[3] || '/root/gevonden-orders.json';
const chunk = 64 * 1024 * 1024;
const overlap = 2 * 1024 * 1024;
const maxObject = overlap - 1024;
// Aanvragen heten quote-..., webshoporders webshop-...; oudere orders kunnen een ander id hebben, dus breed zoeken.
const markers = [Buffer.from('"id": "'), Buffer.from('"id":"')];
const statuses = new Set(['received', 'creating_quote', 'quote_sent', 'accepted', 'paid', 'print_queue', 'ready_to_ship', 'shipped', 'delivered', 'archived']);
const order = ['received', 'creating_quote', 'quote_sent', 'accepted', 'paid', 'print_queue', 'ready_to_ship', 'shipped', 'delivered'];

let size = 0;
const fd = openSync(device, 'r');
try { size = fstatSync(fd).size; } catch { /* blokapparaat */ }
if (!size) { try { size = Number(execSync(`blockdev --getsize64 ${device}`).toString().trim()); } catch { size = 0; } }
if (!size) { console.error('Kan de grootte van', device, 'niet bepalen.'); process.exit(1); }

const best = new Map();
const versions = new Map();
const rank = (q) => Math.max(0, order.indexOf(q.status)) * 1e6 + (q.archivedAt ? 5e5 : 0) + Math.min((q.messages || []).length, 9999) * 10;
function keep(quote) {
  if (!quote || typeof quote.id !== 'string' || !statuses.has(quote.status) || !quote.createdAt) return;
  if (!(quote.email || quote.name || quote.portalToken || Array.isArray(quote.messages))) return;
  versions.set(quote.id, (versions.get(quote.id) || 0) + 1);
  const old = best.get(quote.id);
  if (!old || rank(quote) > rank(old) || (rank(quote) === rank(old) && String(quote.updatedAt || '') > String(old.updatedAt || ''))) best.set(quote.id, quote);
}

// Vanaf de '{' het hele object pakken, met strings en escapes goed meegeteld.
function objectAt(buf, start) {
  let depth = 0; let inString = false; let escape = false;
  const end = Math.min(buf.length, start + maxObject);
  for (let i = start; i < end; i += 1) {
    const c = buf[i];
    if (inString) { if (escape) escape = false; else if (c === 92) escape = true; else if (c === 34) inString = false; continue; }
    if (c === 34) inString = true;
    else if (c === 123) depth += 1;
    else if (c === 125) { depth -= 1; if (depth === 0) return buf.subarray(start, i + 1); }
    else if (c === 0) return null;
  }
  return null;
}

const buf = Buffer.alloc(chunk + overlap);
let position = 0;
let lastLog = 0;
const started = Date.now();
while (position < size) {
  const length = Math.min(chunk + overlap, size - position);
  const read = readSync(fd, buf, 0, length, position);
  if (!read) break;
  const view = buf.subarray(0, read);
  for (const marker of markers) {
    let at = view.indexOf(marker);
    while (at >= 0) {
      // Het begin van het object: de dichtstbijzijnde '{' ervoor (alleen spaties/regeleinden ertussen).
      let open = at - 1;
      while (open >= 0 && (view[open] === 32 || view[open] === 10 || view[open] === 13 || view[open] === 9)) open -= 1;
      if (open >= 0 && view[open] === 123) {
        const raw = objectAt(view, open);
        if (raw) { try { keep(JSON.parse(raw.toString('utf8'))); } catch { /* half overschreven */ } }
      }
      at = view.indexOf(marker, at + marker.length);
    }
  }
  position += chunk;
  if (Date.now() - lastLog > 15000) {
    lastLog = Date.now();
    console.log(`${Math.round((position / size) * 100)}% gelezen, ${best.size} orders gevonden (${Math.round((Date.now() - started) / 1000)} s)`);
  }
}
closeSync(fd);

const list = [...best.values()].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
writeFileSync(output, JSON.stringify(list, null, 2));
const count = {};
list.forEach((q) => { count[q.status] = (count[q.status] || 0) + 1; });
console.log(`\nKlaar: ${list.length} orders gevonden`, count);
console.log('Oudste:', list.at(-1)?.createdAt, '· nieuwste:', list[0]?.createdAt);
console.log('Opgeslagen in', output);
