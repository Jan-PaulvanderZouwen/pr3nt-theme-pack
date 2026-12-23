// Klantportaal: één server-side opgebouwde pagina per project.
// Vervangt de oude opbouw waarin tien middleware-lagen de HTML achteraf aanpasten.
// De POST-routes (akkoord, berichten, uploads, verzendadres, account) blijven waar ze waren.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetVersion, e, formatDate, logo, renderShell } from './ui/layout.js';
import { fmt, money, quoteLines, quoteSubtotalExVat, quoteVatAmount, quoteTotalInclVat, vatRatePercent } from './vat.js';
import { shippingOf } from './shippingcontext.js';
import { carrierName, trackingUrl } from './carriers.js';
import { isPickup } from './myparcel.js';
import { printOptionRows, hasCustomPrintOptions } from './printoptions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const quotesFilePath = path.join(dataDir, 'quotes.json');

const statuses = [
  ['received', 'Ontvangen'],
  ['creating_quote', 'Offerte in maak'],
  ['quote_sent', 'Offerte verstuurd'],
  ['accepted', 'Akkoord'],
  ['paid', 'Betaald'],
  ['print_queue', 'Printen'],
  ['ready_to_ship', 'Klaar voor verzending'],
  ['shipped', 'Verzonden'],
  ['delivered', 'Geleverd'],
];

async function readQuotes() {
  try {
    const quotes = JSON.parse(await readFile(quotesFilePath, 'utf8'));
    return Array.isArray(quotes) ? quotes : [];
  } catch {
    return [];
  }
}

function findQuote(quotes, token) {
  return quotes.find((quote) => !quote.archivedAt && (quote.portalToken ? quote.portalToken === token : quote.id === token));
}

function tokenOf(quote) {
  return encodeURIComponent(quote.portalToken || quote.id);
}

// Webshoporders zijn al betaald: die beginnen bij Betaald en kennen geen offertestappen.
const webshopSteps = ['paid', 'print_queue', 'ready_to_ship', 'shipped', 'delivered'];
const isWebshop = (quote) => quote.source === 'webshop';

function stepsOf(quote) {
  if (!isWebshop(quote)) return statuses;
  return statuses.filter(([value]) => webshopSteps.includes(value)).map(([value, label]) => [value, value === 'paid' ? 'Besteld en betaald' : label]);
}

function statusIndex(status) {
  const index = statuses.findIndex(([value]) => value === status);
  return index < 0 ? 0 : index;
}

function accountProjects(current, allQuotes) {
  const email = String(current.email || '').toLowerCase();
  return allQuotes.filter((quote) => !quote.archivedAt && String(quote.email || '').toLowerCase() === email);
}

export function quoteFiles(quote) {
  if (Array.isArray(quote.files) && quote.files.length) return quote.files.filter((file) => file && file.url);
  if (quote.fileUrl) return [{ url: quote.fileUrl, originalName: quote.fileOriginalName || 'model.stl' }];
  return [];
}

export function fileName(file) {
  return String(file.originalName || file.safeOriginalName || file.storedName || 'Bestand');
}

export function fileExt(file) {
  const match = fileName(file).match(/\.([a-z0-9]+)$/i);
  return match ? match[1].toUpperCase() : 'BESTAND';
}

// Verwacht klaar: alleen als de print in Productie is ingepland en nog niet klaar is.
function expectedReady(quote, state) {
  if (!quote.scheduledEndAt || state.index >= statusIndex('ready_to_ship')) return '';
  const end = new Date(quote.scheduledEndAt);
  if (Number.isNaN(end.getTime())) return '';
  const day = end.toLocaleDateString('nl-NL', { timeZone: 'Europe/Amsterdam', weekday: 'long', day: 'numeric', month: 'long' });
  const time = end.toLocaleTimeString('nl-NL', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' });
  return `${day}, rond ${time}`;
}

function vatLabel() {
  return vatRatePercent().toLocaleString('nl-NL', { maximumFractionDigits: 2 });
}

function addressComplete(shipping) {
  return Boolean(shipping.name && shipping.address && shipping.postalCode && shipping.city);
}

// Alle afgeleide toestanden op één plek, zodat koptekst, actie en panelen hetzelfde verhaal vertellen.
function stateOf(quote) {
  const status = quote.status || 'received';
  const index = statusIndex(status);
  const payUrl = quote.paymentUrl || quote.molliePaymentUrl || '';
  const paid = Boolean(quote.paidAt) || index >= statusIndex('paid');
  const ready = quoteSubtotalExVat(quote) > 0;
  const accepted = Boolean(quote.acceptedAt || quote.customerAcceptedAt) || index >= statusIndex('accepted');
  const waiting = quote.manualStatus === 'waiting_customer';
  const canAccept = ready && !accepted && !paid && !waiting && index <= statusIndex('quote_sent');
  const canPay = Boolean(payUrl) && accepted && !paid;
  return { status, index, payUrl, paid, ready, accepted, waiting, canAccept, canPay, total: quoteTotalInclVat(quote) };
}

function heading(quote, state) {
  if (state.waiting) return ['We wachten op je reactie', 'We hebben je iets gevraagd voordat we verder kunnen. Lees het laatste bericht en laat het ons weten.'];
  if (state.canPay) return ['Betaling staat nog open', 'Je hebt de offerte geaccepteerd. Rond de betaling af, dan plannen we je print in.'];
  if (isWebshop(quote) && state.status === 'paid') return ['Bestelling ontvangen', quote.scheduledEndAt ? 'Bedankt voor je bestelling. Je print is ingepland, hieronder zie je wanneer hij klaar is.' : 'Bedankt voor je bestelling en betaling. We plannen je print in en laten het weten zodra hij op de printer ligt.'];
  if (state.accepted && !state.paid) return ['Akkoord ontvangen', 'We zetten de betaallink voor je klaar. We starten met printen zodra de betaling binnen is.'];
  const map = {
    received: ['Aanvraag ontvangen', 'We bekijken je bestand. Binnen 1 werkdag krijg je een prijsopgaaf, inclusief verzending.'],
    creating_quote: ['We maken je offerte', 'We controleren materiaal, printtijd en haalbaarheid. Je hoeft nu niets te doen.'],
    quote_sent: state.ready
      ? ['Je offerte staat klaar', state.payUrl ? 'Kijk de regels na. Klopt alles, accepteer dan de offerte en betaal direct via Mollie.' : 'Kijk de regels na en geef akkoord als alles klopt.']
      : ['We maken je offerte', 'We controleren materiaal, printtijd en haalbaarheid. Je hoeft nu niets te doen.'],
    accepted: ['Akkoord ontvangen', 'We zetten de betaallink voor je klaar. We starten met printen zodra de betaling binnen is.'],
    paid: ['Betaling ontvangen', quote.scheduledEndAt ? 'Bedankt. Je print is ingepland, hieronder zie je wanneer hij klaar is.' : 'Bedankt. We plannen je print in en laten het weten zodra hij op de printer ligt.'],
    print_queue: ['Je print wordt gemaakt', 'Je model staat in de wachtrij of ligt op de printer.'],
    ready_to_ship: ['Klaar voor verzending', quote.trackingCode ? `Je print is klaar en ingepakt. Het pakket gaat met ${carrierName(quote)}; zodra het is gescand, zie je via track & trace waar het is.` : 'Je print is klaar en wordt verpakt.'],
    shipped: ['Je pakket is onderweg', quote.trackingCode ? `Je pakket is verstuurd met ${carrierName(quote)}. Hiernaast volg je waar hij nu is.` : 'Je pakket is aan de vervoerder meegegeven.'],
    delivered: ['Geleverd', 'Veel plezier met je print. We horen graag hoe hij is bevallen.'],
  };
  return map[state.status] || map.received;
}

function statusPill(state) {
  if (state.waiting) return '<span class="pill wait">Wacht op jouw reactie</span>';
  if (state.canAccept) return '<span class="pill wait">Wacht op jouw akkoord</span>';
  if (state.canPay) return '<span class="pill wait">Betaling open</span>';
  if (state.status === 'delivered') return '<span class="pill ok">Afgerond</span>';
  if (state.paid) return '<span class="pill ok">Betaald</span>';
  return '<span class="pill act">Wij zijn aan zet</span>';
}

function acceptForm(quote, state, label) {
  return `<form method="post" action="/portal/${tokenOf(quote)}/accept"><button class="btn btn-primary btn-block" type="submit">${e(label || (state.payUrl ? 'Accepteren en betalen' : 'Offerte accepteren'))}</button></form>`;
}

function actionPanel(quote, state) {
  const token = tokenOf(quote);
  const amount = state.ready ? `<div class="amount"><span data-count="${state.total}">€ ${fmt(state.total)}</span><small>Totaal incl. ${vatLabel()}% btw en verzending</small></div>` : '';
  if (state.waiting) {
    return `<div class="action"><span class="label">Volgende stap</span><p>Beantwoord onze vraag bij Berichten, dan gaan we verder.</p><a class="btn btn-dark" href="#berichten">Naar berichten</a></div>`;
  }
  // Het offerteformulier vraagt geen adres meer; hier vragen we het pas als het nodig wordt.
  const addressHint = !isWebshop(quote) && !isPickup(quote) && !addressComplete(shippingOf(quote)) ? '<p><a href="#verzending">Vul ook je verzendadres in</a>, dan kunnen we je print meteen versturen.</p>' : '';
  if (state.canAccept) {
    return `<div class="action"><span class="label">Jouw offerte</span>${amount}${acceptForm(quote, state)}${addressHint}<p>Printen start na betaling. Vragen over de offerte? Stuur ons een <a href="#berichten">bericht</a>.</p></div>`;
  }
  if (state.canPay) {
    return `<div class="action"><span class="label">Openstaand bedrag</span>${amount}<a class="btn btn-primary" href="/portal/${token}/pay">Betaal veilig via Mollie</a>${addressHint}<p>Je betaalt met iDEAL of Bancontact.</p></div>`;
  }
  // Track & trace tonen zodra hij er is, ook als het pakket nog wordt weggebracht.
  if ((state.status === 'shipped' || state.status === 'ready_to_ship') && quote.trackingCode) {
    return `<div class="action"><span class="label">Track & trace</span>${trackingUrl(quote, shippingOf(quote)) ? `<a class="btn btn-primary" href="${e(trackingUrl(quote, shippingOf(quote)))}" target="_blank" rel="noopener">Volg je pakket</a>` : ''}<div class="code"><span>${e(quote.trackingCode)}</span><button class="btn btn-quiet" type="button" data-copy="${e(quote.trackingCode)}">Kopiëren</button></div><p>Verstuurd met ${e(carrierName(quote))}.</p></div>`;
  }
  if (state.paid && state.status !== 'delivered' && state.status !== 'shipped' && addressHint) {
    return `<div class="action"><span class="label">Nog nodig</span><p>We hebben je verzendadres nodig om je print te versturen.</p><a class="btn btn-dark" href="#verzending">Verzendadres invullen</a></div>`;
  }
  if (state.status === 'delivered') {
    return `<div class="action"><span class="label">Afgerond</span><p>Dezelfde print nog een keer nodig? Je start in één klik een nieuwe aanvraag.</p><form method="post" action="/portal/${token}/reorder"><button class="btn btn-dark btn-block" type="submit">Opnieuw bestellen</button></form>${quote.review ? '' : '<a class="btn" href="#beoordeling">Beoordeling geven</a>'}</div>`;
  }
  if (state.paid) {
    return `<div class="action"><span class="label">Betaald</span>${amount}<a class="btn" href="/portal/${token}/invoice" target="_blank" rel="noopener">Factuur bekijken</a></div>`;
  }
  if (state.accepted && !state.paid) {
    return `<div class="action"><span class="label">Volgende stap</span>${amount}<p>De Mollie-betaallink wordt automatisch klaargezet. Je krijgt een mail zodra je kunt betalen.</p></div>`;
  }
  return `<div class="action"><span class="label">Volgende stap</span><p>Je krijgt binnen 1 werkdag een prijsopgaaf per mail en hier in je portaal.</p><a class="btn" href="#berichten">Iets toevoegen of vragen</a></div>`;
}

function statusSection(quote, state) {
  const [title, text] = heading(quote, state);
  const list = stepsOf(quote);
  const current = Math.max(0, list.findIndex(([value]) => value === state.status));
  const step = current + 1;
  const active = state.status !== 'delivered';
  const layers = list.map(([, label], index) => `<span class="${index < current ? 'done' : index === current ? `now${active ? ' active' : ''}` : ''}" style="--i:${index}" data-label="${index + 1}. ${e(label)}"></span>`).join('');
  const steps = list.map(([, label], index) => `<li class="${index < current ? 'done' : index === current ? 'now' : ''}"><span class="mono">${String(index + 1).padStart(2, '0')}</span>${e(label)}${index === current ? '<em>nu</em>' : ''}</li>`).join('');
  const ready = expectedReady(quote, state);
  const facts = [quote.material, quote.color, String(quote.rush || '').toLowerCase().startsWith('j') ? 'Spoed' : ''].filter(Boolean).map((fact) => `<span>${e(fact)}</span>`).join('');
  return `<section class="status" aria-labelledby="status-title"><div class="status-text"><div class="btn-row"><span class="label">Stap ${step} van ${list.length} · ${e(list[current][1])}</span>${statusPill(state)}</div><h1 id="status-title">${e(title)}</h1><p>${e(text)}</p><div class="layers" role="img" aria-label="Voortgang: stap ${step} van ${list.length}">${layers}</div><div class="layers-legend" aria-hidden="true"><span>Ontvangen</span><span>Printen</span><span>Geleverd</span></div><details class="steps"><summary>Alle stappen bekijken</summary><ol>${steps}</ol></details>${ready ? `<div class="eta"><span class="label">Verwacht klaar</span><strong>${e(ready)}</strong></div>` : ''}${facts ? `<div class="facts">${facts}</div>` : ''}</div>${actionPanel(quote, state)}</section>`;
}

function quotePanel(quote, state) {
  const lines = quoteLines(quote);
  let body;
  if (!lines.length || !state.ready) {
    body = '<p class="empty">We maken je offerte. Zodra hij klaarstaat, zie je hier de regels en krijg je een mail.</p>';
  } else {
    const rows = lines.map((line) => {
      const qty = money(line.qty || 1);
      const unit = money(line.unit || 0);
      return `<tr><td>${e(line.label || 'Regel')}${line.description ? `<small>${e(line.description)}</small>` : ''}</td><td class="r">${e(String(line.qty || 1))}</td><td class="r hide-sm">€ ${fmt(unit)}</td><td class="r">€ ${fmt(qty * unit)}</td></tr>`;
    }).join('');
    body = `<div style="overflow-x:auto"><table class="lines"><thead><tr><th>Omschrijving</th><th class="r">Aantal</th><th class="r hide-sm">Prijs</th><th class="r">Bedrag</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><td colspan="2">Subtotaal excl. btw</td><td class="hide-sm"></td><td class="r">€ ${fmt(quoteSubtotalExVat(quote))}</td></tr><tr><td colspan="2">Btw ${vatLabel()}%</td><td class="hide-sm"></td><td class="r">€ ${fmt(quoteVatAmount(quote))}</td></tr><tr class="total"><td colspan="2">Totaal incl. btw</td><td class="hide-sm"></td><td class="r">€ ${fmt(state.total)}</td></tr></tfoot></table></div>${state.canAccept ? '<div class="callout"><strong>Printen start na betaling</strong>Na je akkoord ga je door naar de betaling via Mollie.</div>' : ''}`;
  }
  const meta = isWebshop(quote) ? `<span class="muted small">Besteld ${e(formatDate(quote.createdAt))}</span>` : quote.quoteSentAt ? `<span class="muted small">Verstuurd ${e(formatDate(quote.quoteSentAt))}</span>` : '';
  return `<section class="panel" aria-labelledby="offerte-title"><div class="panel-head"><h2 id="offerte-title">${isWebshop(quote) ? 'Bestelling' : 'Offerte'}</h2>${meta}</div><div class="panel-body">${body}</div></section>`;
}

function detailsPanel(quote) {
  const rows = [
    [isWebshop(quote) ? 'Bestelling' : 'Aanvraag', `<span class="mono">${e(quote.webshopOrderId || quote.id)}</span>`],
    [isWebshop(quote) ? 'Besteld' : 'Ingediend', e(formatDate(quote.createdAt))],
    ['Type', isWebshop(quote) ? 'Webshop' : quote.requestType === 'no_model' ? 'Nog geen 3D-bestand' : '3D-bestand aanwezig'],
    ['Materiaal', e(quote.material || '-')],
    ['Kleur', e(quote.color || '-')],
    ['Spoed', e(quote.rush || 'Nee')],
    ...(hasCustomPrintOptions(quote) ? [['Printopties', printOptionRows(quote).filter((row) => row.custom).map((row) => `${e(row.label)}: ${e(row.value)}`).join('<br>')]] : []),
  ];
  const text = [quote.description, quote.note].filter(Boolean).join('\n\n');
  const dl = rows.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join('') + (text ? `<dt>Omschrijving</dt><dd class="text">${e(text)}</dd>` : '');
  return `<section class="panel" aria-labelledby="print-title"><div class="panel-head"><h2 id="print-title">Je print</h2></div><div class="panel-body"><dl class="spec">${dl}</dl></div></section>`;
}

function filesPanel(quote, state) {
  const files = quoteFiles(quote);
  const token = tokenOf(quote);
  const list = files.length
    ? `<ul class="files">${files.map((file, index) => `<li class="file${index === 0 ? ' is-active' : ''}" data-file="${index}"><span class="file-ext">${e(fileExt(file))}</span><div class="file-main"><strong title="${e(fileName(file))}">${e(fileName(file))}</strong><small>${file.createdAt ? e(formatDate(file.createdAt)) : 'Bij aanvraag'}${file.uploadedBy === 'pr3nt' ? ' · van pr3nt' : ''}</small></div><div class="file-actions">${/\.(stl|obj)$/i.test(fileName(file)) ? `<button class="btn btn-quiet" type="button" data-preview="${index}">Bekijken</button>` : ''}<a class="btn btn-quiet" href="${e(file.url)}" download>Download</a></div></li>`).join('')}</ul>`
    : '<p class="empty">Er is nog geen bestand bij deze aanvraag.</p>';
  const viewer = files.length ? '<div class="viewer-wrap"><div class="viewer" id="viewer"><div class="viewer-msg">3D-voorbeeld wordt geladen</div></div><div class="viewer-tools" hidden><button class="btn btn-quiet" type="button" data-viewer="spin" aria-pressed="true">Draaien</button><button class="btn btn-quiet" type="button" data-viewer="reset">Beginpositie</button><button class="btn btn-quiet" type="button" data-viewer="full">Volledig scherm</button></div><p class="viewer-hint">Sleep om te draaien, scroll of knijp om te zoomen.</p></div>' : '';
  const replace = state.accepted ? '' : '<button class="btn" type="button" data-open="dlg-replace">Bestand vervangen</button>';
  return `<section class="panel" aria-labelledby="files-title"><div class="panel-head"><h2 id="files-title">Bestanden</h2><div class="btn-row">${replace}<button class="btn" type="button" data-open="dlg-upload">Toevoegen</button></div></div><div class="panel-body">${viewer}${list}</div></section>${uploadDialogs(quote, state, token)}`;
}

function uploadDialogs(quote, state, token) {
  const accept = '.stl,.3mf,.obj,.step,.stp';
  const extra = `<dialog id="dlg-upload" aria-labelledby="dlg-upload-title"><div class="panel-head"><h2 id="dlg-upload-title">Bestand toevoegen</h2><button class="btn btn-quiet" type="button" data-close>Sluiten</button></div><form class="panel-body form" method="post" action="/portal/${token}/upload" enctype="multipart/form-data"><label class="drop"><input id="upload-file" type="file" name="file" accept="${accept}" multiple required><span class="drop-text"><strong>Sleep je bestand hierheen</strong> of klik om te kiezen<small>STL, 3MF, OBJ, STEP</small></span><span class="drop-files" aria-live="polite"></span></label><div class="form-grid"><label class="field"><span>Materiaal <small>(optioneel)</small></span><input id="upload-material" name="material" value="${e(quote.material || '')}"></label><label class="field"><span>Kleur <small>(optioneel)</small></span><input id="upload-color" name="color" value="${e(quote.color || '')}"></label></div><label class="field"><span>Toelichting <small>(optioneel)</small></span><textarea id="upload-description" name="description" placeholder="Bijvoorbeeld: dit onderdeel graag 2 keer"></textarea></label><div class="btn-row"><button class="btn btn-dark" type="submit">Uploaden</button><button class="btn btn-quiet" type="button" data-close>Annuleren</button></div></form></dialog>`;
  if (state.accepted) return extra;
  const material = String(quote.material || 'PLA').toUpperCase();
  const replace = `<dialog id="dlg-replace" aria-labelledby="dlg-replace-title"><div class="panel-head"><h2 id="dlg-replace-title">Bestand vervangen</h2><button class="btn btn-quiet" type="button" data-close>Sluiten</button></div><form class="panel-body form" method="post" action="/portal/${token}/selfservice-upload" enctype="multipart/form-data"><p class="muted">Upload de nieuwste versie van je model. We maken de prijsopgaaf dan op basis van dit bestand.</p><label class="drop"><input id="replace-file" type="file" name="file" accept="${accept}" multiple required><span class="drop-text"><strong>Sleep je nieuwe bestand hierheen</strong> of klik om te kiezen<small>STL, 3MF, OBJ, STEP</small></span><span class="drop-files" aria-live="polite"></span></label><div class="field"><span>Materiaal</span><div class="choice"><label><input type="radio" name="material" value="PLA" ${material !== 'PETG' ? 'checked' : ''}><span>PLA</span></label><label><input type="radio" name="material" value="PETG" ${material === 'PETG' ? 'checked' : ''}><span>PETG</span></label></div></div><label class="field"><span>Kleur</span><input id="replace-color" name="color" value="${e(quote.color || '')}"></label><label class="field"><span>Wat is er veranderd? <small>(optioneel)</small></span><textarea id="replace-description" name="description"></textarea></label><div class="btn-row"><button class="btn btn-dark" type="submit">Uploaden en vervangen</button><button class="btn btn-quiet" type="button" data-close>Annuleren</button></div></form></dialog>`;
  return extra + replace;
}

function isHiddenSystemMessage(message) {
  if (message.from === 'klant') return false;
  const text = String(message.text || '').toLowerCase();
  return text.includes('betaallink') && (text.includes('automatisch') || text.includes('kon niet') || text.includes('aangemaakt'));
}

function messagesPanel(quote) {
  const messages = (Array.isArray(quote.messages) ? quote.messages : []).filter((message) => !isHiddenSystemMessage(message));
  const list = messages.length
    ? messages.map((message) => {
      const mine = message.from === 'klant';
      return `<div class="msg${mine ? ' me' : ''}">${e(message.text || '')}<small>${mine ? 'Jij' : 'pr3nt'} · ${e(formatDate(message.createdAt, true))}</small></div>`;
    }).join('')
    : '<p class="empty">Nog geen berichten. Stel hier gerust je vraag.</p>';
  return `<section class="panel" id="berichten" aria-labelledby="msg-title"><div class="panel-head"><h2 id="msg-title">Berichten</h2></div><div class="panel-body"><div class="thread" data-thread>${list}</div><form class="form" method="post" action="/portal/${tokenOf(quote)}/message"><label class="field"><span>Bericht aan pr3nt</span><textarea id="message" name="message" required placeholder="Typ je vraag of toelichting" data-autosize></textarea></label><div class="btn-row"><button class="btn btn-dark" type="submit">Versturen</button><span class="muted small kbd-hint">of Ctrl + Enter</span></div></form></div></section>`;
}

function shippingPanel(quote, state) {
  const shipping = shippingOf(quote);
  const complete = addressComplete(shipping);
  const locked = state.index >= statusIndex('shipped');
  if (locked && !complete) return '';
  const country = shipping.country || 'Nederland';
  const summary = complete
    ? `<div class="address"><strong>${e(shipping.name)}</strong>${shipping.company ? `<span>${e(shipping.company)}</span>` : ''}<span>${e(shipping.address)}</span><span>${e(shipping.postalCode)} ${e(shipping.city)}</span><span>${e(country)}</span></div>`
    : '<p class="empty">Vul je verzendadres in, dan kunnen we je print direct versturen zodra hij klaar is.</p>';
  const form = `<form class="form" method="post" action="/portal/${tokenOf(quote)}/shipping"><div class="form-grid"><label class="field"><span>Naam ontvanger</span><input id="ship-name" name="shippingName" value="${e(shipping.name || quote.name || '')}" autocomplete="shipping name" required></label><label class="field"><span>Bedrijf <small>(optioneel)</small></span><input id="ship-company" name="shippingCompany" value="${e(shipping.company || '')}" autocomplete="shipping organization"></label><label class="field span-2"><span>Straat en huisnummer</span><input id="ship-address" name="shippingAddress" value="${e(shipping.address || '')}" autocomplete="shipping street-address" required></label><label class="field"><span>Postcode</span><input id="ship-postal" name="shippingPostalCode" value="${e(shipping.postalCode || '')}" autocomplete="shipping postal-code" required></label><label class="field"><span>Plaats</span><input id="ship-city" name="shippingCity" value="${e(shipping.city || '')}" autocomplete="shipping address-level2" required></label><label class="field span-2"><span>Land</span><input id="ship-country" name="shippingCountry" value="${e(country)}" autocomplete="shipping country-name"></label></div><div><button class="btn btn-dark" type="submit">Adres opslaan</button></div></form>`;
  const badge = locked ? '' : complete ? '<span class="pill ok">Ingevuld</span>' : '<span class="pill wait">Nog nodig</span>';
  return `<section class="panel" id="verzending" aria-labelledby="ship-title"><div class="panel-head"><h2 id="ship-title">Verzendadres</h2>${badge}</div><div class="panel-body">${summary}${locked ? '' : complete ? `<details class="reveal"><summary class="btn">Adres wijzigen</summary>${form}</details>` : form}</div></section>`;
}

function moreActionsPanel(quote, state) {
  const token = tokenOf(quote);
  const items = [];
  if (state.paid) items.push(`<li><div><strong>Factuur</strong><span>Met btw-specificatie, te printen of op te slaan als pdf.</span></div><a class="btn" href="/portal/${token}/invoice" target="_blank" rel="noopener">Bekijken</a></li>`);
  const invoices = Array.isArray(quote.invoices) ? quote.invoices.filter((invoice) => invoice && invoice.url) : [];
  invoices.forEach((invoice) => items.push(`<li><div><strong>${e(invoice.number || 'Factuur')}</strong><span>${e(formatDate(invoice.createdAt))} · pdf</span></div><a class="btn" href="${e(invoice.url)}">Downloaden</a></li>`));
  if (state.status !== 'delivered' && !isWebshop(quote)) items.push(`<li><div><strong>Nog een keer printen</strong><span>Start een nieuwe aanvraag met dezelfde bestanden.</span></div><form method="post" action="/portal/${token}/reorder"><button class="btn" type="submit">Opnieuw bestellen</button></form></li>`);
  return `<section class="panel" aria-labelledby="more-title"><div class="panel-head"><h2 id="more-title">Overig</h2></div><div class="panel-body"><ul class="actions-list">${items.join('')}</ul></div></section>`;
}

function reviewPanel(quote) {
  if (quote.status !== 'delivered') return '';
  const token = tokenOf(quote);
  if (quote.review) {
    return `<section class="panel" id="beoordeling"><div class="panel-head"><h2>Je beoordeling</h2><span class="pill ok">${e(quote.review.rating || '-')}/5</span></div><div class="panel-body"><p class="muted">${e(quote.review.review || 'Bedankt voor je beoordeling.')}</p></div></section>`;
  }
  const stars = [5, 4, 3, 2, 1].map((value) => `<input type="radio" id="star-${value}" name="rating" value="${value}" ${value === 5 ? 'required' : ''}><label for="star-${value}" title="${value} van 5">★</label>`).join('');
  return `<section class="panel" id="beoordeling" aria-labelledby="review-title"><div class="panel-head"><h2 id="review-title">Hoe is je print bevallen?</h2></div><form class="panel-body form" method="post" action="/portal/${token}/review"><div class="stars" role="radiogroup" aria-label="Score">${stars}</div><label class="field"><span>Toelichting <small>(optioneel)</small></span><textarea id="review" name="review"></textarea></label><div><button class="btn btn-dark" type="submit">Versturen</button></div></form></section>`;
}

function topbar(quote, allQuotes, active) {
  const token = tokenOf(quote);
  const projects = accountProjects(quote, allQuotes);
  const project = projects.length > 1
    ? `<label class="switcher"><span class="muted">Project</span><select aria-label="Kies project" onchange="if(this.value) location.href=this.value">${projects.map((item) => `<option value="/portal/${tokenOf(item)}" ${item.id === quote.id ? 'selected' : ''}>${e(item.id)} · ${e(item.material || 'Print')} ${e(item.color || '')}</option>`).join('')}</select></label>`
    : `<a href="/portal/${token}" ${active === 'project' ? 'aria-current="page"' : ''}>${isWebshop(quote) ? 'Bestelling' : 'Project'} <span class="mono">${e(quote.webshopOrderId && isWebshop(quote) ? quote.webshopOrderId : quote.id)}</span></a>`;
  return `<header class="topbar">${logo(`/portal/${token}`)}<nav class="topnav" aria-label="Portaal">${project}${projects.length > 1 ? `<a href="/portal/${token}" ${active === 'project' ? 'aria-current="page"' : ''}>Overzicht</a>` : ''}<a href="/portal/${token}/account" ${active === 'account' ? 'aria-current="page"' : ''}>Account</a></nav></header>`;
}

function footer() {
  return '<footer class="footer-note"><span>pr3nt · 3D-printservice</span><span>Vragen? Mail <a href="mailto:bestellingen@pr3nt.nl">bestellingen@pr3nt.nl</a></span></footer>';
}

function notice(saved) {
  return saved ? `<div class="notice" role="status" data-notice><span>${e(saved)}</span><button class="btn btn-quiet" type="button" data-dismiss aria-label="Melding sluiten">Sluiten</button></div>` : '';
}

// Filamentkleur van de aanvraag, zodat het 3D-voorbeeld lijkt op wat de klant krijgt.
export function filamentColor(name = '') {
  const value = String(name).toLowerCase();
  const colors = [
    [/zwart|black/, 0x2a2f35], [/wit|white|naturel|natural/, 0xe9e6df], [/grijs|grey|gray|zilver|silver/, 0x8d949b],
    [/rood|red/, 0xc8321e], [/oranje|orange/, 0xff8a3d], [/geel|yellow/, 0xf2c230], [/groen|green/, 0x00b070],
    [/blauw|blue/, 0x3d8bff], [/paars|purple/, 0x7a4fd1], [/roze|pink/, 0xec7fb0], [/bruin|brown|hout|wood/, 0x8a5a36],
    [/goud|gold/, 0xc9a24a], [/transparant|clear/, 0xcfe3e8],
  ];
  const match = colors.find(([pattern]) => pattern.test(value));
  return match ? match[1] : 0x9aa3ac;
}

// Printplaat in het 3D-voorbeeld. Standaard Bambu Lab X1/P1/A1 (256 × 256 × 256 mm); aan te passen met PRINT_BED_MM (bijv. 256 of 256x256x256).
export function printBed() {
  const parts = String(process.env.PRINT_BED_MM || '').split(/[x×*,\s]+/).map(Number).filter((value) => value > 20 && value < 2000);
  return { size: parts[0] || 256, height: parts[2] || parts[1] || parts[0] || 256 };
}

export function viewerScript(quote, { first, urlFor } = {}) {
  const files = quoteFiles(quote).map((file, index) => ({ index, name: fileName(file), url: urlFor ? urlFor(file) : file.url }));
  if (!files.length) return '';
  const config = { files, first: Number.isInteger(first) ? first : -1, color: filamentColor(quote.color), bed: printBed() };
  return `<script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.160.0/examples/jsm/"}}</script><script type="module">
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
const { files, first, color, bed } = ${JSON.stringify(config).replace(/</g, '\\u003c')};
const mount = document.getElementById('viewer');
const tools = document.querySelector('.viewer-tools');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let view = null;
function message(text, url) {
  mount.innerHTML = '';
  const box = document.createElement('div'); box.className = 'viewer-msg';
  const p = document.createElement('p'); p.textContent = text; box.appendChild(p);
  if (url) { const a = document.createElement('a'); a.className = 'btn'; a.href = url; a.textContent = 'Bestand downloaden'; box.appendChild(a); }
  mount.appendChild(box);
}
// Maten van het model (B × D × H) onder het voorbeeld, met een waarschuwing als het niet op de plaat past.
const fmt = (value) => (value >= 100 ? Math.round(value) : Math.round(value * 10) / 10).toLocaleString('nl-NL');
function showSize(size, fits) {
  const wrap = mount.closest('.viewer-wrap');
  if (!wrap) return;
  let box = wrap.querySelector('.viewer-size');
  if (!box) { box = document.createElement('p'); box.className = 'viewer-size'; mount.insertAdjacentElement('afterend', box); }
  box.hidden = !size;
  if (!size) return;
  box.classList.toggle('is-warn', !fits);
  box.innerHTML = '';
  [['Breedte', size.x], ['Diepte', size.z], ['Hoogte', size.y]].forEach(([label, value]) => {
    const item = document.createElement('span'); item.className = 'viewer-dim';
    const name = document.createElement('small'); name.textContent = label;
    const amount = document.createElement('strong'); amount.textContent = fmt(value) + ' mm';
    item.append(name, amount); box.appendChild(item);
  });
  if (!fits) { const note = document.createElement('span'); note.className = 'viewer-fit'; note.textContent = 'Groter dan de printplaat (' + bed.size + ' × ' + bed.size + ' × ' + bed.height + ' mm)'; box.appendChild(note); }
}
function loading() {
  mount.innerHTML = '<div class="viewer-msg"><span class="nozzle" aria-hidden="true"><i></i></span><p>Model wordt geladen</p></div>';
}
function reset() {
  if (!view) return;
  cancelAnimationFrame(view.frame); view.observer.disconnect(); view.renderer.dispose(); if (view.cube) view.cube.renderer.dispose(); view = null;
}
// Oriëntatieblokje rechtsboven: draait mee met het model. Slepen draait de weergave, klikken op een vlak springt naar dat aanzicht, scrollen zoomt.
function faceTexture(text) {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128;
  const g = canvas.getContext('2d');
  g.fillStyle = '#f7f5f0'; g.fillRect(0, 0, 128, 128);
  g.strokeStyle = '#c9c4ba'; g.lineWidth = 6; g.strokeRect(3, 3, 122, 122);
  g.fillStyle = '#101820'; g.font = '600 25px system-ui, -apple-system, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, 64, 66);
  const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 4;
  return texture;
}
function makeCube() {
  const size = 92;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2)); renderer.setSize(size, size);
  renderer.domElement.className = 'viewer-cube';
  renderer.domElement.setAttribute('aria-label', 'Oriëntatie: slepen om te draaien, klik op een vlak voor dat aanzicht');
  const scene = new THREE.Scene();
  const names = ['Rechts', 'Links', 'Boven', 'Onder', 'Voor', 'Achter'];
  const normals = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const geometry = new THREE.BoxGeometry(1.5, 1.5, 1.5);
  const mesh = new THREE.Mesh(geometry, names.map((name) => new THREE.MeshBasicMaterial({ map: faceTexture(name) })));
  scene.add(mesh);
  scene.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry), new THREE.LineBasicMaterial({ color: 0x101820 })));
  const camera = new THREE.OrthographicCamera(-1.45, 1.45, 1.45, -1.45, 0.1, 20);
  return { renderer, scene, camera, mesh, normals };
}
function orbitTo(theta, phi, radius) {
  const offset = new THREE.Vector3().setFromSpherical(new THREE.Spherical(radius, phi, theta));
  view.camera.position.copy(view.controls.target).add(offset); view.camera.lookAt(view.controls.target);
}
function currentSpherical() { return new THREE.Spherical().setFromVector3(view.camera.position.clone().sub(view.controls.target)); }
function clampPhi(phi) { return Math.min(Math.max(phi, 0.001), view.controls.maxPolarAngle); }
function wireCube(cube) {
  const el = cube.renderer.domElement;
  let drag = null;
  el.addEventListener('pointerdown', (event) => { event.preventDefault(); event.stopPropagation(); drag = { x: event.clientX, y: event.clientY, moved: false }; el.setPointerCapture(event.pointerId); setSpin(false); view.snap = null; });
  el.addEventListener('pointermove', (event) => {
    if (!drag || !view) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true; drag.x = event.clientX; drag.y = event.clientY;
    const sph = currentSpherical();
    orbitTo(sph.theta - dx * 0.012, clampPhi(sph.phi - dy * 0.012), sph.radius);
  });
  el.addEventListener('pointerup', (event) => {
    const clicked = drag && !drag.moved; drag = null;
    if (!clicked || !view) return;
    const rect = el.getBoundingClientRect();
    const pointer = new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster(); ray.setFromCamera(pointer, cube.camera);
    const hit = ray.intersectObject(cube.mesh)[0];
    if (!hit) return;
    const normal = cube.normals[hit.face.materialIndex];
    const from = currentSpherical();
    const to = new THREE.Spherical().setFromVector3(new THREE.Vector3(normal[0], normal[1], normal[2] + (normal[1] ? 0.0001 : 0)));
    let dTheta = to.theta - from.theta; while (dTheta > Math.PI) dTheta -= Math.PI * 2; while (dTheta < -Math.PI) dTheta += Math.PI * 2;
    view.snap = { start: performance.now(), theta: from.theta, dTheta: normal[1] ? 0 : dTheta, phi: from.phi, toPhi: clampPhi(to.phi), radius: from.radius };
  });
  el.addEventListener('wheel', (event) => {
    event.preventDefault(); if (!view) return;
    const sph = currentSpherical();
    const radius = Math.min(Math.max(sph.radius * (event.deltaY > 0 ? 1.1 : 0.9), view.controls.minDistance), view.controls.maxDistance);
    orbitTo(sph.theta, sph.phi, radius);
  }, { passive: false });
}
function stepCube(time) {
  if (view.snap) {
    const k = Math.min((time - view.snap.start) / 380, 1), ease = 1 - Math.pow(1 - k, 3);
    orbitTo(view.snap.theta + view.snap.dTheta * ease, view.snap.phi + (view.snap.toPhi - view.snap.phi) * ease, view.snap.radius);
    if (k >= 1) view.snap = null;
  }
  const cube = view.cube;
  cube.camera.position.copy(view.camera.position).sub(view.controls.target).setLength(5);
  cube.camera.up.copy(view.camera.up); cube.camera.lookAt(0, 0, 0);
  cube.renderer.render(cube.scene, cube.camera);
}
async function show(file) {
  if (!mount) return;
  document.querySelectorAll('.file').forEach((item) => item.classList.toggle('is-active', Number(item.dataset.file) === file.index));
  reset(); showSize(null); if (tools) tools.hidden = true;
  if (!/\\.(stl|obj)$/i.test(file.name)) return message('Een 3D-voorbeeld kan alleen van STL- en OBJ-bestanden. Dit bestand kun je wel downloaden.', file.url);
  loading();
  try {
    const isObj = /\\.obj$/i.test(file.name);
    const mod = await import(isObj ? 'three/addons/loaders/OBJLoader.js' : 'three/addons/loaders/STLLoader.js');
    const loader = isObj ? new mod.OBJLoader() : new mod.STLLoader();
    loader.load(file.url, (loaded) => build(loaded, isObj), undefined, () => message('Het 3D-voorbeeld kon niet worden geladen.', file.url));
  } catch (error) { console.error(error); message('Het 3D-voorbeeld is tijdelijk niet beschikbaar.', file.url); }
}
function build(loaded, isObj) {
  const width = Math.max(mount.clientWidth, 280), height = Math.max(mount.clientHeight, 240);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0xefebe3);
  const camera = new THREE.PerspectiveCamera(38, width / height, 0.1, 5000);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2)); renderer.setSize(width, height); renderer.localClippingEnabled = true;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8478, 2.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.7); sun.position.set(120, 220, 140); scene.add(sun);
  // Laag-voor-laag opbouw: een snijvlak schuift van de printplaat omhoog.
  const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  const material = new THREE.MeshStandardMaterial({ color, roughness: .55, metalness: .02, clippingPlanes: [clip], side: THREE.DoubleSide });
  let object;
  if (isObj) { object = loaded; object.traverse((child) => { if (child.isMesh) child.material = material; }); }
  else { loaded.computeVertexNormals(); object = new THREE.Mesh(loaded, material); }
  // STL's zijn meestal Z-boven; zet het model rechtop op de plaat.
  if (!isObj) object.rotation.x = -Math.PI / 2;
  const holder = new THREE.Group(); holder.add(object); scene.add(holder);
  // Op schaal: STL en OBJ zijn in millimeters, net als de printplaat. We schalen dus niet.
  let box = new THREE.Box3().setFromObject(holder);
  const center = box.getCenter(new THREE.Vector3());
  holder.position.set(-center.x, -box.min.y, -center.z);
  box = new THREE.Box3().setFromObject(holder);
  const size = box.getSize(new THREE.Vector3());
  const modelHeight = size.y;
  // Printplaat met raster: fijne lijnen per cm, dikkere per 5 cm.
  const bedSize = bed.size;
  const plate = new THREE.Mesh(new THREE.BoxGeometry(bedSize, 2, bedSize), new THREE.MeshStandardMaterial({ color: 0x4b535c, roughness: .85 }));
  plate.position.y = -1.05; scene.add(plate);
  const fine = new THREE.GridHelper(bedSize, Math.round(bedSize / 10), 0x5d666f, 0x5d666f); fine.position.y = 0.02; scene.add(fine);
  const major = new THREE.GridHelper(bedSize, Math.max(1, Math.round(bedSize / 50)), 0x7d8790, 0x7d8790); major.position.y = 0.04; scene.add(major);
  // Omtrek van het model, zodat je de maten ziet.
  const outline = new THREE.Box3Helper(box, 0x00d084); outline.material.transparent = true; outline.material.opacity = .55; scene.add(outline);
  const fits = size.x <= bedSize && size.z <= bedSize && size.y <= bed.height;
  showSize(size, fits);
  const longest = Math.max(size.x, size.y, size.z, 1);
  const span = Math.max(bedSize * 1.15, longest * 1.7);
  camera.near = Math.max(span / 2000, 0.05); camera.far = span * 30; camera.updateProjectionMatrix();
  const target = new THREE.Vector3(0, modelHeight * .45, 0);
  const home = new THREE.Vector3(span * .5, span * .55 + modelHeight * .4, span * .72);
  camera.position.copy(home); camera.lookAt(target);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(target); controls.enableDamping = true; controls.maxPolarAngle = Math.PI * .49;
  controls.minDistance = Math.max(longest * .6, 5); controls.maxDistance = span * 4;
  controls.autoRotate = !reduceMotion; controls.autoRotateSpeed = 1.1;
  controls.addEventListener('start', () => setSpin(false));
  mount.innerHTML = ''; mount.appendChild(renderer.domElement);
  const cube = makeCube(); mount.appendChild(cube.renderer.domElement); wireCube(cube);
  const observer = new ResizeObserver(() => {
    const w = Math.max(mount.clientWidth, 280), h = Math.max(mount.clientHeight, 240);
    renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix();
  });
  observer.observe(mount);
  const started = performance.now();
  const duration = reduceMotion ? 0 : 1800;
  const tick = (time) => {
    const progress = duration ? Math.min((time - started) / duration, 1) : 1;
    clip.constant = (1 - Math.pow(1 - progress, 2)) * (modelHeight + 1);
    if (!view.snap) controls.update();
    renderer.render(scene, camera); stepCube(time);
    view.frame = requestAnimationFrame(tick);
  };
  view = { renderer, controls, camera, home, target, observer, cube, snap: null, frame: 0 };
  view.frame = requestAnimationFrame(tick);
  if (tools) { tools.hidden = false; setSpin(controls.autoRotate); }
}
function setSpin(on) {
  if (!view) return;
  view.controls.autoRotate = on;
  const button = document.querySelector('[data-viewer="spin"]');
  if (button) button.setAttribute('aria-pressed', String(on));
}
document.addEventListener('click', (event) => {
  const preview = event.target.closest('[data-preview]');
  if (preview) { show(files[Number(preview.dataset.preview)]); mount.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' }); return; }
  const tool = event.target.closest('[data-viewer]');
  if (!tool || !view) return;
  const action = tool.dataset.viewer;
  if (action === 'spin') setSpin(!view.controls.autoRotate);
  if (action === 'reset') { view.camera.position.copy(view.home); view.controls.target.copy(view.target); view.controls.update(); }
  if (action === 'full') { const wrap = mount.closest('.viewer-wrap'); if (document.fullscreenElement) document.exitFullscreen(); else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => {}); }
});
show((first >= 0 && files[first]) || files.find((file) => /\\.(stl|obj)$/i.test(file.name)) || files[0]);
</script>`;
}

const pageScript = `<script src="/assets/portal.js?v=${assetVersion}" defer></script>`;

export function renderPortalPage(quote, allQuotes, saved = '') {
  const state = stateOf(quote);
  const body = `${notice(saved)}${statusSection(quote, state)}<div class="portal-layout"><div class="stack">${quotePanel(quote, state)}${isWebshop(quote) && !quoteFiles(quote).length ? '' : filesPanel(quote, state)}${reviewPanel(quote)}</div><div class="stack">${detailsPanel(quote)}${messagesPanel(quote)}${shippingPanel(quote, state)}${moreActionsPanel(quote, state)}</div></div>${footer()}`;
  return renderShell({ title: `Project ${quote.id}`, topbar: topbar(quote, allQuotes, 'project'), body, scripts: pageScript + viewerScript(quote) });
}

export function renderAccountPage(quote, allQuotes, saved = '') {
  const token = tokenOf(quote);
  const billing = quote.billing || {};
  const shipping = shippingOf(quote);
  const projects = accountProjects(quote, allQuotes);
  const contact = `<section class="panel" aria-labelledby="contact-title"><div class="panel-head"><h2 id="contact-title">Gegevens</h2></div><form class="panel-body form" method="post" action="/portal/${token}/account"><div class="form-grid"><label class="field"><span>Naam</span><input id="acc-name" name="name" value="${e(quote.name || '')}" autocomplete="name"></label><label class="field"><span>E-mail</span><input id="acc-email" type="email" name="email" value="${e(quote.email || '')}" autocomplete="email"></label><label class="field"><span>Telefoon</span><input id="acc-phone" type="tel" name="phone" value="${e(quote.phone || '')}" autocomplete="tel"></label><label class="field"><span>Bedrijf <small>(optioneel)</small></span><input id="acc-company" name="company" value="${e(billing.company || '')}" autocomplete="organization"></label></div><h3>Factuuradres</h3><div class="form-grid"><label class="field"><span>Naam op factuur</span><input id="acc-billing-name" name="billingName" value="${e(billing.name || quote.name || '')}"></label><label class="field"><span>Btw-nummer <small>(optioneel)</small></span><input id="acc-vat" name="vat" value="${e(billing.vat || '')}"></label><label class="field span-2"><span>Straat en huisnummer</span><input id="acc-address" name="address" value="${e(billing.address || shipping.address || '')}" autocomplete="street-address"></label><label class="field"><span>Postcode</span><input id="acc-postal" name="postalCode" value="${e(billing.postalCode || shipping.postalCode || '')}" autocomplete="postal-code"></label><label class="field"><span>Plaats</span><input id="acc-city" name="city" value="${e(billing.city || shipping.city || '')}" autocomplete="address-level2"></label><label class="field span-2"><span>Land</span><input id="acc-country" name="country" value="${e(billing.country || shipping.country || 'Nederland')}" autocomplete="country-name"></label></div><p class="muted small">Deze gegevens gelden voor al je projecten met dit e-mailadres.</p><div><button class="btn btn-dark" type="submit">Opslaan</button></div></form></section>`;
  const projectList = `<section class="panel" aria-labelledby="projects-title"><div class="panel-head"><h2 id="projects-title">Je projecten</h2><span class="muted small">${projects.length}</span></div><div class="panel-body"><ul class="projects">${projects.map((item) => `<li><a href="/portal/${tokenOf(item)}"><strong class="mono">${e(item.id)}</strong><span class="muted small">${e(formatDate(item.createdAt))}</span><small>${e([item.material, item.color].filter(Boolean).join(' · ') || 'Print')}</small><small>${e((statuses[statusIndex(item.status)] || statuses[0])[1])}</small></a></li>`).join('')}</ul></div></section>`;
  const invoices = projects.flatMap((item) => (Array.isArray(item.invoices) ? item.invoices : []).filter((invoice) => invoice && invoice.url).map((invoice) => ({ ...invoice, project: item.id })));
  const paid = projects.filter((item) => item.paidAt || item.status === 'paid' || statusIndex(item.status) > statusIndex('paid'));
  const invoiceItems = [
    ...paid.map((item) => `<li><div><strong class="mono">${e(item.id)}</strong><span>Factuur met btw-specificatie</span></div><a class="btn" href="/portal/${tokenOf(item)}/invoice" target="_blank" rel="noopener">Bekijken</a></li>`),
    ...invoices.map((invoice) => `<li><div><strong>${e(invoice.number || 'Factuur')}</strong><span>${e(invoice.project)} · ${e(formatDate(invoice.createdAt))} · € ${fmt(invoice.total || 0)}</span></div><a class="btn" href="${e(invoice.url)}">Downloaden</a></li>`),
  ];
  const invoicePanel = `<section class="panel" aria-labelledby="inv-title"><div class="panel-head"><h2 id="inv-title">Facturen</h2></div><div class="panel-body">${invoiceItems.length ? `<ul class="actions-list">${invoiceItems.join('')}</ul>` : '<p class="empty">Na je betaling staat hier je factuur.</p>'}</div></section>`;
  const intro = `<section class="status-text"><span class="label">Account</span><h1>${e(quote.name || 'Je account')}</h1><p>Je contact- en factuurgegevens, je projecten en je facturen.</p></section>`;
  const body = `${notice(saved)}${intro}<div class="grid-2"><div class="stack">${contact}</div><div class="stack">${projectList}${invoicePanel}</div></div>${footer()}`;
  return renderShell({ title: 'Account', topbar: topbar(quote, allQuotes, 'account'), body, scripts: pageScript });
}

function notFound() {
  const body = `<section class="status-text"><span class="label">Klantportaal</span><h1>Project niet gevonden</h1><p>Controleer de link uit je mail. Kom je er niet uit, mail dan naar bestellingen@pr3nt.nl.</p></section>`;
  return renderShell({ title: 'Niet gevonden', topbar: `<header class="topbar">${logo('https://pr3nt.nl')}</header>`, body });
}

function savedText(value) {
  return String(value || '').replace(/[<>]/g, '').slice(0, 120);
}

export function registerPortalViewRoutes(app) {
  app.get('/portal/:token', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send(notFound());
    res.send(renderPortalPage(quote, quotes, savedText(req.query.saved)));
  });

  app.get('/portal/:token/account', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send(notFound());
    res.send(renderAccountPage(quote, quotes, savedText(req.query.saved)));
  });
}
