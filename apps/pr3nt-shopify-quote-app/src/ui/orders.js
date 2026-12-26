// Afgeleide orderinformatie voor het beheer: labels, groepen, wie is aan zet en wat er wacht.
import { readQuotes } from '../orders/admin.js';
import { readSettings } from '../accounts.js';
import { estimatedPrintHours, chargedShipping, isPickup } from '../shipping/myparcel.js';
import { readFilament, stockRows } from '../production/filament.js';
import { readSeen, stockKey } from '../production/filamentseen.js';
import { money, quoteSubtotalExVat } from '../pricing/vat.js';

export const steps = [
  ['received', 'Nieuw'],
  ['creating_quote', 'Offerte in maak'],
  ['quote_sent', 'Offerte verstuurd'],
  ['accepted', 'Akkoord'],
  ['paid', 'Betaald'],
  ['print_queue', 'Printen'],
  ['ready_to_ship', 'Klaar voor verzending'],
  ['shipped', 'Verzonden'],
  ['delivered', 'Geleverd'],
];

export function stepIndex(status) {
  const index = steps.findIndex(([value]) => value === status);
  return index < 0 ? 0 : index;
}

export function isWaiting(quote) {
  return quote.manualStatus === 'waiting_customer';
}

export function isPaid(quote) {
  return Boolean(quote.paidAt) || stepIndex(quote.status) >= stepIndex('paid');
}

export function isAccepted(quote) {
  return Boolean(quote.acceptedAt || quote.customerAcceptedAt) || stepIndex(quote.status) >= stepIndex('accepted');
}

export function isRush(quote) {
  return String(quote.rush || '').toLowerCase().startsWith('j');
}

export function statusText(quote) {
  if (quote.archivedAt) return 'Gearchiveerd';
  if (isWaiting(quote)) return 'Wacht op klant';
  if (quote.status === 'paid') return quote.scheduledStartAt ? 'Ingepland' : 'Betaald, inplannen';
  if (isAccepted(quote) && !isPaid(quote)) return 'Wacht op betaling';
  return steps[stepIndex(quote.status)][1];
}

// Kleur van het statuslabel: oranje = jij bent aan zet, blauw = de klant, groen = loopt.
export function statusTone(quote) {
  if (isWaiting(quote)) return 'act';
  const status = quote.status || 'received';
  if (['received', 'creating_quote', 'ready_to_ship'].includes(status)) return 'wait';
  if (status === 'paid' && !quote.scheduledStartAt) return 'wait';
  if (['quote_sent', 'accepted'].includes(status)) return 'act';
  if (['paid', 'print_queue'].includes(status)) return 'ok';
  return '';
}

export function statusPill(quote) {
  return `<span class="pill ${statusTone(quote)}">${statusText(quote)}</span>`;
}

// Tabbladen op de orderpagina.
export const groups = [
  ['actief', 'Actief'],
  ['nieuw', 'Nieuw'],
  ['offerte', 'Offerte'],
  ['maak', 'In de maak'],
  ['verzenden', 'Verzenden'],
  ['afgerond', 'Afgerond'],
];

export function groupsOf(quote) {
  const status = quote.status || 'received';
  const list = [];
  if (!['shipped', 'delivered'].includes(status)) list.push('actief');
  if (['received', 'creating_quote'].includes(status) || (status === 'quote_sent' && quoteSubtotalExVat(quote) <= 0)) list.push('nieuw');
  else if (['quote_sent', 'accepted'].includes(status)) list.push('offerte');
  if (['paid', 'print_queue'].includes(status)) list.push('maak');
  if (status === 'ready_to_ship') list.push('verzenden');
  if (['shipped', 'delivered'].includes(status)) list.push('afgerond');
  if (waitsForReply(quote)) list.push('berichten');
  return list;
}

const systemPattern = /betaallink|mollie|myparcel|verzendlabel|offerte is verstuurd|wacht op klantreactie|gearchiveerd|status bijgewerkt|herinnering gemaild|offerte gesloten/i;

export function isSystemMessage(message = {}) {
  return message.from !== 'klant' && systemPattern.test(String(message.text || ''));
}

export function conversation(quote) {
  return (Array.isArray(quote.messages) ? quote.messages : []).filter((message) => message && message.text);
}

// Automatische klantregels (akkoord, review) zijn geen vraag: daar hoef je niet op te antwoorden.
const customerAutoPattern = /^(ik ga akkoord met de offerte|review \(\d\/5\))/i;

// Telt dit bericht van pr3nt als antwoord? Berichten die jij of een producent typt wel, automatische regels niet.
function isReply(message = {}) {
  if (message.from === 'klant') return false;
  return Boolean(message.manual || message.producer) || !isSystemMessage(message);
}

// De klant wacht op antwoord als zijn laatste vraag nieuwer is dan het laatste antwoord én nog niet gelezen is.
// Gelezen = je hebt de order geopend nadat het bericht binnenkwam (messagesReadAt, gezet in adminview.js).
export function waitsForReply(quote, { ignoreRead = false } = {}) {
  const messages = conversation(quote);
  const question = [...messages].reverse().find((message) => message.from === 'klant' && !customerAutoPattern.test(String(message.text || '').trim()));
  if (!question) return false;
  const asked = new Date(question.createdAt || 0).getTime();
  const answered = messages.filter(isReply).some((message) => new Date(message.createdAt || 0).getTime() >= asked);
  if (answered) return false;
  if (!ignoreRead && quote.messagesReadAt && new Date(quote.messagesReadAt).getTime() >= asked) return false;
  if (!['shipped', 'delivered'].includes(quote.status)) return true;
  return Date.now() - asked < 1000 * 60 * 60 * 24 * 7;
}

export function lastActivity(quote) {
  const times = [quote.createdAt, quote.updatedAt, ...conversation(quote).map((message) => message.createdAt)].map((value) => new Date(value || 0).getTime()).filter(Boolean);
  return times.length ? new Date(Math.max(...times)).toISOString() : '';
}

export function needsQuote(quote) {
  return ['received', 'creating_quote'].includes(quote.status || 'received') || (quote.status === 'quote_sent' && quoteSubtotalExVat(quote) <= 0);
}

// Betaald, maar nog door niemand opgepakt (geen producent).
export function needsPlanning(quote) {
  return quote.status === 'paid' && !quote.producer;
}

export function productionOrders(quotes) {
  return quotes.filter((quote) => !quote.archivedAt && ['paid', 'print_queue', 'ready_to_ship'].includes(quote.status));
}

export function printHours(quote) {
  return money(quote.estimatedPrintHours || estimatedPrintHours(quote));
}

export const lowStockGrams = 300;

// Alles wat de zijbalk nodig heeft: tellers en printers.
export async function adminContext(user, preloaded = {}) {
  const [quotes, settings, filament, seen] = await Promise.all([
    preloaded.quotes || readQuotes(),
    preloaded.settings || readSettings(),
    preloaded.filament || readFilament(),
    readSeen(),
  ]);
  const active = quotes.filter((quote) => !quote.archivedAt);
  const ordersWaiting = active.filter((quote) => needsQuote(quote) || waitsForReply(quote) || quote.status === 'ready_to_ship').length;
  const toPlan = active.filter(needsPlanning).length;
  const stock = stockRows(filament, quotes, settings, user || { role: 'admin' });
  const openRequests = filament.requests.filter((request) => request.status === 'aangevraagd' && (user?.role === 'admin' || request.worker === user?.username)).length;
  // Alleen spoelen die bijna op zijn én die je nog niet op de filamentpagina hebt gezien.
  const seenKeys = new Set(seen[String(user?.username || '').toLowerCase()] || []);
  const low = stock.filter((row) => row.deliveredGrams > 0 && row.availableGrams < lowStockGrams && !seenKeys.has(stockKey(row))).length;
  return {
    quotes,
    settings,
    filament,
    counts: {
      orders: ordersWaiting, work: toPlan, filament: user?.role === 'admin' ? openRequests + low : low,
      // Klaar gemeld, klant betaalde verzending, maar nog geen label: dat wacht op jou bij Verzenden.
      ship: active.filter((quote) => quote.status === 'ready_to_ship' && chargedShipping(quote) && !isPickup(quote) && !quote.myParcelShipmentId && !String(quote.trackingCode || '').trim()).length,
    },
  };
}
