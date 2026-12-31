// Overzicht van wat een producent nog tegoed heeft, per order. Verandert niets, schrijft niets en verstuurt geen mail.
// Gebruik (in de app-map):
//   node scripts/uitbetaling-producent.mjs <producent> [ordernummers...] [--extra <map>] [--verwacht 64,32]
// <producent> is (een deel van) de naam, gebruikersnaam of het e-mailadres van het producentaccount.
// Ordernummers zijn de orders die de producent zelf opgeeft; zonder ordernummers worden alle orders van die producent getoond.
// --extra <map> doorzoekt ook een kopie van de data (bijvoorbeeld /root/pr3nt-data-kopie-...), naast data/backups/.
//
// Per order staat erbij waar het bedrag vandaan komt:
//   VASTGELEGD   = bedrag dat bij accepteren is vastgezet (in de order of in data/claims/), dat is wat de producent toen zag
//   HANDMATIG    = door jou in de order ingevuld printbedrag
//   OUD TARIEF   = opnieuw berekend met het tarief dat gold tot 27-12-2026 (€0,06/g, €0,20/u, €2,50 start, over de offerteregels)
// Het nieuwe tarief (sinds PR #69) staat er alleen ter vergelijking bij.
import 'dotenv/config';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from '../src/paths.js';
import { readJsonFile } from '../src/data/jsonfile.js';
import { readQuotesFile } from '../src/data/quotesfile.js';
import { calculateProductionPrice } from '../src/pricing/productionpricing.js';
import { chargedShipping, isPickup } from '../src/shipping/myparcel.js';

const args = process.argv.slice(2);
const extraDirs = [];
let expected = '';
const words = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--extra') { if (args[i + 1]) extraDirs.push(args[i + 1]); i += 1; } else if (args[i] === '--verwacht') { expected = args[i + 1] || ''; i += 1; } else words.push(args[i]);
}
const wanted = words.filter((word) => /^quote-/i.test(word)).map((word) => word.trim());
const search = words.filter((word) => !/^quote-/i.test(word)).join(' ').trim().toLowerCase();
if (!search) { console.log('Gebruik: node scripts/uitbetaling-producent.mjs <producent> [ordernummers...] [--extra <map>]'); process.exit(1); }

const money = (value) => { const number = Number(String(value ?? '0').replace(',', '.')); return Number.isFinite(number) ? number : 0; };
const round = (value) => Math.round(money(value) * 100) / 100;
const euro = (value) => `€ ${round(value).toFixed(2).replace('.', ',')}`;
const day = (value) => (value ? String(value).slice(0, 10) : '?');
const same = (a = '', b = '') => Boolean(a) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

// ---------- Gegevens lezen ----------

const settings = (await readJsonFile(path.join(dataDir, 'work-settings.json'), {})) || {};
const users = Array.isArray(settings.users) ? settings.users : [];
const matches = users.filter((user) => `${user.username} ${user.name || ''} ${user.email || ''} ${user.company || ''}`.toLowerCase().includes(search));
if (matches.length !== 1) {
  console.log(matches.length ? `Meerdere accounts passen bij "${search}":` : `Geen account gevonden met "${search}". Accounts:`);
  (matches.length ? matches : users).forEach((user) => console.log(`  ${user.username} · ${user.name || ''} · ${user.role || ''}`));
  process.exit(1);
}
const account = matches[0];
const who = account.username;

const quotes = await readQuotesFile();
const byId = new Map(quotes.map((quote) => [quote.id, quote]));

const claims = new Map();
try {
  for (const name of await readdir(path.join(dataDir, 'claims'))) {
    if (!name.endsWith('.json')) continue;
    const claim = await readJsonFile(path.join(dataDir, 'claims', name), null).catch(() => null);
    if (claim?.id) claims.set(claim.id, claim);
  }
} catch { /* geen claims-map */ }

const payoutsData = (await readJsonFile(path.join(dataDir, 'payouts.json'), {})) || {};
const payouts = Array.isArray(payoutsData.payouts) ? payoutsData.payouts : [];
const charges = Array.isArray(payoutsData.charges) ? payoutsData.charges : [];

// Oudere versies van elke order uit data/backups/ en eventuele extra mappen: de laatste versie met een producent of vergoeding telt.
const history = new Map();
async function scan(dir, depth = 0) {
  let names = [];
  try { names = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of names) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 2) { await scan(file, depth + 1); continue; }
    if (!/^quotes.*\.json$/.test(entry.name)) continue;
    const list = await readJsonFile(file, []).catch(() => null);
    if (!Array.isArray(list)) continue;
    for (const quote of list) {
      if (!quote?.id) continue;
      const items = history.get(quote.id) || [];
      items.push({ file, quote });
      history.set(quote.id, items);
    }
  }
}
await scan(path.join(dataDir, 'backups'));
for (const dir of extraDirs) await scan(dir);

// ---------- Berekenen ----------

// Tarief zoals het tot 27-12-2026 in de app stond (vóór PR #69): eerste filamentregel x €0,06 + eerste printuurregel x €0,20 + €2,50,
// maximaal 65% van de offerte; geen grammen of uren, dan 45% van de offerte.
function oldPrint(quote = {}) {
  const lines = (Array.isArray(quote.quoteLines) && quote.quoteLines.length ? quote.quoteLines : quote.quoteAmount ? [{ label: 'Offertebedrag', qty: '1', unit: quote.quoteAmount }] : [])
    .filter((line) => !/verzend|shipping|porto/i.test(`${line.label || ''}`));
  const subtotal = lines.reduce((sum, line) => sum + money(line.qty || 1) * money(line.unit || 0), 0);
  if (subtotal <= 0) return { amount: 0, how: 'geen offerteregels' };
  const has = (line, list) => list.some((word) => `${line.label || ''} ${line.description || ''}`.toLowerCase().includes(word));
  const grams = money(lines.find((line) => has(line, ['fillament', 'filament', 'materiaal', 'gram']))?.qty);
  const hours = money(lines.find((line) => has(line, ['print-uren', 'printuren', 'print uren', 'printtijd', 'print time']))?.qty);
  let amount = grams * 0.06 + hours * 0.20 + 2.5;
  let how = `${grams} g x €0,06 + ${hours} u x €0,20 + €2,50`;
  if (!grams && !hours) { amount = subtotal * 0.45; how = `45% van ${euro(subtotal)}`; }
  if (amount > subtotal * 0.65) { amount = subtotal * 0.65; how += ` (afgetopt op 65% van ${euro(subtotal)})`; }
  return { amount: round(amount), how };
}
const shipPart = (quote) => (chargedShipping(quote) && !isPickup(quote) ? (money(process.env.PRODUCTION_SHIP_FEE) || 1.5) : 0);

const newRateFrom = '2026-12-27';
function feeFor(quote, claim, older) {
  if (quote?.producerFee?.total) return { ...quote.producerFee, source: 'VASTGELEGD', how: `vastgezet bij accepteren${quote.producerAcceptedAt ? ` op ${day(quote.producerAcceptedAt)}` : ''}` };
  if (claim?.fee?.total) return { ...claim.fee, source: 'VASTGELEGD', how: `vastgezet bij accepteren op ${day(claim.at)} (data/claims)` };
  const old = older.find((item) => item.quote.producerFee?.total);
  if (old) return { ...old.quote.producerFee, source: 'VASTGELEGD', how: `vastgezet bij accepteren, gevonden in ${path.basename(old.file)}` };
  const base = quote || older[0]?.quote;
  if (!base) return null;
  const manual = base.productionAmountSource !== 'auto' ? money(base.productionAmount) : 0;
  const ship = shipPart(base);
  if (manual) return { print: round(manual), ship, total: round(manual + ship), source: 'HANDMATIG', how: 'printbedrag door jou ingevuld in de order' };
  const note = base.recovered ? ' (order is na het dataverlies herbouwd, offerteregels kunnen afwijken)' : '';
  // Geaccepteerd op of na 27-12-2026: het nieuwe tarief gold toen al.
  const accepted = String(base.producerAcceptedAt || claim?.at || base.createdAt || '');
  if (accepted >= newRateFrom) {
    const lines = (base.quoteLines || []).filter((line) => !/verzend|shipping|porto/i.test(`${line.label || ''}`));
    const calc = calculateProductionPrice({ ...base, quoteLines: lines });
    return { print: round(calc.amount), ship, total: round(calc.amount + ship), source: 'NIEUW TARIEF', how: `geaccepteerd ${day(accepted)}, berekend: ${round(calc.grams)} g x ${euro(calc.gramRate)} + ${round(calc.hours)} u x ${euro(calc.hourlyRate)} + start ${euro(calc.startFee)} (bron: ${calc.source})${note}` };
  }
  const calc = oldPrint(base);
  return { print: calc.amount, ship, total: round(calc.amount + ship), source: 'OUD TARIEF', how: `geaccepteerd ${day(accepted)}, opnieuw berekend: ${calc.how}${note}` };
}
function newFee(quote) {
  if (!quote) return 0;
  const lines = (quote.quoteLines || []).filter((line) => !/verzend|shipping|porto/i.test(`${line.label || ''}`));
  return round(calculateProductionPrice({ ...quote, quoteLines: lines }).amount + shipPart(quote));
}

const paidIn = new Map();
for (const payout of payouts) for (const order of payout.orders || []) paidIn.set(order.id, payout);

const ownIds = [...new Set([...quotes.filter((q) => same(q.producer, who)).map((q) => q.id), ...[...claims.values()].filter((c) => same(c.producer, who)).map((c) => c.id)])];
const extraIds = ownIds.filter((id) => !wanted.includes(id));

console.log(`\nProducent: ${account.name || who} (${who})`);
console.log(`Gelezen: ${quotes.length} orders, ${claims.size} claims, ${payouts.length} uitbetalingen, ${history.size} orders in back-ups${extraDirs.length ? ` (incl. ${extraDirs.join(', ')})` : ''}`);
if (['PRODUCTION_GRAM_RATE', 'PRODUCTION_HOUR_RATE', 'PRODUCTION_START_FEE', 'PRODUCTION_SHIP_FEE'].some((name) => process.env[name])) console.log('Let op: .env bevat PRODUCTION_* tarieven; "nieuw tarief" en de verzendvergoeding gebruiken die.');

const shippedStatuses = new Set(['shipped', 'delivered']);
// Eén order uitzoeken en tonen. Geeft { id, total, source, state } terug; state: open, klaargezet, al betaald, niet verzonden, onbekend.
function show(id, { trustList = false } = {}) {
  const quote = byId.get(id);
  const claim = claims.get(id);
  const older = (history.get(id) || []).filter((item) => item.quote.producer || item.quote.producerFee).reverse();
  const producer = quote?.producer || claim?.producer || older[0]?.quote.producer || '';
  const fee = feeFor(quote, claim, older);
  const payout = paidIn.get(id);
  const base = quote || older[0]?.quote || {};
  const status = quote?.status === 'archived' ? quote.previousStatus : quote?.status;
  console.log(`\n${id} · ${base.name || '(naam onbekend)'} · ${[base.material, base.color].filter(Boolean).join(' ')}`);
  if (!quote) console.log('  NIET in quotes.json' + (older.length ? ', wel in een back-up' : ''));
  console.log(`  status: ${quote?.status || '?'}${quote?.previousStatus ? ` (was ${quote.previousStatus})` : ''} · geaccepteerd: ${day(base.producerAcceptedAt || claim?.at)} · verzonden: ${day(base.shippedAt)} · track & trace: ${base.trackingCode || base.myParcelBarcode || base.barcode || '-'}`);
  console.log(`  producent in de app: ${producer || 'GEEN'}${producer && !same(producer, who) ? '  <-- ANDERE PRODUCENT' : ''}${claim ? ` · claim ${day(claim.at)}${claim.by ? ` door ${claim.by}` : ''}` : ' · geen claim'}`);
  if (!fee) { console.log('  vergoeding: ONBEKEND (order nergens gevonden)'); return { id, total: 0, source: 'ONBEKEND', state: 'onbekend' }; }
  console.log(`  vergoeding: ${euro(fee.total)} = ${euro(fee.print)} printen + ${euro(fee.ship)} verzenden · ${fee.source}: ${fee.how}`);
  const compare = newFee(quote);
  if (fee.source === 'OUD TARIEF' && compare && compare !== round(fee.total)) console.log(`  ter vergelijking, nieuw tarief: ${euro(compare)}`);
  if (payout) console.log(`  AL OPGENOMEN in uitbetaling ${payout.reference} (${payout.status === 'paid' ? `betaald ${day(payout.paidAt)}` : 'klaargezet, nog niet betaald'})`);
  let state = payout ? (payout.status === 'paid' ? 'al betaald' : 'klaargezet') : 'open';
  // Orders uit de lijst van de producent zelf tellen als geleverd (hij zegt ze verzonden te hebben); de rest pas als ze verzonden zijn.
  if (state === 'open' && !trustList && !shippedStatuses.has(status)) { state = 'niet verzonden'; console.log('  NOG NIET VERZONDEN: telt nog niet mee'); }
  if (state === 'open' && trustList && quote && !shippedStatuses.has(status)) console.log('  let op: staat in de app niet op verzonden (wel in de lijst van de producent)');
  return { id, total: round(fee.total), source: fee.source, state };
}

const listed = wanted.length ? (console.log('\n========== Orders uit de lijst van de producent =========='), wanted.map((id) => show(id, { trustList: true }))) : [];
if (extraIds.length) console.log(wanted.length ? '\n========== Overige orders van deze producent ==========' : '\n========== Orders van deze producent ==========');
const others = extraIds.map((id) => show(id)).sort((a, b) => a.id.localeCompare(b.id));

const sum = (list, states) => round(list.filter((row) => states.includes(row.state)).reduce((total, row) => total + row.total, 0));
const line = (row) => console.log(`  ${row.id.padEnd(34)} ${euro(row.total).padStart(9)}  ${row.source.padEnd(12)} ${row.state}`);

const mine = charges.filter((charge) => same(charge.producer, who));
const deducted = new Set(payouts.flatMap((payout) => (payout.charges || []).map((charge) => charge.id)));
const openCharges = mine.filter((charge) => charge.status === 'verstuurd' && !deducted.has(charge.id));
const chargeTotal = round(openCharges.reduce((total, charge) => total + Math.max(0, money(charge.amount) - money(charge.paidOnline)), 0));

console.log('\n---------- Samenvatting ----------');
const listOpen = sum(listed, ['open', 'klaargezet']);
if (listed.length) {
  console.log('A. Lijst van de producent:');
  listed.forEach(line);
  console.log(`   Nog te betalen uit de lijst: ${euro(listOpen)}`);
  if (expected) { const diff = round(listOpen - money(expected)); console.log(`   Producent verwacht:          ${euro(expected)} (verschil ${diff >= 0 ? '+' : '-'}${euro(Math.abs(diff))})`); }
}
const done = others.filter((row) => row.state !== 'niet verzonden');
const later = others.filter((row) => row.state === 'niet verzonden');
const otherOpen = sum(done, ['open', 'klaargezet']);
if (done.length) { console.log(`${listed.length ? 'B. Overige verzonden orders' : 'Verzonden orders'}:`); done.forEach(line); console.log(`   Nog te betalen: ${euro(otherOpen)}`); }
if (mine.length) {
  console.log(`Filament bij Pr3nt besteld: ${mine.map((charge) => `${charge.label} ${euro(charge.amount)} (${charge.status}${deducted.has(charge.id) ? ', al verrekend' : ''})`).join('; ')}`);
  console.log(`Nog te verrekenen filament: -${euro(chargeTotal)}`);
}
console.log(`\nTOTAAL UIT TE BETALEN: ${euro(listOpen + otherOpen - chargeTotal)}`);
if (later.length) { console.log('\nNog in productie (telt pas mee na verzenden):'); later.forEach(line); }
const paidBefore = payouts.filter((payout) => same(payout.producer, who));
if (paidBefore.length) console.log(`\nEerdere uitbetalingen: ${paidBefore.map((payout) => `${payout.reference} ${euro(payout.total)} ${payout.status}`).join('; ')}`);
