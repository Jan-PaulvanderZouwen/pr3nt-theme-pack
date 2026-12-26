// Track & trace uit MyParcel: haalt elke paar minuten barcode en status op van zendingen die nog lopen.
// - Barcode bekend: meteen als track & trace op de order, zodat de klant hem in het portaal ziet.
// - Vervoerder heeft het pakket gescand: order gaat vanzelf op Verzonden en de klant krijgt de verzendmail.
// - Afgeleverd: order gaat op Geleverd.
// Zo hoeft niemand nog codes over te plakken. Zet TRACKING_SYNC=off in .env om dit uit te zetten.
import { readQuotes, writeQuotes } from '../orders/admin.js';
import { shipmentInfo, fillTrackingFromMyParcel } from './myparcel.js';
import { carrierInfo } from './packages.js';
import { producerFee } from '../producers/producers.js';
import { sendCustomerMail } from '../orders/statusmails.js';

const open = new Set(['paid', 'print_queue', 'ready_to_ship', 'shipped']);
const maxAgeDays = 30;

// Welke orders moeten we nog volgen? Lopende orders met een zending; verzonden orders tot ze geleverd zijn.
export function needsTracking(quote = {}, now = Date.now()) {
  if (quote.archivedAt || !quote.myParcelShipmentId || !open.has(quote.status)) return false;
  const since = Date.parse(quote.shippedAt || quote.myParcelCreatedAt || quote.updatedAt || '') || now;
  return now - since < maxAgeDays * 86400000;
}

// Past de MyParcel-info toe op één order. Geeft terug wat er veranderde: 'shipped', 'delivered', 'tracking' of ''.
export function applyTracking(quote, info, now = new Date().toISOString()) {
  if (!info) return '';
  let change = '';
  if (info.barcode && quote.myParcelBarcode !== info.barcode) { quote.myParcelBarcode = info.barcode; change = 'tracking'; }
  if (info.carrier && !quote.myParcelCarrier) quote.myParcelCarrier = carrierInfo(info.carrier).code;
  if (fillTrackingFromMyParcel(quote, { anyStatus: true })) change = 'tracking';
  if (info.status >= 7 && quote.status === 'shipped') {
    quote.status = 'delivered';
    quote.deliveredAt = now;
    change = 'delivered';
  } else if (info.status >= 3 && quote.status !== 'shipped' && quote.status !== 'delivered') {
    quote.status = info.status >= 7 ? 'delivered' : 'shipped';
    quote.shippedAt = quote.shippedAt || now;
    if (quote.status === 'delivered') quote.deliveredAt = now;
    if (quote.producer && !quote.producerFee?.total) quote.producerFee = producerFee(quote);
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    quote.messages.push({ from: 'pr3nt', text: 'De vervoerder heeft het pakket gescand; de order staat nu vanzelf op Verzonden.', createdAt: now });
    change = 'shipped';
  }
  if (change) quote.updatedAt = now;
  return change;
}

let running = false;
export async function syncTracking() {
  if (running || !process.env.MYPARCEL_API_KEY) return { skipped: true };
  running = true;
  try {
    const now = Date.now();
    const watched = (await readQuotes()).filter((quote) => needsTracking(quote, now));
    if (!watched.length) return { checked: 0 };
    const info = await shipmentInfo(watched.map((quote) => quote.myParcelShipmentId));
    // Opnieuw inlezen vlak voor het schrijven, zodat we niets overschrijven wat intussen veranderde.
    const latest = await readQuotes();
    const changed = [];
    latest.forEach((quote) => {
      if (!needsTracking(quote, now)) return;
      const change = applyTracking(quote, info.get(String(quote.myParcelShipmentId).replace(/\D/g, '')));
      if (change) changed.push([quote, change]);
    });
    if (changed.length) await writeQuotes(latest);
    changed.filter(([quote, change]) => change === 'shipped' && quote.email).forEach(([quote]) => sendCustomerMail(quote, 'Je print is verzonden', 'Je pakket is verzonden. De track & trace staat in je klantportaal.', 'Bekijk verzending').catch((error) => console.warn('Verzendmail niet verstuurd:', error.message)));
    if (changed.length) console.log(`[track&trace] ${changed.map(([quote, change]) => `${quote.id}:${change}`).join(', ')}`);
    return { checked: watched.length, changed: changed.length };
  } catch (error) {
    console.warn('[track&trace] MyParcel niet bereikbaar:', String(error.message).slice(0, 200));
    return { error: error.message };
  } finally {
    running = false;
  }
}

export function startTrackingSync() {
  if (String(process.env.TRACKING_SYNC || 'on').toLowerCase() === 'off') return;
  const minutes = Math.max(2, Number(process.env.TRACKING_SYNC_MINUTES || 10) || 10);
  setTimeout(() => syncTracking(), 60_000).unref?.();
  setInterval(() => syncTracking(), minutes * 60_000).unref?.();
}
