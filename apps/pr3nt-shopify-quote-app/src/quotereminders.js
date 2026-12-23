// Offerteherinneringen: reageert een klant niet op een verstuurde offerte, dan
// - na 3 dagen een herinnering per mail,
// - na 7 dagen nog één,
// - na 10 dagen zonder reactie sluiten we de offerte (naar het archief) en laten we de klant dat weten.
// Elke mail verschijnt ook als regel in het gesprek van de order (beheer en klantportaal).
// Reageert de klant (bericht in het portaal, akkoord, betaling), dan stopt het meteen en doen we verder niks.
// Wat er verstuurd is, staat los in data/quote-reminders.json: quotes.json wordt door veel onderdelen herschreven,
// zo krijgt een klant nooit twee keer dezelfde herinnering.
// Uitzetten: QUOTE_REMINDERS=off in .env.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readQuotes, writeQuotes, archiveDeleteDate, requireAdmin } from './admin.js';
import { sendCustomerMail } from './statusmails.js';
import { quoteSubtotalExVat } from './vat.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', process.env.DATA_DIR || 'data');
const statePath = path.join(dataDir, 'quote-reminders.json');
const newRequestUrl = process.env.QUOTE_FORM_URL || 'https://pr3nt.nl';

const DAY = 24 * 3600_000;
// Na hoeveel dagen (vanaf het versturen van de offerte) de stap komt, en minimaal hoeveel dagen na de vorige stap.
export const plan = [
  { key: 'reminder1', afterDays: 3, gapDays: 0 },
  { key: 'reminder2', afterDays: 7, gapDays: 2 },
  { key: 'close', afterDays: 10, gapDays: 3 },
];
// Alleen overdag mailen (Nederlandse tijd), niet om drie uur 's nachts.
const sendHours = [9, 20];

const ms = (value) => new Date(value || 0).getTime() || 0;

export function longDate(value) {
  return new Date(value).toLocaleDateString('nl-NL', { timeZone: 'Europe/Amsterdam', weekday: 'long', day: 'numeric', month: 'long' });
}

function amsterdamHour(now) {
  return Number(new Intl.DateTimeFormat('nl-NL', { timeZone: 'Europe/Amsterdam', hour: '2-digit', hourCycle: 'h23' }).format(new Date(now)));
}

// ---------- Eigen administratie ----------

export async function readReminderState() {
  try {
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    return { startedAt: state.startedAt || '', quotes: state.quotes || {} };
  } catch {
    return { startedAt: '', quotes: {} };
  }
}

async function writeReminderState(state) {
  await writeFile(statePath, JSON.stringify(state, null, 2));
}

// Het dossier van één offerte. Is de offerte opnieuw verstuurd (nieuwe quoteSentAt), dan begint het opnieuw.
function entryFor(state, quote) {
  const current = state.quotes[quote.id];
  if (current && current.sentAt === quote.quoteSentAt) return current;
  const entry = { sentAt: quote.quoteSentAt, done: {} };
  state.quotes[quote.id] = entry;
  return entry;
}

export function reminderEntry(state, quote) {
  const current = state.quotes[quote?.id];
  return current && current.sentAt === quote.quoteSentAt ? current : { sentAt: quote?.quoteSentAt || '', done: {} };
}

// ---------- Regels ----------

// Heeft de klant na het versturen van de offerte iets gedaan? Dan zijn we klaar.
export function customerReacted(quote) {
  const since = ms(quote.quoteSentAt);
  if (quote.customerAcceptedAt || quote.acceptedAt || quote.paidAt) return true;
  return (Array.isArray(quote.messages) ? quote.messages : []).some((message) => message?.from === 'klant' && ms(message.createdAt) > since);
}

function eligible(quote) {
  return quote && !quote.archivedAt && quote.source !== 'webshop' && quote.status === 'quote_sent' && quote.quoteSentAt
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(quote.email || '')) && quoteSubtotalExVat(quote) > 0;
}

// Wanneer is stap `index` aan de beurt? Uitgaande van wat er al verstuurd is.
function dueAt(entry, index, fromMs = Date.now()) {
  const step = plan[index];
  const sent = ms(entry.sentAt);
  const previous = index > 0 ? ms(entry.done[plan[index - 1].key]) || fromMs : 0;
  return Math.max(sent + step.afterDays * DAY, previous + step.gapDays * DAY);
}

// Verwachte data van de resterende stappen, voor de mail en het beheer.
export function schedule(entry, now = Date.now()) {
  const done = { ...entry.done };
  const result = {};
  plan.forEach((step, index) => {
    if (done[step.key]) { result[step.key] = done[step.key]; return; }
    const at = Math.max(dueAt({ ...entry, done }, index, now), now);
    done[step.key] = new Date(at).toISOString();
    result[step.key] = done[step.key];
  });
  return result;
}

function nextIndex(entry) {
  return plan.findIndex((step) => !entry.done[step.key]);
}

// ---------- Teksten ----------

function copyFor(key, quote, closeAt) {
  const date = longDate(closeAt);
  if (key === 'reminder1') return {
    title: 'Je offerte staat nog voor je klaar',
    text: `Een paar dagen geleden stuurden we je een offerte voor je 3D-print. Die ligt nog voor je klaar. Klopt er iets niet, of wil je iets aanpassen? Stuur ons gerust een bericht via je klantportaal. Horen we niks van je, dan sturen we nog één herinnering en sluiten we de offerte op ${date}.`,
    chat: `Herinnering gemaild: de offerte staat nog klaar. Zonder reactie sluiten we de offerte op ${date}.`,
  };
  if (key === 'reminder2') return {
    title: 'Nog even over je offerte',
    text: `Je offerte bij pr3nt.nl staat nog open. We houden hem voor je vast tot ${date}; daarna sluiten we hem. Twijfel je nog of heb je een vraag? Stuur een bericht via je klantportaal, dan denken we mee.`,
    chat: `Tweede herinnering gemaild. Zonder reactie sluiten we de offerte op ${date}.`,
  };
  return {
    title: 'We hebben je offerte gesloten',
    text: 'We hebben niks meer van je gehoord, dus we hebben je offerte gesloten. Helemaal prima! Wil je later toch iets laten printen? Doe dan een nieuwe aanvraag op pr3nt.nl of antwoord op deze mail, dan pakken we het weer op.',
    chat: 'Offerte gesloten: 10 dagen geen reactie. De klant heeft hierover een mail gekregen.',
  };
}

// ---------- De ronde ----------

let running = false;

export async function runQuoteReminders({ now = Date.now(), send = sendCustomerMail, ignoreHours = false } = {}) {
  if (running) return null;
  running = true;
  const result = { reminders: 0, closed: 0, stopped: 0 };
  try {
    const state = await readReminderState();
    const nowIso = new Date(now).toISOString();
    if (!state.startedAt) state.startedAt = nowIso;
    let stateChanged = false;
    const daytime = ignoreHours || (amsterdamHour(now) >= sendHours[0] && amsterdamHour(now) < sendHours[1]);

    const quotes = await readQuotes();
    let quotesChanged = false;
    for (const quote of quotes) {
      if (!eligible(quote)) continue;
      // Offertes die al lang open stonden toen deze functie aanging: niet ineens herinneren of sluiten.
      if (ms(quote.quoteSentAt) < ms(state.startedAt) - plan[plan.length - 1].afterDays * DAY) continue;
      const entry = entryFor(state, quote);
      if (entry.stoppedAt || entry.closedAt) continue;
      if (customerReacted(quote)) {
        entry.stoppedAt = nowIso;
        entry.stopReason = 'klant reageerde';
        stateChanged = true;
        result.stopped += 1;
        continue;
      }
      // Je wacht zelf op een antwoord van de klant op een vraag: dan even geen offerteherinnering.
      if (quote.manualStatus === 'waiting_customer') continue;
      const index = nextIndex(entry);
      if (index < 0 || now < dueAt(entry, index, now) || !daytime) continue;
      const step = plan[index];
      const closeAt = schedule(entry, now).close;
      const copy = copyFor(step.key, quote, closeAt);
      try {
        if (step.key === 'close') await send({ ...quote, status: 'closed' }, copy.title, copy.text, 'Nieuwe aanvraag doen', { url: newRequestUrl });
        else await send(quote, copy.title, copy.text, 'Bekijk je offerte');
      } catch (error) {
        console.warn(`[offerteherinnering] ${quote.id} niet gemaild:`, error.message);
        continue;
      }
      entry.done[step.key] = nowIso;
      stateChanged = true;
      quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
      quote.messages.push({ from: 'pr3nt', text: copy.chat, createdAt: nowIso });
      if (step.key === 'close') {
        entry.closedAt = nowIso;
        quote.archivedAt = nowIso;
        quote.deleteAfter = archiveDeleteDate(nowIso);
        quote.previousStatus = quote.status;
        quote.status = 'archived';
        quote.closedReason = 'Offerte verlopen: 10 dagen geen reactie';
        result.closed += 1;
      } else result.reminders += 1;
      quote.quoteReminder = entry;
      quotesChanged = true;
      // Direct vastleggen: gaat er hierna iets mis, dan nooit dezelfde mail nog eens.
      await writeReminderState(state);
    }
    if (quotesChanged) await writeQuotes(quotes);
    if (stateChanged || !state.lastRunAt) { state.lastRunAt = nowIso; await writeReminderState(state); }
  } finally {
    running = false;
  }
  return result;
}

// Beheer: herinneringen voor één offerte uit- of weer aanzetten (bijv. als de klant per mail of telefoon reageerde).
export async function setRemindersStopped(quote, stopped) {
  const state = await readReminderState();
  const entry = entryFor(state, quote);
  if (stopped) { entry.stoppedAt = new Date().toISOString(); entry.stopReason = 'uitgezet in beheer'; }
  else { delete entry.stoppedAt; delete entry.stopReason; }
  await writeReminderState(state);
  return entry;
}

// Tekst voor 'Volgende stap' in het beheer.
export function reminderStatus(quote, entry, now = Date.now()) {
  if (!eligible(quote)) return null;
  if (entry.stopReason === 'klant reageerde' || customerReacted(quote)) return { stopped: true, reacted: true, text: 'De klant heeft gereageerd, dus er gaan geen herinneringen meer.' };
  if (entry.stoppedAt) return { stopped: true, text: 'Automatische herinneringen staan uit voor deze offerte.' };
  const when = schedule(entry, now);
  const next = plan.find((step) => !entry.done[step.key]);
  if (!next) return null;
  const dateOf = (key) => longDate(when[key]);
  const text = next.key === 'reminder1'
    ? `Zonder reactie krijgt de klant op ${dateOf('reminder1')} een herinnering, op ${dateOf('reminder2')} nog één, en op ${dateOf('close')} sluiten we de offerte.`
    : next.key === 'reminder2'
      ? `Herinnering verstuurd. Zonder reactie volgt op ${dateOf('reminder2')} nog één, en op ${dateOf('close')} sluiten we de offerte.`
      : `Beide herinneringen zijn verstuurd. Zonder reactie sluiten we de offerte op ${dateOf('close')}.`;
  return { stopped: false, text };
}

export function registerQuoteReminderRoutes(app) {
  app.post('/admin/quotes/:id/reminders', requireAdmin, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const entry = await setRemindersStopped(quote, req.body?.action !== 'on');
    quote.quoteReminder = entry;
    await writeQuotes(quotes);
    res.redirect(`/admin/quotes/${encodeURIComponent(quote.id)}`);
  });
}

export function startQuoteReminders() {
  if (String(process.env.QUOTE_REMINDERS || 'on').toLowerCase() === 'off') return;
  const minutes = Math.max(5, Number(process.env.QUOTE_REMINDER_MINUTES || 15) || 15);
  const run = () => runQuoteReminders().catch((error) => console.warn('[offerteherinnering]', error.message));
  setTimeout(run, 60_000).unref?.();
  setInterval(run, minutes * 60_000).unref?.();
}
