// Werkplaats: productiebord, planning, filament, instellingen en cijfers in de pr3nt-huisstijl. De website beheer je in src/cms/.
// Opslaan gaat via de bestaande POST-routes in myparcel.js, filament.js en sitecontent.js.
import { randomUUID } from 'node:crypto';
import { e } from './ui/layout.js';
import {
  staffOnly, teamOnly, adminOnly, renderAdmin, pageHead, notice, emptyState, dot, swatch, euro, ago, plural, clockText, timeOnly, hoursText, initials, displayName,
  nowWallClock, wallClock, dayLabel, shortDay, addDays, dateFromKey,
} from './ui/adminshell.js';
import {
  adminContext, productionOrders, printHours, printerOf, nextFreeSlot, needsPlanning, isRush, lowStockGrams, statusText, wallMs,
} from './ui/orders.js';
import { isAdmin, isWorker, isProducer, readSettings, chargedShipping, isPickup, fillTrackingFromMyParcel, sessionUser, startImpersonation, stopImpersonation } from './myparcel.js';
import { readQuotes, writeQuotes } from './admin.js';
import { sendCustomerMail } from './statusmails.js';
import { sameUser, phaseOf, inProduction, canSee, isMine, producerFee, blockedReason, contactRule, producerConversation, offeredTo } from './producers.js';
import { claimOrder } from './claims.js';
import { filesBlock, fileVersions, findFile, fileKey, sendStoredFile, sendZip } from './orderfiles.js';
import { viewerScript } from './portalview.js';
import { notifyProducerAccepted } from './producermail.js';
import { readPayouts, balanceOf, isEarned, feeLine, availableFor } from './payouts.js';
import { updateMissingProductionPrices } from './productionpricing.js';
import { stockRows, workerLabel, optionList, filamentCheck, readFilament, orderGrams, shopQuote, shopColors, orderSpool, orderDeducted, deductForOrder } from './filament.js';
import { humanize } from './sitecontent.js';
import { markSeen } from './filamentseen.js';
import { quoteTotalInclVat, money, vatRatePercent } from './vat.js';
import { packageOptions, packageOf, defaultPackageId, myParcelTypes, myParcelCarriers } from './packages.js';
import { carrierName } from './carriers.js';

const baseUrl = String(process.env.APP_BASE_URL || 'https://app.pr3nt.nl').replace(/\/$/, '');

function durationText(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours}u ${String(rest).padStart(2, '0')}m` : `${hours} uur`;
}

function grams(value) {
  const number = money(value);
  return Math.abs(number) >= 1000 ? `${(number / 1000).toLocaleString('nl-NL', { maximumFractionDigits: 1 })} kg` : `${Math.round(number).toLocaleString('nl-NL')} g`;
}

// ---------- Productie: gewoon regels ----------
// Drie blokken onder elkaar: nieuwe orders (accepteren), in productie (klaar melden) en klaar voor verzending (label + verzonden).
// Externe producenten zien alleen nieuwe orders en hun eigen orders. De klant ziet nooit wie er print.

const phases = [
  ['new', 'Nieuwe orders', 'Betaald, nog geen producent'],
  ['making', 'In productie', 'Wordt geprint'],
  ['ship', 'Klaar voor verzending', 'Label erop en wegbrengen'],
];

function producerName(username, settings) {
  if (!username) return '';
  const account = (settings.users || []).find((item) => String(item.username).toLowerCase() === String(username).toLowerCase());
  return account?.name || username;
}

function orderTitle(quote, user) {
  const first = String(quote.name || '').trim().split(/\s+/)[0] || 'Klant';
  return isProducer(user) ? `Order voor ${first}` : (quote.name || 'Order');
}

function orderLink(quote, user) {
  const id = encodeURIComponent(quote.id);
  return isAdmin(user) ? `/admin/quotes/${id}` : `/admin/work/orders/${id}`;
}

function feeText(quote) {
  const fee = producerFee(quote);
  if (!fee.total) return '';
  return fee.ship ? `${euro(fee.total)} <small>(${euro(fee.print)} printen + ${euro(fee.ship)} verzenden)</small>` : `${euro(fee.total)} <small>(printen)</small>`;
}

// Moet er nog een label komen voordat het pakket weg kan? De producent maakt het zelf (labels.js); Pr3nt betaalt het.
function waitsForLabel(quote) {
  return chargedShipping(quote) && !isPickup(quote) && !quote.myParcelShipmentId && !String(quote.trackingCode || '').trim();
}

// Accepteren, of 'Toch printen' als de producent het filament (nog) niet op voorraad heeft.
function acceptButton(action, check, big = false) {
  const label = big ? 'Order accepteren' : 'Accepteren';
  if (!check || check.ok) return `<form method="post" action="${action}/accept"><button class="btn btn-dark" type="submit">${label}</button></form>`;
  return `<form method="post" action="${action}/accept"><input type="hidden" name="force" value="1"><button class="btn btn-warn" type="submit" title="${e(check.text)}">Toch printen</button></form>`;
}

// Korte voorraadregel onder een nieuwe order: groen als het kan, oranje met wat er mist.
function checkLine(check) {
  if (!check || check.unknown) return '';
  return check.ok
    ? `<span class="fil-check is-ok">✓ Filament op voorraad${check.need ? ` (${e(grams(check.have))})` : ''}</span>`
    : `<span class="fil-check is-missing">⚠ ${e(check.text)}</span>`;
}

// Producent kan de filamentwaarschuwing uitzetten onder Account.
function stockCheckOff(user, settings) {
  const account = (settings?.users || []).find((item) => sameUser(item.username, user.username));
  return account?.stockCheck === 'off';
}

function stockCheck(quote, user, context) {
  if (!isProducer(user) || phaseOf(quote) !== 'new') return null;
  if (stockCheckOff(user, context.settings)) return null;
  return filamentCheck(quote, user.username, context.filament || { deliveries: [], usage: [], requests: [] });
}

// 'Print is klaar': vragen of het filament van de voorraad af moet. Alleen als de filamentwaarschuwing van de
// producent aan staat, de order een aantal gram heeft en er een passende spoel op voorraad is.
function deductQuestion(quote, user, context) {
  const printer = String(quote.producer || user.username || '').toLowerCase();
  const filament = context.filament || { deliveries: [], usage: [], requests: [] };
  if (stockCheckOff({ username: printer }, context.settings) || orderDeducted(quote, filament)) return null;
  const need = orderGrams(quote);
  const spool = need ? orderSpool(quote, printer, filament) : null;
  return spool ? { need, spool } : null;
}

function doneButton(quote, user, context, label = 'Klaar ✓') {
  const action = `/admin/work/orders/${encodeURIComponent(quote.id)}/status`;
  const ask = deductQuestion(quote, user, context);
  if (!ask) return `<form method="post" action="${action}"><button class="btn btn-primary" type="submit" name="status" value="ready_to_ship">${label}</button></form>`;
  const id = `dlg-done-${e(quote.id)}`;
  const spool = [quote.material, quote.color].filter(Boolean).join(' ');
  return `<button class="btn btn-primary" type="button" data-open="${id}">${label}</button><dialog id="${id}" aria-labelledby="${id}-title"><div class="panel-head"><h2 id="${id}-title">Filament van de voorraad afhalen?</h2></div><form class="panel-body form" method="post" action="${action}"><input type="hidden" name="status" value="ready_to_ship"><p>Deze order gebruikt ongeveer ${e(grams(ask.need))} ${e(spool)}. Je hebt nu ${e(grams(Math.max(0, ask.spool.availableGrams)))} op voorraad.</p><label class="field"><span>Verbruikt (gram)</span><input class="form-control" name="deductGrams" type="number" min="1" step="1" inputmode="numeric" value="${e(String(Math.round(ask.need)))}"></label><div class="btn-row"><button class="btn btn-dark" type="submit" name="deduct" value="1">Ja, afhalen</button><button class="btn" type="submit" name="deduct" value="0">Nee</button></div></form></dialog>`;
}

function rowAction(quote, user, check = null, context = {}) {
  const action = `/admin/work/orders/${encodeURIComponent(quote.id)}`;
  const phase = phaseOf(quote);
  if (phase === 'new') return acceptButton(action, check);
  if (!isMine(user, quote)) return '';
  if (phase === 'making') return doneButton(quote, user, context);
  if (waitsForLabel(quote)) return `<a class="btn btn-dark" href="/admin/labels?ids=${encodeURIComponent(quote.id)}">Label maken</a>`;
  const label = quote.myParcelShipmentId ? `<a class="btn" href="/admin/quotes/${encodeURIComponent(quote.id)}/label">Label</a>` : '';
  return `${label}<form method="post" action="${action}/status"><button class="btn btn-dark" type="submit" name="status" value="shipped">Verzonden</button></form>`;
}

function productionRow(quote, user, settings, moved, check = null, context = {}) {
  const who = isProducer(user)
    ? (phaseOf(quote) === 'new' ? `<strong>${feeText(quote) || 'Vergoeding volgt'}</strong><small>Voor jou</small>` : `<strong>${feeText(quote)}</strong><small>Geaccepteerd ${e(ago(quote.producerAcceptedAt))}</small>`)
    : (() => { const fee = producerFee(quote).total; const pay = fee ? `<small>Vergoeding ${euro(fee)}</small>` : ''; return quote.producer ? `<strong>${e(producerName(quote.producer, settings))}</strong>${pay}` : `<strong class="muted">Nog niemand</strong>${pay}`; })();
  const meta = [quote.material, quote.color].filter(Boolean).join(' · ') || 'Print';
  return `<article class="job-row${isRush(quote) ? ' is-rush' : ''}${moved ? ' is-moved' : ''}" id="q-${e(quote.id)}" style="--c:${swatch(quote.color)}"><div class="row-main"><strong><a href="${orderLink(quote, user)}">${e(orderTitle(quote, user))}</a>${isRush(quote) ? ' <em class="tag-rush">Spoed</em>' : ''}</strong><small>${dot(quote.color)}${e(meta)} · <span class="mono">${e(quote.id)}</span></small>${checkLine(check)}</div><div class="row-when">${who}</div><div class="row-hours num">${e(hoursText(printHours(quote)))}</div><div class="row-action">${rowAction(quote, user, check, context)}</div></article>`;
}

function workPage({ context, user, moved, flash: flashText = '', balance = null }) {
  const { quotes, settings } = context;
  const orders = quotes.filter((quote) => inProduction(quote) && offeredTo(user, quote, settings))
    .sort((a, b) => (isRush(b) - isRush(a)) || String(a.paidAt || a.createdAt).localeCompare(String(b.paidAt || b.createdAt)));
  const groups = phases.map(([key, label, hint]) => {
    const rows = orders.filter((quote) => phaseOf(quote) === key);
    if (!rows.length) return '';
    return `<section class="work-group group-${key}"><header><h2>${label}</h2><span class="lane-count num">${rows.length}</span><small>${hint}</small></header>${rows.map((quote) => productionRow(quote, user, settings, quote.id === moved, stockCheck(quote, user, context), context)).join('')}</section>`;
  }).join('');
  const fresh = orders.filter((quote) => phaseOf(quote) === 'new').length;
  const text = isProducer(user)
    ? (fresh ? `${plural(fresh, 'nieuwe order wacht', 'nieuwe orders wachten')} op een producent. Wie het eerst accepteert, krijgt hem.` : 'Er zijn nu geen nieuwe orders. Je krijgt ze hier te zien zodra er een betaald is.')
    : (orders.length ? `${plural(orders.length, 'order', 'orders')} in productie${fresh ? `, waarvan ${fresh} nog zonder producent` : ''}.` : 'Niks in productie. Zodra er een order betaald is, verschijnt hij hier.');
  const movedQuote = moved ? quotes.find((quote) => quote.id === moved) : null;
  const flash = flashText ? notice(flashText, 'warn') : movedQuote ? (movedQuote.status === 'shipped' ? notice('Verzonden. De klant krijgt een mail met de track & trace.') : notice(`${orderTitle(movedQuote, user)} staat nu bij ${statusText(movedQuote).toLowerCase()}.`)) : '';
  const toShip = orders.filter((quote) => phaseOf(quote) === 'ship' && quote.myParcelShipmentId && isMine(user, quote));
  const allLabels = toShip.length > 1 ? `<a class="btn btn-dark" href="/admin/labels?ids=${encodeURIComponent(toShip.map((quote) => quote.id).join(','))}">${toShip.length} labels printen</a>` : '';
  const earned = isProducer(user) && balance ? `<a class="btn" href="/admin/work/vergoeding">Te ontvangen ${e(euro(balance.total + balance.waitingTotal))}</a>` : '';
  const head = pageHead({ title: 'Productie', text: e(text), actions: `${allLabels}${earned}` });
  const body = orders.length ? `<div class="work-list">${groups}</div>` : `<section class="panel">${emptyState('Geen orders in productie')}</section>`;
  return renderAdmin({ title: 'Productie', user, active: 'work', context, body: `<div data-work-live data-refresh="45">${flash}${head}${body}</div>` });
}

// ---------- Order voor producent of medewerker ----------

// Printinstellingen: wat de klant zelf koos (quote.printOptions), de rest is de Pr3nt-standaard.
// Zelfde vorm als het aanvraagformulier opslaat: layerHeight (mm), infill (%), walls, supports (auto/ja/nee), note.
const printDefaults = { layerHeight: 0.2, infill: 15, walls: 2, supports: 'auto' };
function printSettingsRows(quote = {}) {
  const chosen = quote.printOptions && typeof quote.printOptions === 'object' ? quote.printOptions : {};
  const has = (key) => chosen[key] !== undefined && chosen[key] !== null && chosen[key] !== '';
  const num = (value) => String(value).replace('.', ',');
  const support = (value) => ({ auto: 'Automatisch waar nodig', ja: 'Ja', yes: 'Ja', nee: 'Vermijden waar mogelijk', no: 'Vermijden waar mogelijk' }[String(value).toLowerCase()] || String(value));
  const rows = [
    ['layerHeight', 'Laaghoogte', (value) => `${num(value).replace(/\s*mm$/i, '')} mm`],
    ['infill', 'Infill', (value) => `${num(value).replace(/\s*%$/, '')}%`],
    ['walls', 'Wanden', (value) => num(value)],
    ['supports', 'Support', support],
  ].map(([key, label, format]) => [label, format(has(key) ? chosen[key] : printDefaults[key]), has(key)]);
  const known = new Set(['layerHeight', 'infill', 'walls', 'supports', 'note', 'custom']);
  Object.entries(chosen).filter(([key, value]) => !known.has(key) && value !== '' && value !== null && typeof value !== 'object').forEach(([key, value]) => rows.push([key, String(value), true]));
  const custom = rows.some((row) => row[2]);
  const list = rows.map(([label, value, own]) => `${e(label)}: ${own ? `<strong>${e(value)}</strong>` : e(value)}`).join('<br>');
  const note = has('note') ? `<br><span class="muted small">Klant: ${e(String(chosen.note))}</span>` : '';
  return `<dt>Instellingen</dt><dd class="print-settings">${list}${note}${custom ? '<br><span class="muted small">Vet = keuze van de klant</span>' : ''}</dd>`;
}

function orderPage({ quote, context, user, flash = '', draft = '' }) {
  const { settings } = context;
  const phase = phaseOf(quote);
  const mine = isMine(user, quote) && phase !== 'new';
  const fee = producerFee(quote);
  const action = `/admin/work/orders/${encodeURIComponent(quote.id)}`;
  const first = String(quote.name || '').trim().split(/\s+/)[0] || 'de klant';
  const lines = (Array.isArray(quote.quoteLines) ? quote.quoteLines : []).filter((line) => !/verzend|verwerking|korting|toeslag|fil+ament|materiaal|gram|print\s*-?\s*uren|printtijd/i.test(`${line.label || ''}`));
  const need = orderGrams(quote);
  const dateNl = (value) => (value ? new Date(value).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', timeZone: 'Europe/Amsterdam' }) : '');
  const origin = quote.source === 'webshop' ? 'Webshop' : quote.requestType === 'no_model' ? 'Offerte, klant heeft nog geen 3D-model' : 'Offerte met eigen 3D-bestand';
  const where = isPickup(quote) ? 'Klant haalt op (overleg met Pr3nt)' : [quote.shipping?.city, quote.shipping?.country && quote.shipping.country !== 'Nederland' ? quote.shipping.country : ''].filter(Boolean).join(', ');
  const spec = `<dl class="spec"><dt>Materiaal</dt><dd>${e(quote.material || '-')}</dd><dt>Kleur</dt><dd>${dot(quote.color)} ${e(quote.color || '-')}</dd>${need ? `<dt>Filament</dt><dd>± ${e(grams(need))}</dd>` : ''}<dt>Printtijd</dt><dd>${e(hoursText(printHours(quote)))}</dd>${printSettingsRows(quote)}${isRush(quote) ? '<dt>Spoed</dt><dd><em class="tag-rush">Ja, graag snel</em></dd>' : ''}${lines.length ? `<dt>Onderdelen</dt><dd>${lines.map((line) => `${e(line.qty || 1)} × ${e(line.label || '')}${line.description ? ` <span class="muted small">${e(line.description)}</span>` : ''}`).join('<br>')}</dd>` : ''}<dt>Pakket</dt><dd>${e(packageOf(quote, settings).name)}</dd>${where ? `<dt>Naar</dt><dd>${e(where)}</dd>` : ''}<dt>Soort</dt><dd>${e(origin)}</dd>${quote.paidAt ? `<dt>Betaald</dt><dd>${e(dateNl(quote.paidAt))}</dd>` : ''}</dl>`;
  // Wat de klant zelf schreef: de eerste aanvraag, opmerkingen, toelichting bij bestanden en berichten van vóór het accepteren.
  // Contactgegevens halen we eruit; contact loopt via Pr3nt.
  const hide = (text = '') => String(text).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[e-mail]').replace(/(\+?\d[\d\s-]{7,}\d)/g, '[telefoon]');
  const fileNotes = (Array.isArray(quote.files) ? quote.files : []).filter((file) => file?.description || file?.material || file?.color).map((file) => `<li><strong>${e(file.originalName || 'Bestand')}</strong>: ${e(hide([file.description, file.material, file.color].filter(Boolean).join(' · ')))}</li>`).join('');
  const since = String(quote.producerAcceptedAt || '9999');
  const early = isProducer(user) ? (Array.isArray(quote.messages) ? quote.messages : []).filter((message) => message?.from === 'klant' && message.text && String(message.createdAt || '') < since) : [];
  const request = [
    quote.description ? `<p class="request-text">${e(hide(quote.description))}</p>` : '',
    quote.note && !/^afhalen op afspraak$/i.test(quote.note) ? `<p class="request-text"><span class="muted small">Opmerking</span><br>${e(hide(quote.note))}</p>` : '',
    fileNotes ? `<ul class="request-notes">${fileNotes}</ul>` : '',
    early.length ? `<div class="thread">${early.slice(-5).map((message) => `<div class="msg">${e(hide(message.text))}<small>${e(first)} · ${e(ago(message.createdAt))}</small></div>`).join('')}</div>` : '',
  ].join('');
  const requestPanel = `<section class="panel"><div class="panel-head"><h2>Aanvraag van ${e(first)}</h2>${quote.createdAt ? `<span class="muted small">${e(dateNl(quote.createdAt))}</span>` : ''}</div><div class="panel-body">${request || '<p class="muted small">De klant heeft geen extra toelichting gegeven.</p>'}</div></section>`;
  const files = (Array.isArray(quote.files) ? quote.files : []).filter((file) => file?.url);
  const filesUrl = `${action}/bestanden`;
  const canDownload = mine || isWorker(user);
  // Een nieuwe order mag een producent vóór accepteren wel bekijken (3D-voorbeeld), maar nog niet downloaden.
  const canPreview = canDownload || phase === 'new';
  // 3D-voorbeeld zoals de klant het ziet, alleen voor wie de bestanden mag downloaden. Laadt via de beveiligde downloadroute.
  const versions = fileVersions(quote);
  const hasPreview = canPreview && versions.all.some((item) => /\.(stl|obj)$/i.test(item.name));
  const previewUrl = (file) => (canDownload ? `${filesUrl}/${fileKey(file)}` : `${action}/voorbeeld/${fileKey(file)}`);
  const viewerHtml = '<div class="viewer-wrap"><div class="viewer" id="viewer"><div class="viewer-msg">3D-voorbeeld wordt geladen</div></div><div class="viewer-tools" hidden><button class="btn btn-quiet" type="button" data-viewer="spin" aria-pressed="true">Draaien</button><button class="btn btn-quiet" type="button" data-viewer="reset">Beginpositie</button><button class="btn btn-quiet" type="button" data-viewer="full">Volledig scherm</button></div></div>';
  const scripts = hasPreview ? viewerScript(quote, { first: (versions.current.find((item) => /\.(stl|obj)$/i.test(item.name)) || versions.current[0])?.index, urlFor: previewUrl }) : '';
  const models = versions.current.filter((item) => /\.(stl|obj)$/i.test(item.name));
  const previewList = models.length > 1 ? `<ul class="files">${models.map((item) => `<li class="file" data-file="${item.index}"><span class="file-ext">${e(item.name.split('.').pop().toUpperCase())}</span><div class="file-main"><strong title="${e(item.name)}">${e(item.name)}</strong></div><div class="file-actions"><button class="btn btn-quiet" type="button" data-preview="${item.index}">Bekijken</button></div></li>`).join('')}</ul>` : '';
  const fileList = files.length
    ? (canDownload ? `${hasPreview ? viewerHtml : ''}${filesBlock(quote, { e, urlFor: (item) => `${filesUrl}/${item.key}`, zipUrl: `${filesUrl}.zip`, preview: hasPreview })}` : (hasPreview ? `${viewerHtml}${previewList}` : `<p class="muted small">${plural(fileVersions(quote).current.length, 'bestand', 'bestanden')}. Downloaden kan na accepteren.</p>`))
    : '<p class="muted small">Geen bestanden bij deze order.</p>';
  const feeState = isEarned(quote) ? '<p class="muted small">Verdiend: telt mee in je volgende uitbetaling. <a href="/admin/work/vergoeding">Bekijk vergoeding</a></p>' : phase === 'new' ? '' : '<p class="muted small">Je verdient dit zodra de order verzonden is.</p>';
  const feePanel = `<section class="panel"><div class="panel-head"><h2>Vergoeding</h2><strong class="num">${fee.total ? euro(fee.total) : '-'}</strong></div><div class="panel-body"><dl class="spec"><dt>Printen</dt><dd>${euro(fee.print)}</dd>${fee.ship ? `<dt>Verzenden</dt><dd>${euro(fee.ship)} <span class="muted small">inpakken en wegbrengen; het label betaalt Pr3nt</span></dd><dt>Pakket</dt><dd>${e(packageOf(quote, settings).name)}</dd>` : '<dt>Verzenden</dt><dd class="muted">Niet nodig (afhalen of geen verzendkosten)</dd>'}</dl>${quote.producer && !isProducer(user) ? `<p class="muted small">Producent: ${e(producerName(quote.producer, settings))}</p>` : ''}${feeState}</div></section>`;
  let next = '';
  const check = stockCheck(quote, user, context);
  if (phase === 'new') next = '';
  else if (mine && phase === 'making') next = doneButton(quote, user, context, 'Print is klaar ✓');
  else if (mine && phase === 'ship' && waitsForLabel(quote)) next = `<div class="btn-row"><a class="btn btn-dark" href="/admin/labels?ids=${encodeURIComponent(quote.id)}">Verzendlabel maken</a></div><p class="muted small">Je maakt het label zelf; Pr3nt betaalt het. Daarna download je het hier en krijg je het ook als PDF per mail.</p>`;
  else if (mine && phase === 'ship') next = `<div class="btn-row">${quote.myParcelShipmentId ? `<a class="btn" href="/admin/quotes/${encodeURIComponent(quote.id)}/label">Label printen</a>` : ''}<form method="post" action="${action}/status"><button class="btn btn-dark" type="submit" name="status" value="shipped">Verzonden</button></form></div>${quote.myParcelShipmentId ? `<p class="muted small">Print het label, plak het op het pakket en breng het naar een ${e(carrierName(quote))}-punt. Bij Verzonden krijgt de klant de track & trace.</p>` : (chargedShipping(quote) && !isPickup(quote) ? '<p class="muted small">Track & trace is al ingevuld.</p>' : '<p class="muted small">Geen label nodig: deze klant haalt op of betaalde geen verzending. Overleg met Pr3nt hoe de print bij de klant komt.</p>')}`;
  // Nieuwe order: één regel met titel, vergoeding en voorraad links, de knop rechts.
  const stockLine = check && !check.unknown ? (check.ok ? `<span class="accept-stock is-ok">✓ ${e(check.label)} op voorraad</span>` : `<span class="accept-stock is-warn">⚠ ${e(check.text)} · <a href="/admin/filament">voorraad</a></span>`) : '';
  const acceptPanel = phase === 'new' ? `<section class="next next-accept" aria-label="Order accepteren"><div class="next-main"><div class="accept-info"><h2>Nieuwe order</h2><p>${fee.total ? `<span>Vergoeding <strong class="num">${euro(fee.total)}</strong></span>` : ''}${stockLine}</p></div>${acceptButton(action, check, true)}</div></section>` : '';
  const nextPanel = acceptPanel || (next ? `<section class="next" aria-label="Volgende stap"><span class="label">Volgende stap</span><div class="next-main"><div><h2>${e(statusText(quote))}</h2></div><div>${next}</div></div></section>` : '');
  const thread = producerConversation(quote, user).map((message) => {
    const me = message.from !== 'klant';
    const by = message.from === 'klant' ? first : message.producer ? (isProducer(user) && message.producer === user.username ? 'jij, als Pr3nt' : `${producerName(message.producer, settings)}, als Pr3nt`) : 'Pr3nt';
    return `<div class="msg${me ? ' me' : ''}">${e(message.text)}<small>${e(by)} · ${e(ago(message.createdAt))}</small></div>`;
  }).join('') || `<p class="empty">Nog geen berichten. Heb je een vraag voor ${e(first)}? Stel hem hier.</p>`;
  const chat = mine ? `<section class="panel" id="gesprek"><div class="panel-head"><h2>Contact met ${e(first)}</h2></div><div class="panel-body"><p class="callout"><strong>Je bent Pr3nt</strong>${e(contactRule)}</p><div class="thread">${thread}</div><form method="post" action="${action}/message" class="form"><label class="field"><span>Bericht aan ${e(first)} <small>(komt in het klantportaal, afzender Pr3nt)</small></span><textarea name="text" required maxlength="2000" data-autosize>${e(draft)}</textarea></label><div class="btn-row"><button class="btn btn-dark" type="submit">Versturen</button></div></form></div></section>` : '';
  const head = pageHead({ eyebrow: `<a href="/admin/work">Productie</a>`, title: e(orderTitle(quote, user)), text: `<span class="mono">${e(quote.id)}</span> · ${e(statusText(quote))}` });
  const body = `${flash ? notice(flash, /niet|mag/i.test(flash) ? 'warn' : '') : ''}${head}${nextPanel}<div class="grid-2"><div class="stack"><section class="panel"><div class="panel-head"><h2>Opdrachtomschrijving</h2></div><div class="panel-body">${spec}</div></section>${requestPanel}<section class="panel"><div class="panel-head"><h2>Bestanden</h2></div><div class="panel-body">${fileList}</div></section></div><div class="stack">${feePanel}${chat}</div></div>`;
  return renderAdmin({ title: orderTitle(quote, user), user, active: 'work', context, body, scripts });
}

// ---------- Filament ----------

// Keuzelijst met 'Nieuwe optie…'. admin.js toont dan een tekstveld en waarschuwt bij namen die op een bestaande lijken.
function optionSelect(name, label, values, { required = true, allowNew = true, newLabel = 'Nieuwe optie' } = {}) {
  const options = values.map((value) => `<option value="${e(value)}">${e(value)}</option>`).join('');
  const add = allowNew ? `<option value="__new">+ ${newLabel}…</option>` : '';
  const extra = allowNew ? `<input class="form-control" name="${name}New" maxlength="60" placeholder="${e(newLabel)}" hidden data-option-new data-options='${e(JSON.stringify(values))}'><small class="option-hint" hidden data-option-hint></small>` : '';
  return `<div class="field" data-option-field><label for="f-${name}-{{id}}"><span>${label}</span></label><select class="form-select" id="f-${name}-{{id}}" name="${name}" ${required ? 'required' : ''} data-option-select>${options}${add}</select>${extra}</div>`;
}

function filamentPage({ context, user, saved, charges = [], flash: flashText = '', account = null, saldo = 0 }) {
  const { filament, quotes, settings } = context;
  const admin = isAdmin(user);
  const producer = isProducer(user);
  const me = String(user.username || '').toLowerCase();
  const rows = stockRows(filament, quotes, settings, user);
  const all = [...filament.deliveries, ...filament.usage, ...filament.requests];
  const available = rows.reduce((sum, row) => sum + Math.max(0, row.availableGrams), 0);
  const low = rows.filter((row) => row.deliveredGrams > 0 && row.availableGrams < lowStockGrams);
  const colors = optionList(filament, 'color');
  const types = optionList(filament, 'type');
  const suppliers = optionList(filament, 'supplier');
  let counter = 0;
  const uniq = (html) => { counter += 1; return html.replaceAll('{{id}}', String(counter)); };
  const accounts = [{ username: 'admin', name: 'Admin', role: 'admin' }, ...settings.users];
  const roleName = (role) => (role === 'producer' ? 'producent' : role === 'admin' ? 'admin' : 'medewerker');
  // Alleen de admin kiest voor wie; iedereen anders ziet gewoon zijn eigen naam.
  const ownerField = (selected = '') => (admin
    ? `<label class="field"><span>Wie</span><select class="form-select" name="worker">${accounts.map((account) => `<option value="${e(account.username)}" ${selected === account.username ? 'selected' : ''}>${e(account.name || account.username)} (${roleName(account.role)})</option>`).join('')}</select></label>`
    : `<label class="field"><span>${producer ? 'Producent' : 'Medewerker'}</span><input class="form-control" value="${e(displayName(user) || user.username)}" disabled></label>`);
  const filamentFields = (gramsLabel = 'Aantal gram', { supplier = true } = {}) => uniq(`<div class="form-grid">${optionSelect('type', 'Materiaal', types, { newLabel: 'Nieuw materiaal', allowNew: admin })}${optionSelect('color', 'Kleur', colors, { newLabel: 'Nieuwe kleur' })}<label class="field"><span>${gramsLabel}</span><input class="form-control" name="grams" type="number" min="1" step="1" inputmode="numeric" required placeholder="1000"></label>${supplier ? optionSelect('supplier', 'Leverancier', suppliers, { newLabel: 'Nieuwe leverancier' }) : ''}</div>`);
  const dialog = (id, title, action, inner, submit) => `<dialog id="${id}" aria-labelledby="${id}-title"><div class="panel-head"><h2 id="${id}-title">${title}</h2><button class="btn btn-quiet" type="button" data-close>Sluiten</button></div><form class="panel-body form" method="post" action="${action}" data-option-form>${inner}<div class="btn-row"><button class="btn btn-dark" type="submit">${submit}</button><button class="btn btn-quiet" type="button" data-close>Annuleren</button></div></form></dialog>`;
  // Orders om verbruik aan te koppelen: een producent ziet alleen zijn eigen orders.
  const ownOrders = productionOrders(quotes).filter((quote) => !producer || sameUser(quote.producer, user.username));
  const orderField = `<label class="field"><span>Order <small>(optioneel)</small></span><select class="form-select" name="orderId"><option value="">Geen order</option>${ownOrders.map((quote) => `<option value="${e(quote.id)}">${e(quote.id)}${producer ? '' : ` · ${e(quote.name || '')}`}</option>`).join('')}</select></label>`;
  const shop = filament.shop;
  // Producenten zien alleen het totaal, niet de opbouw (inkoopprijs, verzending, marge).
  // Daarom per materiaal en kleur de eindprijzen voor 1 t/m 20 spoelen; '' is de prijs zonder eigen kleurprijs.
  const series = (type, color = '') => Array.from({ length: 20 }, (_, index) => shopQuote(shop, type, index + 1, color).amount);
  const totals = Object.fromEntries(shop.items.map((item) => [item.type, Object.fromEntries([['', series(item.type)], ...shopColors(shop, item.type).map((entry) => [entry.color, series(item.type, entry.color)])])]));
  // Kleuren: die Bambu Lab per materiaal verkoopt (data-for), plus de gewone kleuren voor materialen zonder kleurprijzen.
  const shopColorNames = [...new Set(shop.colors.map((entry) => entry.color))];
  const buyColors = [...new Set([...shopColorNames, ...colors])];
  const forTypes = (color) => shop.items.filter((item) => shopColors(shop, item.type).some((entry) => entry.color === color)).map((item) => item.type).join('|');
  const colorSelect = `<div class="field"><label for="f-buy-color"><span>Kleur</span></label><select class="form-select" id="f-buy-color" name="color" required data-shop-color>${buyColors.map((color) => `<option value="${e(color)}" data-for="${e(forTypes(color))}">${e(color)}</option>`).join('')}</select></div>`;
  const buyFields = uniq(`<div class="form-grid" data-shop='${e(JSON.stringify(totals))}'>${optionSelect('type', 'Materiaal', shop.items.map((item) => item.type), { allowNew: false })}${colorSelect}<label class="field"><span>Aantal spoelen <small>(1 kg per spoel)</small></span><input class="form-control" name="kilos" type="number" min="1" max="20" value="1" required></label><label class="field"><span>Totaal <small>(incl. verzendkosten)</small></span><input class="form-control" value="" disabled data-shop-total></label></div>`);
  const colorText = (type) => shopColors(shop, type).map((entry) => `${entry.color} ${String(entry.price).replace('.', ',')}`).join('\n');
  const shopRows = shop.items.map((item) => `<div class="form-grid"><label class="field"><span>Materiaal</span><input class="form-control" name="shopType" value="${e(item.type)}" maxlength="60"></label><label class="field"><span>Bambu Lab-prijs per spoel (€) <small>(als een kleur geen eigen prijs heeft)</small></span><input class="form-control" name="shopPrice" value="${e(String(item.price).replace('.', ','))}" inputmode="decimal"></label><label class="field span-2"><span>Prijs per kleur <small>(één per regel, bijv. "Blauw 24,99")</small></span><textarea class="form-control" name="shopColors" rows="3">${e(colorText(item.type))}</textarea></label></div>`).join('');
  const fetched = shop.fetchedAt ? `Laatst opgehaald bij Bambu Lab: ${new Date(shop.fetchedAt).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', dateStyle: 'medium', timeStyle: 'short' })}.` : 'Nog niet opgehaald bij Bambu Lab.';
  const shopDialog = admin ? dialog('dlg-shop', 'Prijzen filament via Pr3nt', '/admin/filament/prijzen', `<div class="btn-row"><button class="btn" type="submit" formaction="/admin/filament/prijzen/ophalen" formnovalidate>Prijzen ophalen bij Bambu Lab</button><span class="muted small">${e(fetched)}</span></div>${shopRows}<div class="form-grid"><label class="field"><span>Nieuw materiaal <small>(optioneel)</small></span><input class="form-control" name="shopType" maxlength="60"></label><label class="field"><span>Prijs per spoel (€)</span><input class="form-control" name="shopPrice" inputmode="decimal"></label><input type="hidden" name="shopColors" value=""></div><div class="form-grid"><label class="field"><span>Verzendkosten Bambu Lab (€)</span><input class="form-control" name="shopShipping" value="${e(String(shop.shipping).replace('.', ','))}" inputmode="decimal"></label><label class="field"><span>Gratis verzending vanaf (€, 0 = nooit)</span><input class="form-control" name="shopFreeFrom" value="${e(String(shop.freeFrom).replace('.', ','))}" inputmode="decimal"></label><label class="field"><span>Marge (%)</span><input class="form-control" name="shopMargin" value="${e(String(shop.margin).replace('.', ','))}" inputmode="decimal"></label></div><label class="check"><input type="checkbox" name="shopSpool" value="on" ${shop.spool ? 'checked' : ''}><span>Met spoel rekenen <small class="muted">(anders de navulling; niet elke kleur heeft een spoel)</small></span></label><p class="muted small">Ophalen zet per kleur de 1 kg-prijs van de Bambu Lab-webshop hier neer. Je kunt alles daarna nog aanpassen. Producenten zien alleen het totaal.</p>`, 'Prijzen opslaan') : '';
  // Betalen: eerst van het saldo; is dat te weinig, dan het verschil via Mollie (iDEAL). Live bijgewerkt in admin.js.
  const payBlock = producer ? `<div class="pay-split" data-available="${e(String(saldo))}"><span>Je saldo: <strong>${e(euro(saldo))}</strong></span><small class="muted" data-pay-split>Gaat van je volgende uitbetaling af.</small></div>` : '';
  const addressOk = Boolean(account && String(account.street || '').trim() && String(account.postalCode || '').trim() && String(account.city || '').trim());
  const addressBlock = !producer ? '' : addressOk
    ? `<p class="muted small">Bezorgen op: ${e([account.street, `${account.postalCode} ${account.city}`].join(', '))} · <a href="/admin/work/account#adres">wijzigen</a></p>`
    : `<fieldset class="address-step"><legend>Stap 2: waar mogen we het heen sturen?</legend><div class="form-grid"><label class="field span-2"><span>Straat en huisnummer</span><input class="form-control" name="street" required maxlength="160" autocomplete="street-address"></label><label class="field"><span>Postcode</span><input class="form-control" name="postalCode" required maxlength="12" autocomplete="postal-code"></label><label class="field"><span>Plaats</span><input class="form-control" name="city" required maxlength="80" autocomplete="address-level2"></label></div><p class="muted small">We bewaren dit bij je account, dan hoeft het de volgende keer niet meer.</p></fieldset>`;
  const dialogs = [
    dialog('dlg-use', 'Verbruik registreren', '/admin/filament/use', `${ownerField(me)}${filamentFields('Verbruikt (gram)')}${orderField}`, 'Verbruik opslaan'),
    producer
      ? dialog('dlg-request', 'Filament bij Pr3nt bestellen', '/admin/work/filament', `${buyFields}<label class="field"><span>Opmerking <small>(optioneel)</small></span><input class="form-control" name="note" maxlength="300" placeholder="Bijv. voor een grote order"></label>${payBlock}${addressBlock}`, 'Bestellen')
      : dialog('dlg-request', 'Filament aanvragen', '/admin/filament/request', `${filamentFields()}<label class="field"><span>Opmerking <small>(optioneel)</small></span><textarea class="form-control" name="note" placeholder="Bijv. voor de order van volgende week"></textarea></label>`, 'Aanvragen'),
    admin || producer ? dialog('dlg-delivery', producer ? 'Voorraad toevoegen' : 'Levering registreren', '/admin/filament/delivery', `${admin ? ownerField() : `${ownerField()}<p class="muted small">Zelf filament gekocht? Zet het hier op je voorraad, dan klopt de check bij nieuwe orders.</p>`}${filamentFields(producer ? 'Hoeveel gram' : 'Geleverd (gram)')}<label class="field"><span>Referentie <small>(optioneel)</small></span><input class="form-control" name="reference" placeholder="Bestelnummer of factuur"></label>`, producer ? 'Op voorraad zetten' : 'Levering opslaan') : '',
    shopDialog,
  ].join('');
  // Voorraadsleutels zijn kleine letters; toon de schrijfwijze zoals hij is ingevoerd.
  const original = (key, value) => {
    const found = all.map((item) => String(item[key] || '').trim()).find((text) => text.toLowerCase() === value);
    if (found) return found;
    return value.length <= 4 ? value.toUpperCase() : value.charAt(0).toUpperCase() + value.slice(1);
  };
  rows.forEach((row) => { row.color = original('color', row.color); row.type = original('type', row.type); row.supplier = row.supplier ? original('supplier', row.supplier) : ''; });
  const spools = rows.map((row, index) => {
    const pct = row.deliveredGrams > 0 ? Math.max(0, Math.min(100, Math.round((row.availableGrams / row.deliveredGrams) * 100))) : 0;
    const isLow = row.deliveredGrams > 0 && row.availableGrams < lowStockGrams;
    const fill = JSON.stringify({ color: row.color, type: row.type, supplier: row.supplier, ...(admin ? { worker: row.worker } : {}) });
    return `<article class="spool${isLow ? ' is-low' : ''}" style="--c:${swatch(row.color)};--fill:${pct};--i:${index}"><div class="spool-art" aria-hidden="true"><span></span></div><div class="spool-main"><strong>${e(row.color || 'Onbekend')}</strong><small>${e([row.type, row.supplier].filter(Boolean).join(' · '))}${admin ? ` · ${e(workerLabel(row.worker, settings))}` : ''}</small><span class="spool-grams num">${e(grams(row.availableGrams))}<small> over</small></span><span class="muted small">${e(grams(row.usedGrams))} gebruikt van ${e(grams(row.deliveredGrams))}</span></div><div class="spool-actions"><button class="btn btn-quiet" type="button" data-open="dlg-use" data-fill='${e(fill)}'>Verbruik</button>${isLow ? `<button class="btn" type="button" data-open="dlg-request" data-fill='${e(JSON.stringify({ color: row.color, type: row.type }))}'>Bijbestellen</button>` : ''}</div></article>`;
  }).join('');
  const tone = { aangevraagd: 'wait', besteld: 'act', geleverd: 'ok', verstuurd: 'ok', afgewezen: '' };
  let requests;
  if (producer) {
    const mine = charges.filter((charge) => sameUser(charge.producer, user.username) && !(charge.status === 'betalen' && charge.mollieStatus && ['canceled', 'expired', 'failed'].includes(charge.mollieStatus) && Date.now() - Date.parse(charge.createdAt) > 7 * 864e5)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const chargeRow = (charge) => charge.status === 'betalen'
      ? `<li class="request">${dot(charge.color)}<span><strong>${e(charge.label)}</strong><small>Nog ${e(euro(charge.toPay))} te betalen · ${e(ago(charge.createdAt))}</small></span><a class="btn btn-primary" href="/admin/work/filament/${encodeURIComponent(charge.id)}/betalen">Betalen</a></li>`
      : `<li class="request">${dot(charge.color)}<span><strong>${e(charge.label)}</strong><small>${e(euro(charge.amount))}${charge.paidOnline ? ` (waarvan ${e(euro(charge.paidOnline))} betaald)` : ''} · ${e(ago(charge.createdAt))}${charge.note ? ` · ${e(charge.note)}` : ''}</small></span><span class="pill ${tone[charge.status] || ''}">${e(humanize(charge.status || 'aangevraagd'))}</span></li>`;
    const openCount = mine.filter((charge) => charge.status === 'aangevraagd').length;
    requests = `<section class="panel"><div class="panel-head"><h2>Besteld bij Pr3nt</h2><span class="muted small">${openCount} open</span></div><div class="panel-body">${mine.length ? `<ul class="request-list">${mine.slice(0, 15).map(chargeRow).join('')}</ul>` : '<p class="empty">Nog niks besteld.</p>'}<p class="muted small">Wordt verrekend met je uitbetaling; een tekort betaal je via iDEAL.</p></div></section>`;
  } else {
    const visibleRequests = filament.requests.filter((request) => admin || request.worker === user.username);
    const open = visibleRequests.filter((request) => !['geleverd', 'afgewezen'].includes(request.status));
    const closed = visibleRequests.filter((request) => ['geleverd', 'afgewezen'].includes(request.status));
    const requestRow = (request) => {
      const buttons = admin && !['geleverd', 'afgewezen'].includes(request.status)
        ? `<form method="post" action="/admin/filament/request/${encodeURIComponent(request.id)}/status" class="btn-row">${request.status === 'aangevraagd' ? '<button class="btn" type="submit" name="status" value="besteld">Besteld</button>' : ''}<input type="hidden" name="registerDelivery" value="1"><button class="btn btn-primary" type="submit" name="status" value="geleverd" title="Zet de levering ook meteen op voorraad">Geleverd</button><button class="btn btn-quiet" type="submit" name="status" value="afgewezen">Afwijzen</button></form>`
        : request.note ? `<span class="muted small">${e(request.note)}</span>` : '';
      return `<li class="request">${dot(request.color)}<span><strong>${e(request.color)} ${e(request.type)} · ${e(grams(request.grams))}</strong><small>${e(workerLabel(request.worker, settings))} · ${e(request.supplier || '-')} · ${e(ago(request.createdAt))}</small></span><span class="pill ${tone[request.status] || ''}">${e(humanize(request.status || 'aangevraagd'))}</span>${buttons}</li>`;
    };
    requests = `<section class="panel"><div class="panel-head"><h2>Aanvragen</h2><span class="muted small">${open.length} open</span></div><div class="panel-body">${open.length ? `<ul class="request-list">${open.map(requestRow).join('')}</ul>` : '<p class="empty">Geen open aanvragen.</p>'}${closed.length ? `<details class="reveal"><summary class="btn btn-quiet">Afgerond (${closed.length})</summary><ul class="request-list">${closed.slice(0, 20).map(requestRow).join('')}</ul></details>` : ''}</div></section>`;
  }
  const usage = [...filament.usage].filter((item) => admin || String(item.worker || '').toLowerCase() === me).slice(0, 12).map((item) => `<li class="request">${dot(item.color)}<span><strong>${e(item.color)} ${e(item.type)} · ${e(grams(item.grams))}</strong><small>${e(workerLabel(item.worker, settings))}${item.orderId ? ` · ${e(item.orderId)}` : ''} · ${e(ago(item.createdAt))}</small></span></li>`).join('');
  // Admin: per producent een overzicht van wat er op voorraad ligt, ook wie nog niks heeft ingevoerd.
  const holders = admin ? [...new Set([...accounts.filter((account) => account.role === 'producer').map((account) => String(account.username).toLowerCase()), ...rows.map((row) => row.worker)])] : [];
  const holderName = (username) => (username === 'admin' ? 'Pr3nt (eigen voorraad)' : workerLabel(username, settings));
  const stockGroups = holders.map((username) => ({ username, name: holderName(username), rows: rows.filter((row) => row.worker === username) }))
    .sort((a, b) => (b.rows.length > 0) - (a.rows.length > 0) || a.name.localeCompare(b.name, 'nl'))
    .map((group) => {
      const total = group.rows.reduce((sum, row) => sum + Math.max(0, row.availableGrams), 0);
      const lines = group.rows.map((row) => {
        const pct = row.deliveredGrams > 0 ? Math.max(0, Math.min(100, Math.round((row.availableGrams / row.deliveredGrams) * 100))) : 0;
        const isLow = row.deliveredGrams > 0 && row.availableGrams < lowStockGrams;
        return `<tr${isLow ? ' class="is-low"' : ''}><td><span class="stock-name">${dot(row.color)}<span>${e(row.color || 'Onbekend')} ${e(row.type)}${row.supplier ? ` <small>${e(row.supplier)}</small>` : ''}</span></span></td><td style="width:28%"><span class="stock-bar" style="--c:${swatch(row.color)};--fill:${pct}"><i></i></span></td><td class="num"><strong>${e(grams(Math.max(0, row.availableGrams)))}</strong></td></tr>`;
      }).join('');
      return `<section class="panel"><div class="panel-head"><h2>${e(group.name)}</h2><span class="muted small">${group.rows.length ? `${e(grams(total))} · ${plural(group.rows.length, 'spoel', 'spoelen')}` : 'niks ingevoerd'}</span></div><div class="panel-body">${lines ? `<table class="stock-table">${lines}</table>` : '<p class="muted small">Nog geen filament ingevoerd.</p>'}</div></section>`;
    }).join('');
  const producerCount = holders.filter((username) => username !== 'admin' && rows.some((row) => row.worker === username)).length;
  const text = admin ? (rows.length ? `${grams(available)} op voorraad bij ${plural(producerCount, 'producent', 'producenten')}.` : '')
    : rows.length ? `${grams(available)} op voorraad.` : (producer ? 'Zet je spoelen hier op voorraad, dan zie je bij nieuwe orders of je ze kunt printen.' : '');
  const actions = `<button class="btn btn-primary" type="button" data-open="dlg-use">Verbruik registreren</button>${producer ? '<button class="btn" type="button" data-open="dlg-delivery">Voorraad toevoegen</button><button class="btn" type="button" data-open="dlg-request">Bij Pr3nt bestellen</button>' : `<button class="btn" type="button" data-open="dlg-request">Aanvragen</button>${admin ? '<button class="btn" type="button" data-open="dlg-delivery">Levering</button><button class="btn btn-quiet" type="button" data-open="dlg-shop">Prijzen</button>' : ''}`}`;
  const head = pageHead({ title: producer ? 'Mijn filament' : 'Filament', text: e(text), actions });
  const stock = admin && stockGroups ? `<div class="stock-groups" aria-label="Voorraad per producent">${stockGroups}</div>` : rows.length ? `<section class="spools" aria-label="Voorraad">${spools}</section>` : `<section class="panel">${emptyState('Nog geen filament op voorraad')}</section>`;
  const history = usage ? `<section class="panel"><div class="panel-head"><h2>Laatst verbruikt</h2></div><div class="panel-body"><ul class="request-list">${usage}</ul></div></section>` : '';
  const flash = flashText ? notice(flashText) : saved ? notice('Opgeslagen. Voorraad is bijgewerkt.') : '';
  return renderAdmin({ title: 'Filament', user, active: producer ? 'p-filament' : 'filament', context, body: `${flash}${head}${stock}<div class="grid-2">${requests}${history}</div>${dialogs}` });
}

// ---------- Instellingen (verzendkosten, team) ----------

function settingsPage({ context, user, saved }) {
  const { settings } = context;
    const userRow = (account, isNew = false) => {
    const username = String(account.username || '').toLowerCase();
    const name = account.name || username;
    return `<div class="member${isNew ? ' is-new' : ''}">${isNew ? '' : `<span class="avatar" aria-hidden="true">${e(initials(name))}</span>`}<label class="field"><span>Naam</span><input name="userDisplayName" value="${e(isNew ? '' : name)}" placeholder="Bijv. Sanne"></label><label class="field"><span>Gebruikersnaam</span><input name="userName" value="${e(username)}" autocomplete="off" ${isNew ? 'placeholder="sanne"' : ''}></label><label class="field"><span>Rol</span><select name="userRole"><option value="worker" ${account.role === 'worker' || !account.role ? 'selected' : ''}>Medewerker</option><option value="producer" ${account.role === 'producer' ? 'selected' : ''}>Producent (extern)</option><option value="admin" ${account.role === 'admin' ? 'selected' : ''}>Admin</option></select></label><label class="field"><span>${isNew ? 'Wachtwoord' : 'Nieuw wachtwoord'}</span><input name="userPassword" type="password" autocomplete="new-password" placeholder="${isNew ? 'Verplicht' : 'Leeg laten = houden'}"><input type="hidden" name="userPasswordHash" value="${e(account.passwordHash || '')}"></label><label class="field member-company"><span>Bedrijfsnaam <small>(alleen voor producenten: berichten met deze naam worden tegengehouden)</small></span><input name="userCompany" value="${e(account.company || '')}" placeholder="Bijv. Printwerk Jansen"></label>${isNew || account.role === 'admin' ? '' : `<button class="btn btn-quiet" type="submit" formaction="/admin/meekijken" formnovalidate name="username" value="${e(username)}" title="Bekijk de app zoals ${e(name)} hem ziet">Meekijken</button>`}${isNew ? '' : `<button class="btn btn-quiet danger-link" type="submit" name="deleteUser" value="${e(username)}" data-confirm-click="${e(name)} verwijderen? Die kan daarna niet meer inloggen.">Verwijderen</button>`}</div>`;
  };
  const team = settings.users.map((account) => userRow(account)).join('');
  const fallback = defaultPackageId(settings);
  const incl = (excl) => (Math.round(money(excl) * (1 + vatRatePercent() / 100) * 100) / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2 });
  const packageRows = packageOptions(settings).map((size) => `<div class="pkg-row"><div class="pkg-name"><strong>${e(size.name)}</strong><small class="muted">${e(size.hint)}</small></div><label class="field"><span>Klant betaalt excl. btw</span><input name="packagePrice_${size.id}" inputmode="decimal" value="${e(size.price)}" required pattern="\\d{1,4}([.,]\\d{1,2})?"><small class="muted">€ ${incl(size.price)} incl. btw</small></label><label class="field"><span>Vervoerder</span><select name="packageCarrier_${size.id}">${myParcelCarriers.map((carrier) => `<option value="${carrier.id}" ${carrier.id === size.carrier ? 'selected' : ''}>${e(carrier.name)}</option>`).join('')}</select>${size.id === 'mailbox' ? '<small class="muted">Brievenbuspakje kan via MyParcel alleen met PostNL</small>' : ''}</label><label class="field"><span>MyParcel-type</span><select name="packageType_${size.id}">${myParcelTypes.map((type) => `<option value="${type.id}" ${type.id === size.packageType ? 'selected' : ''}>${e(type.name)}</option>`).join('')}</select></label><label class="check"><input type="checkbox" name="packageLarge_${size.id}" ${size.largeFormat ? 'checked' : ''}><span>Groot formaat <small class="muted">(boven 100 × 50 × 50 cm)</small></span></label><label class="check"><input type="radio" name="defaultPackage" value="${size.id}" ${fallback === size.id ? 'checked' : ''}><span>Standaard</span></label></div>`).join('');
  const shippingPanel = `<section class="panel" id="verzendkosten"><div class="panel-head"><h2>Verzendkosten</h2><span class="muted small">per pakketmaat</span></div><div class="panel-body"><p class="muted small">Kies je bij een offerte een maat, dan komt deze prijs als verzendregel in de offerte en gaat het juiste pakkettype naar MyParcel. De standaardmaat geldt voor offertes en webshoporders zonder gekozen maat.</p><div class="pkg-rows">${packageRows}</div></div></section>`;
  const head = pageHead({ title: 'Instellingen', text: 'Verzendkosten, team en producenten.' });
  const body = `<form method="post" action="/admin/work/options" class="settings" data-dirty-form id="settings-form"><input type="hidden" name="printerCount" value="${e(settings.printerCount)}">${settings.printers.map((printer) => `<input type="hidden" name="printerName" value="${e(printer.name)}">`).join('')}${shippingPanel}<section class="panel" id="handtekening"><div class="panel-head"><h2>Handtekening mailing</h2><a class="btn" href="/admin/instellingen/handtekening">Wijzigen</a></div><div class="panel-body"><p class="muted small">Tekst, logo en vaste bijlagen onder elke mailing aan producenten.</p></div></section><section class="panel" id="team"><div class="panel-head"><h2>Team</h2><span class="muted small">${plural(settings.users.length, 'account', 'accounts')} naast de hoofdbeheerder</span></div><div class="panel-body"><div class="team">${team || '<p class="empty">Nog geen extra accounts. Voeg hieronder een collega toe.</p>'}</div><details class="reveal"><summary class="btn">+ Teamlid toevoegen</summary>${userRow({ role: 'worker' }, true)}</details><p class="muted small">Medewerkers zien productie en filament. Producenten (extern) zien alleen nieuwe orders en hun eigen orders. Admins zien alles.</p></div></section><div class="savebar" data-savebar><span class="savebar-text" data-save-text>Alles is opgeslagen</span><button class="btn btn-primary" type="submit">Opslaan</button></div></form>`;
  return renderAdmin({ title: 'Instellingen', user, active: 'options', context, body: (saved ? notice('Instellingen opgeslagen.') : '') + head + body });
}

// ---------- Cijfers ----------

function weekKey(date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

function statsPage({ context, user }) {
  const { quotes, settings } = context;
  const all = quotes.filter((quote) => !quote.archivedAt);
  const paidList = all.filter((quote) => quote.paidAt);
  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const lastMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const lastMonth = lastMonthDate.toISOString().slice(0, 7);
  const revenue = (list) => list.reduce((sum, quote) => sum + quoteTotalInclVat(quote), 0);
  const thisMonth = paidList.filter((quote) => String(quote.paidAt).slice(0, 7) === month);
  const prevMonth = paidList.filter((quote) => String(quote.paidAt).slice(0, 7) === lastMonth);
  const delta = revenue(prevMonth) > 0 ? Math.round(((revenue(thisMonth) - revenue(prevMonth)) / revenue(prevMonth)) * 100) : null;
  const since = Date.now() - 90 * 86400000;
  const recentPaid = paidList.filter((quote) => new Date(quote.paidAt).getTime() >= since);
  const sentRecent = all.filter((quote) => quote.quoteSentAt && new Date(quote.quoteSentAt).getTime() >= since);
  const conversion = sentRecent.length ? Math.round((sentRecent.filter((quote) => quote.paidAt).length / sentRecent.length) * 100) : null;
  const leadDays = recentPaid.map((quote) => (new Date(quote.paidAt) - new Date(quote.createdAt)) / 86400000).filter((days) => days >= 0).sort((a, b) => a - b);
  const median = leadDays.length ? leadDays[Math.floor(leadDays.length / 2)] : null;
  const avg = recentPaid.length ? revenue(recentPaid) / recentPaid.length : 0;
  const kpis = [
    ['Omzet deze maand', euro(revenue(thisMonth)), delta === null ? 'incl. btw' : `${delta >= 0 ? '+' : ''}${delta}% t.o.v. vorige maand`, delta === null ? '' : delta >= 0 ? 'up' : 'down'],
    ['Betaalde orders', String(thisMonth.length), 'deze maand'],
    ['Gemiddelde order', recentPaid.length ? euro(avg) : '-', 'laatste 90 dagen'],
    ['Offerte wordt order', conversion === null ? '-' : `${conversion}%`, 'van verstuurde offertes, 90 dagen'],
    ['Aanvraag tot betaling', median === null ? '-' : `${median < 1 ? '< 1' : Math.round(median)} ${median !== null && Math.round(median) === 1 ? 'dag' : 'dagen'}`, 'mediaan, 90 dagen'],
  ].map(([label, value, hint, trend], index) => `<div class="kpi" style="--i:${index}"><span class="label">${label}</span><strong class="num">${e(value)}</strong><small class="${trend || ''}">${e(hint)}</small></div>`).join('');
  const weeks = Array.from({ length: 8 }, (_, index) => weekKey(new Date(Date.now() - (7 - index) * 7 * 86400000)));
  const perWeek = weeks.map((week) => ({ week, created: all.filter((quote) => quote.createdAt && weekKey(new Date(quote.createdAt)) === week).length, paid: paidList.filter((quote) => weekKey(new Date(quote.paidAt)) === week).length }));
  const max = Math.max(1, ...perWeek.map((item) => Math.max(item.created, item.paid)));
  const best = [...perWeek].sort((a, b) => b.created - a.created)[0];
  const chart = `<div class="bars" role="img" aria-label="Aanvragen en betaalde orders per week">${perWeek.map((item, index) => `<div class="bar-col" style="--i:${index}"><div class="bar-pair"><i class="bar-a" style="--h:${(item.created / max) * 100}%" title="${item.created} aanvragen"></i><i class="bar-b" style="--h:${(item.paid / max) * 100}%" title="${item.paid} betaald"></i></div><span>${dateFromKey(item.week).getUTCDate()}/${dateFromKey(item.week).getUTCMonth() + 1}</span></div>`).join('')}</div><p class="legend"><span class="key-a">Aanvragen</span><span class="key-b">Betaald</span>${best?.created ? `<span class="muted">Drukste week: ${dateFromKey(best.week).getUTCDate()}/${dateFromKey(best.week).getUTCMonth() + 1} met ${plural(best.created, 'aanvraag', 'aanvragen')}</span>` : ''}</p>`;
  const tally = (key) => {
    const counts = new Map();
    all.forEach((quote) => { const value = String(quote[key] || '').trim(); if (value) counts.set(value, (counts.get(value) || 0) + 1); });
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  };
  const tallyList = (entries, withDot) => {
    const top = Math.max(1, ...entries.map(([, count]) => count));
    return entries.length ? `<ul class="hbars">${entries.map(([label, count], index) => `<li style="--w:${(count / top) * 100}%;--i:${index}${withDot ? `;--c:${swatch(label)}` : ''}"><span>${withDot ? dot(label) : ''}${e(label)}</span><i></i><strong class="num">${count}</strong></li>`).join('')}</ul>` : '<p class="empty">Nog geen gegevens.</p>';
  };
  const production = productionOrders(quotes);
  const plannedHours = production.filter((quote) => quote.scheduledStartAt).reduce((sum, quote) => sum + printHours(quote), 0);
  const payout = quotes.filter((quote) => isEarned(quote) && String(quote.shippedAt || '').slice(0, 7) === month).reduce((sum, quote) => sum + feeLine(quote).total, 0);
  const workshop = `<dl class="spec"><dt>In productie</dt><dd>${plural(production.length, 'order', 'orders')}</dd><dt>Ingeplande printuren</dt><dd>${e(hoursText(plannedHours))}</dd><dt>Productievergoeding</dt><dd>${e(euro(payout))} verdiend deze maand · <a href="/admin/uitbetalen">uitbetalen</a></dd><dt>Verzendlabels klaar</dt><dd>${all.filter((quote) => quote.myParcelShipmentId).length}</dd><dt>Spoedorders actief</dt><dd>${all.filter((quote) => isRush(quote) && !['shipped', 'delivered'].includes(quote.status)).length}</dd></dl>`;
  const head = pageHead({ title: 'Cijfers', text: thisMonth.length ? `Deze maand ${plural(thisMonth.length, 'betaalde order', 'betaalde orders')}.` : 'Nog geen betaalde orders deze maand.' });
  const body = `<section class="kpis">${kpis}</section><div class="grid-2"><section class="panel"><div class="panel-head"><h2>Per week</h2><span class="muted small">laatste 8 weken</span></div><div class="panel-body">${chart}</div></section><section class="panel"><div class="panel-head"><h2>Productie</h2></div><div class="panel-body">${workshop}</div></section></div><div class="grid-2 even"><section class="panel"><div class="panel-head"><h2>Populairste kleuren</h2></div><div class="panel-body">${tallyList(tally('color'), true)}</div></section><section class="panel"><div class="panel-head"><h2>Materialen</h2></div><div class="panel-body">${tallyList(tally('material'), false)}</div></section></div>`;
  return renderAdmin({ title: 'Cijfers', user, active: 'stats', context, body: head + body });
}

// Bedrijfsnaam van een producent staat in Instellingen > Team (niet in de inlog-cookie).
async function companyOf(user) {
  const settings = await readSettings();
  return settings.users.find((account) => account.username === user.username)?.company || '';
}

// ---------- Routes ----------

export function registerWorkViewRoutes(app) {
  const admin = adminOnly();

  app.get('/admin/work', teamOnly, async (req, res) => {
    await updateMissingProductionPrices().catch(() => {});
    const context = await adminContext(req.internalUser);
    const flash = req.query.taken === '1' ? 'Net te laat: die order is al door een andere producent geaccepteerd.' : '';
    const balance = isProducer(req.internalUser) ? balanceOf(req.internalUser.username, context.quotes, await readPayouts()) : null;
    res.send(workPage({ context, user: req.internalUser, moved: String(req.query.moved || ''), flash, balance }));
  });

  // De planning is weg: oude links komen gewoon op Productie uit.
  app.get('/admin/work/agenda', teamOnly, (req, res) => res.redirect('/admin/work'));

  const findVisible = async (req) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (!quote || !canSee(req.internalUser, quote)) return { quotes, quote: null };
    // Nieuwe orders die niet bij deze producent passen (pauze, ander materiaal) laten we niet zien.
    if (isProducer(req.internalUser) && phaseOf(quote) === 'new' && !offeredTo(req.internalUser, quote, await readSettings())) return { quotes, quote: null };
    return { quotes, quote };
  };
  const notFound = async (req, res) => {
    const context = await adminContext(req.internalUser);
    return res.status(404).send(renderAdmin({ title: 'Niet gevonden', user: req.internalUser, active: 'work', context, body: `${pageHead({ eyebrow: 'Productie', title: 'Deze order is er niet (meer)', text: 'Misschien heeft iemand anders hem al geaccepteerd.' })}<a class="btn btn-dark" href="/admin/work">Naar productie</a>` }));
  };

  app.get('/admin/work/orders/:id', teamOnly, async (req, res) => {
    const { quotes, quote } = await findVisible(req);
    if (!quote) return notFound(req, res);
    const context = await adminContext(req.internalUser, { quotes });
    const flash = req.query.sent === '1' ? 'Bericht verstuurd. De klant ziet het in het portaal, met Pr3nt als afzender.' : req.query.accepted === '1' ? 'Geaccepteerd. Deze order is nu van jou.' : req.query.filament === '1' ? 'Let op: je filament lijkt niet genoeg voor deze order. Kijk hieronder wat er mist.' : '';
    res.send(orderPage({ quote, context, user: req.internalUser, flash }));
  });

  // Downloads: alleen voor wie de order heeft (eigen team, of de producent die hem accepteerde).
  // Een producent kan zo nooit bestanden van een nieuwe of andermans order ophalen.
  const mayDownload = (user, quote) => isWorker(user) || (isMine(user, quote) && phaseOf(quote) !== 'new');
  app.get('/admin/work/orders/:id/bestanden.zip', teamOnly, async (req, res) => {
    const { quote } = await findVisible(req);
    if (!quote || !mayDownload(req.internalUser, quote)) return notFound(req, res);
    const first = String(quote.name || '').trim().split(/\s+/)[0] || 'order';
    return sendZip(res, fileVersions(quote).current, `pr3nt-${first}-${quote.id.replace(/^quote-/, '')}.zip`);
  });
  // 3D-voorbeeld vóór accepteren: alleen STL/OBJ, alleen orders die deze producent mag zien (findVisible), niet als download.
  app.get('/admin/work/orders/:id/voorbeeld/:key', teamOnly, async (req, res) => {
    const { quote } = await findVisible(req);
    if (!quote || !(mayDownload(req.internalUser, quote) || phaseOf(quote) === 'new')) return notFound(req, res);
    const item = findFile(quote, String(req.params.key || ''));
    if (!item || !/\.(stl|obj)$/i.test(item.name)) return notFound(req, res);
    res.setHeader('Cache-Control', 'private, no-store');
    return sendStoredFile(res, item, { inline: true });
  });
  app.get('/admin/work/orders/:id/bestanden/:key', teamOnly, async (req, res) => {
    const { quote } = await findVisible(req);
    if (!quote || !mayDownload(req.internalUser, quote)) return notFound(req, res);
    const item = findFile(quote, String(req.params.key || ''));
    if (!item) return notFound(req, res);
    return sendStoredFile(res, item);
  });

  // Accepteren is 'wie het eerst komt': twee lagen bescherming tegen dubbele orders.
  // 1. Binnen dit proces één accept tegelijk (wachtrij).
  // 2. Een claimbestand dat het besturingssysteem maar één keer laat aanmaken (ook bij meerdere processen).
  let queue = Promise.resolve();
  const exclusive = (task) => { const run = queue.then(task, task); queue = run.catch(() => {}); return run; };

  app.post('/admin/work/orders/:id/accept', teamOnly, async (req, res) => {
    const user = req.internalUser;
    // Filament mist? Eerst waarschuwen op de orderpagina; met 'Toch printen' (force) gaat het gewoon door.
    if (isProducer(user) && req.body?.force !== '1') {
      const [quotes, filament, settings] = await Promise.all([readQuotes(), readFilament(), readSettings()]);
      const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
      if (quote && phaseOf(quote) === 'new' && !stockCheckOff(user, settings) && !filamentCheck(quote, user.username, filament).ok) return res.redirect(`/admin/work/orders/${encodeURIComponent(quote.id)}?filament=1`);
    }
    const result = await exclusive(async () => {
      const quotes = await readQuotes();
      const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
      if (quote && sameUser(quote.producer, user.username)) return { state: 'ok', quote, again: true };
      if (!quote || !inProduction(quote) || phaseOf(quote) !== 'new') return { state: 'taken' };
      if (isProducer(user) && !offeredTo(user, quote, await readSettings())) return { state: 'taken' };
      const now = new Date().toISOString();
      const fee = producerFee(quote);
      const claim = await claimOrder(quote.id, { producer: user.username, at: now, fee }, { releasedAt: quote.producerReleasedAt || '' });
      if (!claim.ok) return { state: 'taken' };
      quote.producer = user.username;
      quote.producerAcceptedAt = now;
      quote.producerFee = fee;
      quote.status = 'print_queue';
      quote.updatedAt = now;
      await writeQuotes(quotes);
      return { state: 'ok', quote };
    });
    if (result.state !== 'ok') return res.redirect('/admin/work?taken=1');
    if (isProducer(user) && !result.again) notifyProducerAccepted(user.username, result.quote).catch((error) => console.warn('[producent-mail] acceptmail niet verstuurd:', error.message));
    return res.redirect(`/admin/work/orders/${encodeURIComponent(req.params.id)}?accepted=1`);
  });

  app.post('/admin/work/orders/:id/status', teamOnly, async (req, res) => {
    const user = req.internalUser;
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (!quote || !isMine(user, quote) || phaseOf(quote) === 'new') return notFound(req, res);
    const next = String(req.body?.status || '');
    const allowed = { making: 'ready_to_ship', ship: 'shipped' }[phaseOf(quote)];
    if (next !== allowed) return res.redirect(`/admin/work/orders/${encodeURIComponent(quote.id)}`);
    if (next === 'shipped' && waitsForLabel(quote)) return res.redirect(`/admin/work/orders/${encodeURIComponent(quote.id)}`);
    const now = new Date().toISOString();
    // Orders in hetzelfde pakket (één label) gaan samen op Verzonden.
    const together = next === 'shipped' && quote.myParcelShipmentId
      ? quotes.filter((item) => item.id === quote.id || (item.myParcelShipmentId === quote.myParcelShipmentId && !item.archivedAt && item.status === 'ready_to_ship' && isMine(user, item)))
      : [quote];
    // Gevraagd bij 'Print is klaar': filament van de voorraad van de producent afhalen.
    if (next === 'ready_to_ship' && req.body?.deduct === '1') {
      const printer = String(quote.producer || user.username || '').toLowerCase();
      await deductForOrder(quote, printer, req.body.deductGrams || orderGrams(quote), user.imp?.username || user.username).catch((error) => console.warn('[filament] niet afgeschreven:', error.message));
    }
    together.forEach((item) => {
      item.status = next;
      item.updatedAt = now;
      if (next === 'ready_to_ship') item.readyAt = now;
      if (next === 'shipped') {
        item.shippedAt = now;
        fillTrackingFromMyParcel(item);
        // Vergoeding vastzetten: dit bedrag komt in de uitbetaling.
        if (item.producer && !item.producerFee?.total) item.producerFee = producerFee(item);
      }
    });
    await writeQuotes(quotes);
    if (next === 'shipped') together.filter((item) => item.email).forEach((item) => sendCustomerMail(item, 'Je print is verzonden', 'Je pakket is verzonden. De track & trace staat in je klantportaal.', 'Bekijk verzending').catch((error) => console.warn('Verzendmail niet verstuurd:', error.message)));
    return res.redirect(`/admin/work?moved=${encodeURIComponent(quote.id)}#q-${encodeURIComponent(quote.id)}`);
  });

  app.post('/admin/work/orders/:id/message', teamOnly, async (req, res) => {
    const user = req.internalUser;
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    if (!quote || !isMine(user, quote) || phaseOf(quote) === 'new') return notFound(req, res);
    const text = String(req.body?.text || '').replace(/[<>]/g, '').trim().slice(0, 2000);
    if (!text) return res.redirect(`/admin/work/orders/${encodeURIComponent(quote.id)}#gesprek`);
    const reason = isProducer(user) ? blockedReason(text, user.company ? user : { company: await companyOf(user) }) : '';
    if (reason) {
      const context = await adminContext(user, { quotes });
      return res.status(422).send(orderPage({ quote, context, user, draft: text, flash: `Niet verstuurd: je bericht bevat ${reason}. Dat mag niet in contact met de klant. Pas het aan en probeer opnieuw.` }));
    }
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    const now = new Date().toISOString();
    quote.messages.push({ from: 'pr3nt', text, createdAt: now, producer: user.username });
    quote.updatedAt = now;
    // De klant krijgt een seintje van pr3nt (afzender en antwoordadres Pr3nt) en leest/antwoordt in het portaal.
    // Hoogstens één mail per uur per order, zodat een paar berichten achter elkaar geen mailregen geven.
    const notify = quote.email && (!quote.messageMailAt || Date.parse(now) - Date.parse(quote.messageMailAt) > 60 * 60 * 1000);
    if (notify) quote.messageMailAt = now;
    await writeQuotes(quotes);
    if (notify) sendCustomerMail(quote, 'Nieuw bericht over je print', 'We hebben een vraag of update over je print voor je klaargezet. Lees en beantwoord het bericht in je klantportaal, dan kunnen we verder.', 'Lees het bericht').catch((error) => console.warn('Berichtmail niet verstuurd:', error.message));
    return res.redirect(`/admin/work/orders/${encodeURIComponent(quote.id)}?sent=1#gesprek`);
  });

  // Filament: eigen team én producenten. Een producent ziet alleen zijn eigen spoelen, verbruik en bestellingen.
  app.get('/admin/filament', teamOnly, async (req, res) => {
    const user = req.internalUser;
    // Je ziet de spoelen die bijna op zijn hier staan; daarna telt de melding in het menu niet meer mee.
    const before = await adminContext(user);
    await markSeen(user.username, stockRows(before.filament, before.quotes, before.settings, user).filter((row) => row.deliveredGrams > 0 && row.availableGrams < lowStockGrams)).catch(() => {});
    const context = await adminContext(user, { quotes: before.quotes, settings: before.settings, filament: before.filament });
    const payouts = isProducer(user) ? await readPayouts() : { charges: [], payouts: [] };
    const charges = payouts.charges || [];
    const account = isProducer(user) ? (context.settings.users || []).find((item) => sameUser(item.username, user.username)) || null : null;
    const available = isProducer(user) ? availableFor(user.username, context.quotes, payouts) : 0;
    const fetched = Number(req.query.bambu);
    const flash = req.query.sent === '1' ? 'Besteld. Je ziet hier wanneer Pr3nt het verstuurt; dan staat het ook in je voorraad.'
      : req.query.betaald ? 'Bedankt voor je betaling. Zodra Mollie hem bevestigt, gaat je bestelling naar Pr3nt.'
      : req.query.mollie === '0' ? 'Betalen via Mollie lukt nu even niet. Je bestelling staat klaar; probeer het later opnieuw met de knop Betalen.'
      : req.query.adres === '0' ? 'Vul eerst je afleveradres in, dan kun je bestellen.'
      : req.query.adres === '1' ? 'Adres opgeslagen.'
      : req.query.bambu === undefined || !isAdmin(user) ? ''
      : fetched > 0 ? `${fetched} kleurprijzen opgehaald bij Bambu Lab.${req.query.mist ? ` Niet gevonden: ${String(req.query.mist).slice(0, 120)}. Vul die zelf in bij Prijzen.` : ''}`
      : `Ophalen bij Bambu Lab lukte niet (${String(req.query.fout || '').slice(0, 120)}). Je ingevulde prijzen blijven staan; pas ze aan bij Prijzen.`;
    res.send(filamentPage({ context, user, saved: req.query.saved === '1', charges, flash, account, saldo: available }));
  });

  app.get(['/admin/work/options', '/admin/users'], admin, async (req, res) => {
    const context = await adminContext(req.internalUser);
    res.send(settingsPage({ context, user: req.internalUser, saved: req.query.saved === '1' }));
  });

  // Meekijken als producent of medewerker, om mee te kijken en te troubleshooten. Terug via de balk bovenin.
  app.post('/admin/meekijken', admin, async (req, res) => {
    if (req.internalUser.imp) return res.redirect('/admin');
    const username = String(req.body?.username || '').trim().toLowerCase();
    const account = (await readSettings()).users.find((item) => String(item.username).toLowerCase() === username && item.role !== 'admin');
    if (!account) return res.redirect('/admin/work/options#team');
    console.log(`[meekijken] ${req.internalUser.username} kijkt mee als ${account.username}`);
    startImpersonation(res, req.internalUser, account);
    return res.redirect(isProducer(account) ? '/admin/work/overzicht' : '/admin/work');
  });

  app.post('/admin/meekijken/stop', (req, res) => {
    const user = sessionUser(req);
    if (!stopImpersonation(res, user)) return res.redirect('/admin');
    return res.redirect('/admin/work/options#team');
  });

  app.get('/admin/work/stats', admin, async (req, res) => {
    const context = await adminContext(req.internalUser);
    res.send(statsPage({ context, user: req.internalUser }));
  });
}

