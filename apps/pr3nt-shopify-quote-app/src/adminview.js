// Beheer: inloggen, orderoverzicht, archief en orderdetail in de pr3nt-huisstijl.
// De opslaan-routes (POST) blijven in admin.js, mollie.js, statusmails.js en myparcel.js; deze module toont alleen.
import { randomUUID } from 'node:crypto';
import { e, logo, renderDocument, assetVersion } from './ui/layout.js';
import {
  staffOnly, adminOnly, renderAdmin, pageHead, notice, emptyState, dot, euro, ago, displayName, initials, plural, clockText, timeOnly, swatch, hoursText,
} from './ui/adminshell.js';
import {
  steps, stepIndex, statusPill, statusText, groups, groupsOf, isRush, isPaid, isAccepted, isWaiting, isSystemMessage, conversation, waitsForReply, lastActivity,
  needsQuote, needsPlanning, adminContext, printHours, printerOf, statusTone,
} from './ui/orders.js';
import {
  readQuotes, writeQuotes, ensurePortalToken, applyAutomaticStatus, portalUrl, archiveRetentionDays, archiveDeleteDate,
} from './admin.js';
import { authenticateUser, setInternalSession, sessionUser, isAdmin, isWorker, isTeam, isProducer, canCreateShipment, isPickup, chargedShipping } from './myparcel.js';
import { updateMissingProductionPrices } from './productionpricing.js';
import { carriers, carrierOf, carrierName, trackingUrl } from './carriers.js';
import { shippingOf } from './shippingcontext.js';
import { quoteLines, quoteSubtotalExVat, quoteVatAmount, quoteTotalInclVat, vatRatePercent, money, fmt } from './vat.js';
import { viewerScript, quoteFiles, fileName, fileExt } from './portalview.js';
import { filesBlock, fileVersions, findFile } from './orderfiles.js';
import { printOptionsHtml } from './printoptions.js';
import { producerFee } from './producers.js';
import { packageOptions, packageOf, pickupOption, shippingLineFor } from './packages.js';
import { readReminderState, reminderEntry, reminderStatus } from './quotereminders.js';
import { readAutoQuoteSettings, autoQuoteSummary, autoQuoteAgainForm, mailIntroField } from './autoquote.js';

// ---------- Inloggen ----------

function safeNext(value = '', user = null) {
  const next = String(value || '');
  if (!next.startsWith('/admin') || next.startsWith('//') || next.startsWith('/admin/login')) return '';
  if (isProducer(user) && !/^\/admin\/work/.test(next)) return '';
  if (!isAdmin(user) && !/^\/admin\/(work|filament)/.test(next)) return '';
  return next;
}

function homeFor(user) {
  return isAdmin(user) ? '/admin' : isProducer(user) ? '/admin/work/overzicht' : '/admin/work';
}

function loginPage({ error = '', next = '', username = '' } = {}) {
  const stack = Array.from({ length: 7 }, (_, index) => `<span style="--i:${index}"></span>`).join('');
  const body = `<div class="login"><section class="login-art" aria-hidden="true">${logo()}<div class="login-print"><div class="login-stack">${stack}</div><div class="login-head"><i></i></div><div class="login-bed"></div></div></section><section class="login-form"><div class="login-card"><div class="login-mobile-logo">${logo()}</div><h1>Inloggen</h1>${error ? `<div class="callout warn" role="alert">${e(error)}</div>` : ''}<form class="form" method="post" action="/admin/login"><input type="hidden" name="next" value="${e(next)}"><label class="field"><span>Gebruikersnaam</span><input name="username" autocomplete="username" value="${e(username)}" required ${username ? '' : 'autofocus'}></label><label class="field"><span>Wachtwoord</span><input name="password" type="password" autocomplete="current-password" required ${username ? 'autofocus' : ''}></label><button class="btn btn-dark btn-block" type="submit">Inloggen</button></form></div></section></div>`;
  return renderDocument({ title: 'Inloggen', bodyClass: 'is-login', body, scripts: `<script src="/assets/portal.js?v=${assetVersion}" defer></script>` });
}

// ---------- Orderoverzicht ----------

function firstName(quote) {
  return String(quote.name || '').trim().split(/\s+/)[0] || 'de klant';
}

function sortOrders(list) {
  const weight = (quote) => (isRush(quote) && !['shipped', 'delivered'].includes(quote.status) ? 0 : 2) + (statusTone(quote) === 'wait' || waitsForReply(quote) ? 0 : 1);
  return [...list].sort((a, b) => weight(a) - weight(b) || lastActivity(b).localeCompare(lastActivity(a)));
}

function orderRow(quote, tab) {
  const total = quoteTotalInclVat(quote);
  const groupList = groupsOf(quote);
  const search = [quote.name, quote.email, quote.id, quote.webshopOrderId, quote.material, quote.color, quote.phone, quote.source === 'webshop' ? 'webshop' : ''].filter(Boolean).join(' ').toLowerCase();
  const reply = waitsForReply(quote) ? '<span class="msg-flag">Nieuw bericht</span>' : '';
  const rush = isRush(quote) && !['shipped', 'delivered'].includes(quote.status) ? '<em class="tag-rush">Spoed</em>' : '';
  const shop = quote.source === 'webshop' ? '<em class="tag-shop">Webshop</em>' : quote.source === 'manual' ? '<em class="tag-shop">Zelf ingevoerd</em>' : '';
  return `<a class="order-row${rush ? ' is-rush' : ''}" href="/admin/quotes/${encodeURIComponent(quote.id)}" data-groups="${groupList.join(' ')}" data-search="${e(search)}"${groupList.includes(tab) ? '' : ' hidden'}><span class="order-who"><span class="avatar sm" aria-hidden="true">${e(initials(quote.name))}</span><span><strong>${e(quote.name || 'Onbekend')}</strong><small class="mono">${e(quote.id)}</small></span></span><span class="order-what">${dot(quote.color)}<span>${e([quote.material, quote.color].filter(Boolean).join(' · ') || 'Print')}</span>${shop}${rush}</span><span class="order-status">${statusPill(quote)}${reply}</span><span class="order-amount num">${total > 0 ? euro(total) : '<span class="muted">Nog geen prijs</span>'}</span><span class="order-when">${e(ago(lastActivity(quote)))}</span><span class="order-go" aria-hidden="true">→</span></a>`;
}

function todoCards(active) {
  const fresh = active.filter(needsQuote);
  const replies = active.filter(waitsForReply);
  const plan = active.filter(needsPlanning);
  const ship = active.filter((quote) => quote.status === 'ready_to_ship');
  const oldest = fresh.map((quote) => quote.createdAt).filter(Boolean).sort()[0];
  const names = (list) => list.slice(0, 2).map(firstName).join(' en ') + (list.length > 2 ? ` en ${list.length - 2} meer` : '');
  const cards = [
    { tab: 'nieuw', tone: 'orange', count: fresh.length, title: fresh.length === 1 ? 'Offerte maken' : 'Offertes maken', hint: oldest ? `Oudste: ${ago(oldest)}` : 'Alles is beantwoord' },
    { tab: 'berichten', tone: 'blue', count: replies.length, title: replies.length === 1 ? 'Klant wacht op antwoord' : 'Klanten wachten op antwoord', hint: replies.length ? names(replies) : 'Geen open vragen' },
    { href: '/admin/work', tone: 'green', count: plan.length, title: plan.length === 1 ? 'Wacht op producent' : 'Wachten op producent', hint: plan.length ? 'Nog niet geaccepteerd' : 'Alles is opgepakt' },
    { href: '/admin/work', tone: 'ink', count: ship.length, title: ship.length === 1 ? 'Pakket versturen' : 'Pakketten versturen', hint: ship.length ? `${ship.filter((quote) => !quote.myParcelShipmentId).length ? `${ship.filter((quote) => !quote.myParcelShipmentId).length} wacht op een label` : 'Alle labels zijn gemaakt'}` : 'Niks klaar om te versturen' },
  ];
  return `<section class="todo" aria-label="Wacht op jou">${cards.map((card, index) => {
    const href = card.href || `/admin?tab=${card.tab}`;
    return `<a class="todo-card tone-${card.tone}${card.count ? '' : ' is-done'}" href="${href}"${card.tab ? ` data-tab-link="${card.tab}"` : ''} style="--i:${index}"><span class="todo-count num" data-count-int="${card.count}">${card.count || '✓'}</span><span class="todo-text"><strong>${e(card.title)}</strong><small>${e(card.hint)}</small></span></a>`;
  }).join('')}</section>`;
}

function ordersPage({ quotes, user, context, tab, flash }) {
  const active = quotes.filter((quote) => !quote.archivedAt);
  const archived = quotes.length - active.length;
  const tabs = [...groups];
  const replies = active.filter(waitsForReply).length;
  if (replies) tabs.splice(1, 0, ['berichten', 'Berichten']);
  const current = tabs.some(([key]) => key === tab) ? tab : 'actief';
  const count = (key) => active.filter((quote) => groupsOf(quote).includes(key)).length;
  const tabBar = `<div class="tabs" role="tablist" aria-label="Filter orders">${tabs.map(([key, label]) => `<a role="tab" href="/admin?tab=${key}" data-tab="${key}" aria-selected="${key === current}">${label}<span class="num">${count(key)}</span></a>`).join('')}</div>`;
  const rows = sortOrders(active).map((quote) => orderRow(quote, current)).join('');
  const head = pageHead({ title: 'Orders', actions: '<a class="btn btn-dark" href="/admin/orders/nieuw">+ Nieuwe order</a>' });
  const search = '<label class="search"><span class="sr-only">Zoeken</span><input type="search" placeholder="Zoek op naam, mail of ordernummer" data-search-input autocomplete="off"><kbd class="kbd-hint">/</kbd></label>';
  const list = active.length
    ? `<section class="panel orders" aria-label="Orders"><div class="orders-bar">${tabBar}${search}</div><div class="order-list" data-order-list><div class="order-row order-head" aria-hidden="true"><span>Klant</span><span>Print</span><span>Status</span><span>Bedrag</span><span>Laatste actie</span><span></span></div>${rows}<p class="empty order-empty" data-order-empty hidden>Geen orders gevonden.</p></div></section>`
    : `<section class="panel">${emptyState('Nog geen aanvragen')}</section>`;
  const footer = `<p class="muted small page-foot"><a href="/admin/archive">Archief</a>${archived ? ` · ${plural(archived, 'aanvraag', 'aanvragen')}, ${archiveRetentionDays} dagen bewaard` : ''}</p>`;
  return renderAdmin({ title: 'Orders', user, active: 'orders', context, body: `${notice(flash)}${head}${todoCards(active)}${list}${footer}` });
}

function archivePage({ quotes, user, context, flash = '' }) {
  const archived = quotes.filter((quote) => quote.archivedAt).sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)));
  const rows = archived.map((quote) => {
    const until = new Date(quote.deleteAfter || archiveDeleteDate(quote.archivedAt));
    const days = Math.max(0, Math.ceil((until.getTime() - Date.now()) / 86400000));
    const id = encodeURIComponent(quote.id);
    return `<li class="archive-row"><span class="avatar sm" aria-hidden="true">${e(initials(quote.name))}</span><span><a href="/admin/quotes/${id}"><strong>${e(quote.name || 'Gearchiveerde aanvraag')}</strong></a><small class="mono">${e(quote.id)}</small></span><span class="muted small">${quote.closedReason ? 'Offerte verlopen' : 'Gearchiveerd'} ${e(ago(quote.archivedAt))} · nog ${plural(days, 'dag', 'dagen')}</span><span class="btn-row"><a class="btn btn-sm" href="/admin/quotes/${id}">Bekijken</a><form method="post" action="/admin/quotes/${id}/terugzetten"><button class="btn btn-sm btn-dark" type="submit">Terugzetten</button></form></span></li>`;
  }).join('');
  const head = pageHead({ eyebrow: '<a class="back" href="/admin">← Orders</a>', title: 'Archief', text: `Na ${archiveRetentionDays} dagen worden gearchiveerde aanvragen en hun bestanden verwijderd.` });
  const body = archived.length ? `<section class="panel"><ul class="archive-list">${rows}</ul></section>` : `<section class="panel">${emptyState('Het archief is leeg')}</section>`;
  return renderAdmin({ title: 'Archief', user, active: 'orders', context, body: notice(flash) + head + body });
}

// ---------- Orderdetail ----------

const quoteTemplate = [
  ['Filament', '€ 0,12 per gram', '', '0,12'],
  ['Print-uren', '€ 0,35 per uur', '', '0,35'],
  ['Verwerkingskosten', '', '1', '7,50'],
  ['Verzendkosten', 'incl. track & trace', '1', '7,95'],
  ['Verpakkingskosten', '', '1', '3,50'],
];

function lineRow(line = {}) {
  const total = money(line.qty || (line.unit ? 1 : 0)) * money(line.unit || 0);
  return `<div class="qline" data-line><div class="qline-desc"><input name="lineLabel" form="quote-form" value="${e(line.label || '')}" placeholder="Omschrijving" aria-label="Omschrijving"><input name="lineDescription" form="quote-form" class="qline-sub" value="${e(line.description || '')}" placeholder="Toelichting (optioneel)" aria-label="Toelichting"></div><input name="lineQty" form="quote-form" inputmode="decimal" value="${e(line.qty || '')}" placeholder="1" aria-label="Aantal"><input name="lineUnit" form="quote-form" inputmode="decimal" value="${e(line.unit || '')}" placeholder="0,00" aria-label="Prijs excl. btw"><output class="qline-total num" data-line-total>${total ? euro(total) : ''}</output><button class="btn btn-quiet qline-remove" type="button" data-remove-line aria-label="Regel verwijderen">×</button></div>`;
}

// Pakketmaat kiezen: de verzendregel volgt vanzelf (in de browser direct, op de server bij opslaan).
function packagePicker(quote, settings) {
  const options = packageOptions(settings);
  const current = quote.packageSize === 'pickup' || (!quote.packageSize && isPickup(quote)) ? 'pickup' : packageOf(quote, settings).id;
  const paid = isPaid(quote);
  const incl = (excl) => euro(Math.round(money(excl) * (1 + vatRatePercent() / 100) * 100) / 100);
  const option = (id, name, hint, side, data = '') => `<label title="${e(hint)}"><input type="radio" name="packageSize" form="quote-form" value="${id}" ${current === id ? 'checked' : ''}${data}><span><strong>${e(name)}</strong><small>${side}</small></span></label>`;
  const choices = options.map((size) => { const line = shippingLineFor(size); return option(size.id, size.name, size.hint, `${incl(size.price)} incl. btw`, ` data-line-label="${e(line.label)}" data-line-desc="${e(line.description)}" data-line-unit="${e(line.unit)}"`); }).join('') + option(pickupOption.id, pickupOption.name, pickupOption.hint, 'gratis');
  const note = paid ? 'Betaald: een andere maat verandert alleen het label, niet wat de klant betaalde.' : 'De verzendregel past zich aan. Prijzen wijzig je bij <a href="/admin/work/options#verzendkosten">Instellingen</a>.';
  const fresh = !paid && !quoteLines(quote).length && current !== 'pickup';
  return `<div class="pkg" data-packages${paid ? ' data-paid' : ''}${fresh ? ' data-fresh' : ''}><div class="pkg-head"><strong>Verzending</strong><span class="muted small">${note}</span></div><div class="choice pkg-choice">${choices}</div><input type="hidden" name="packageSizeWas" form="quote-form" value="${e(current)}"></div>`;
}

// Nog geen eigen regels, wel een automatische berekening: die staat dan als concept in de regels.
function draftLines(quote) {
  if (quoteLines(quote).length || isPaid(quote) || quote.quoteSentAt) return null;
  const lines = quote.autoQuote?.lines;
  return Array.isArray(lines) && lines.length ? lines : null;
}

function quoteEditor(quote, settings = {}, autoSettings = {}) {
  const draft = draftLines(quote);
  const lines = draft || quoteLines(quote);
  const shown = draft ? { ...quote, quoteLines: draft } : quote;
  const rows = (lines.length ? lines : [{}]).map(lineRow).join('');
  const sent = quote.quoteSentAt ? `<span class="pill act">Gemaild ${e(ago(quote.quoteSentAt))}</span>` : draft ? '<span class="pill">Berekend, nog niet verstuurd</span>' : lines.length ? '<span class="pill">Nog niet gemaild</span>' : '';
  const locked = isPaid(quote) ? '<p class="callout">Deze order is betaald. Pas de regels alleen aan als je dat ook met de klant hebt afgesproken.</p>' : '';
  const auto = quote.requestType !== 'no_model' && quote.source !== 'webshop' && !isPaid(quote) ? autoQuoteSummary(quote, { e }) : '';
  const mail = lines.length && !isPaid(quote) && quote.source !== 'webshop' ? mailIntroField(quote, autoSettings, { e }) : '';
  return `<section class="panel" id="offerte" aria-labelledby="quote-title"><div class="panel-head"><h2 id="quote-title">Offerte</h2>${sent}<a class="muted small" href="/admin/offerte-berekening">Prijzen en mail</a></div><div class="panel-body">${locked}${auto}<div class="qlines" data-lines><div class="qline qline-head" aria-hidden="true"><span>Omschrijving</span><span>Aantal</span><span>Prijs excl.</span><span class="r">Totaal</span><span></span></div>${rows}</div>${packagePicker(quote, settings)}<template id="qline-template">${lineRow({})}</template><div class="qline-tools"><div class="btn-row"><button class="btn" type="button" data-add-line>+ Regel</button><button class="btn btn-quiet" type="button" data-template-lines data-template='${e(JSON.stringify(quoteTemplate))}'>Standaardofferte laden</button></div><dl class="totals" data-vat="${vatRatePercent()}"><dt>Subtotaal excl. btw</dt><dd class="num" data-sum="sub">${euro(quoteSubtotalExVat(shown))}</dd><dt>Btw ${vatRatePercent().toLocaleString('nl-NL', { maximumFractionDigits: 2 })}%</dt><dd class="num" data-sum="vat">${euro(quoteVatAmount(shown))}</dd><dt class="grand">Klant betaalt</dt><dd class="num grand" data-sum="total">${euro(quoteTotalInclVat(shown))}</dd></dl></div>${mail}</div>${quote.autoQuote || quote.requestType !== 'no_model' ? autoQuoteAgainForm(quote) : ''}</section>`;
}

function messageList(quote, settings = {}) {
  const messages = conversation(quote);
  if (!messages.length) return `<p class="empty">Nog geen berichten.</p>`;
  return messages.map((message) => {
    if (isSystemMessage(message)) return `<div class="msg-sys"><span>${e(message.text)}</span><small>${e(clockOrDate(message.createdAt))}</small></div>`;
    const mine = message.from !== 'klant';
    return `<div class="msg${mine ? ' me' : ''}">${e(message.text)}<small>${mine ? (message.producer ? `<span title="De klant ziet alleen pr3nt. Dit bericht is via het portaal gestuurd, niet per mail.">pr3nt · geschreven door ${e(writerName(message.producer, settings))}</span>` : 'pr3nt') : e(firstName(quote))} · ${e(clockOrDate(message.createdAt))}</small></div>`;
  }).join('');
}

// Alleen jij ziet welke producent een bericht schreef; de klant ziet altijd pr3nt.
function writerName(username, settings = {}) {
  const account = (settings.users || []).find((item) => item.username === username);
  return account?.name || String(username || '').split('@')[0] || 'producent';
}

function clockOrDate(value) {
  const date = new Date(value || 0);
  if (Number.isNaN(date.getTime()) || !date.getTime()) return '';
  return date.toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function messagesPanel(quote, settings = {}) {
  const waiting = waitsForReply(quote, { ignoreRead: true }) ? '<span class="pill wait">Wacht op antwoord</span>' : '';
  return `<section class="panel" id="gesprek" aria-labelledby="msg-title"><div class="panel-head"><h2 id="msg-title">Gesprek met ${e(firstName(quote))}</h2>${waiting}</div><div class="panel-body"><div class="thread" data-thread>${messageList(quote, settings)}</div><label class="field"><span>Bericht aan ${e(firstName(quote))} <small>(verschijnt in het klantportaal)</small></span><textarea name="newMessage" form="quote-form" placeholder="Typ je bericht" data-autosize></textarea></label><div class="btn-row"><button class="btn btn-dark" type="submit" form="quote-form">Versturen</button><span class="muted small kbd-hint">of Ctrl + Enter</span></div></div></section>`;
}

function filesPanel(quote) {
  const files = quoteFiles(quote);
  if (!files.length) {
    const noModel = quote.requestType === 'no_model';
    return `<section class="panel" aria-labelledby="files-title"><div class="panel-head"><h2 id="files-title">Bestanden</h2></div><div class="panel-body"><p class="empty">${noModel ? 'Deze klant heeft nog geen 3D-bestand. Beoordeel eerst of tekenen of aanpassen nodig is.' : 'Er zit geen bestand bij deze aanvraag.'}</p></div></section>`;
  }
  const base = `/admin/work/orders/${encodeURIComponent(quote.id)}/bestanden`;
  const list = filesBlock(quote, { e, urlFor: (item) => `${base}/${item.key}`, zipUrl: `${base}.zip`, toggleUrl: (item) => `/admin/quotes/${encodeURIComponent(quote.id)}/bestanden/${item.key}`, preview: true });
  const viewer = '<div class="viewer-wrap"><div class="viewer" id="viewer"><div class="viewer-msg">3D-voorbeeld wordt geladen</div></div><div class="viewer-tools" hidden><button class="btn btn-quiet" type="button" data-viewer="spin" aria-pressed="true">Draaien</button><button class="btn btn-quiet" type="button" data-viewer="reset">Beginpositie</button><button class="btn btn-quiet" type="button" data-viewer="full">Volledig scherm</button></div></div>';
  return `<section class="panel" aria-labelledby="files-title"><div class="panel-head"><h2 id="files-title">Bestanden</h2><span class="muted small">${plural(files.length, 'bestand', 'bestanden')}</span></div><div class="panel-body">${viewer}${list}</div></section>`;
}

function customerPanel(quote, allQuotes) {
  const email = String(quote.email || '').toLowerCase();
  const history = email ? allQuotes.filter((item) => String(item.email || '').toLowerCase() === email) : [quote];
  const position = [...history].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).findIndex((item) => item.id === quote.id) + 1;
  const loyalty = history.length > 1 ? `<span class="pill ok">Vaste klant · ${position}e bestelling</span>` : '<span class="pill">Eerste bestelling</span>';
  const others = history.filter((item) => item.id !== quote.id && !item.archivedAt).slice(0, 4).map((item) => `<li><a href="/admin/quotes/${encodeURIComponent(item.id)}"><span class="mono">${e(item.id)}</span><span class="muted small">${e(statusText(item))}</span></a></li>`).join('');
  return `<section class="panel" aria-labelledby="customer-title"><div class="panel-head"><h2 id="customer-title">Klant</h2>${loyalty}</div><div class="panel-body"><div class="person"><span class="avatar" aria-hidden="true">${e(initials(quote.name))}</span><div><strong>${e(quote.name || 'Onbekend')}</strong>${quote.email ? `<a href="mailto:${e(quote.email)}">${e(quote.email)}</a>` : ''}${quote.phone ? `<a href="tel:${e(String(quote.phone).replace(/\s+/g, ''))}">${e(quote.phone)}</a>` : ''}</div></div>${others ? `<ul class="mini-list">${others}</ul>` : ''}<details class="reveal"><summary class="btn btn-quiet">Gegevens wijzigen</summary><div class="form-grid"><label class="field span-2"><span>Naam</span><input name="name" form="quote-form" value="${e(quote.name || '')}"></label><label class="field span-2"><span>E-mail</span><input name="email" type="email" form="quote-form" value="${e(quote.email || '')}"></label><label class="field"><span>Telefoon</span><input name="phone" type="tel" form="quote-form" value="${e(quote.phone || '')}"></label><label class="field"><span>Shopify klant-ID</span><input name="customerId" form="quote-form" value="${e(quote.customerId || '')}"></label></div></details></div></section>`;
}

function requestPanel(quote) {
  const noModel = quote.requestType === 'no_model';
  const rush = isRush(quote);
  return `<section class="panel" aria-labelledby="request-title"><div class="panel-head"><h2 id="request-title">${quote.source === 'webshop' ? 'Bestelling' : 'Aanvraag'}</h2>${rush ? '<em class="tag-rush">Spoed</em>' : ''}</div><div class="panel-body"><dl class="spec"><dt>Type</dt><dd>${quote.source === 'webshop' ? `Webshop · betaald op pr3nt.nl${quote.webshopOrderId ? ` (<span class="mono">${e(quote.webshopOrderId)}</span>)` : ''}` : noModel ? 'Nog geen 3D-bestand' : '3D-bestand aanwezig'}</dd><dt>Materiaal</dt><dd>${e(quote.material || '-')}</dd><dt>Kleur</dt><dd>${dot(quote.color)} ${e(quote.color || '-')}</dd>${quote.source === 'webshop' ? '' : `<dt>Printopties</dt><dd>${printOptionsHtml(quote)}</dd>`}${quote.description ? `<dt>Omschrijving</dt><dd class="text">${e(quote.description)}</dd>` : ''}${quote.note ? `<dt>Opmerking</dt><dd class="text">${e(quote.note)}</dd>` : ''}</dl>${noModel && quote.source !== 'webshop' ? '<p class="callout warn"><strong>Geen 3D-bestand</strong>Beoordeel eerst of tekenen of aanpassen nodig is voordat je de printprijs bepaalt.</p>' : ''}<details class="reveal"><summary class="btn btn-quiet">Aanvraag wijzigen</summary><div class="form-grid"><label class="field"><span>Materiaal</span><input name="material" form="quote-form" value="${e(quote.material || '')}" list="materials"></label><label class="field"><span>Kleur</span><input name="color" form="quote-form" value="${e(quote.color || '')}"></label><div class="field span-2"><span>Spoed</span><div class="choice"><label><input type="radio" name="rush" value="Nee" form="quote-form" ${rush ? '' : 'checked'}><span>Nee</span></label><label><input type="radio" name="rush" value="Ja" form="quote-form" ${rush ? 'checked' : ''}><span>Ja, spoed</span></label></div></div><label class="field span-2"><span>Opmerking klant</span><textarea name="note" form="quote-form" data-autosize>${e(quote.note || '')}</textarea></label></div><datalist id="materials"><option value="PLA"><option value="PETG"><option value="ABS"><option value="ASA"><option value="TPU"></datalist></details></div></section>`;
}

const appBaseUrl = process.env.APP_BASE_URL || 'https://app.pr3nt.nl';

function paymentPanel(quote) {
  const url = quote.paymentUrl || quote.molliePaymentUrl || '';
  const total = quoteTotalInclVat(quote);
  const token = encodeURIComponent(quote.portalToken || quote.id);
  let state;
  if (isPaid(quote)) state = `<p class="pay-state ok"><strong>Betaald</strong>${quote.paidAt ? ` op ${e(new Date(quote.paidAt).toLocaleDateString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'long' }))}` : ''}</p><a class="btn" href="/portal/${token}/invoice" target="_blank" rel="noopener">Factuur bekijken</a>`;
  else if (url) {
    // Vaste link via het portaal: die maakt zelf een nieuwe Mollie-betaling als de vorige is verlopen.
    const shareUrl = quote.paymentUrl && quote.paymentUrl !== quote.molliePaymentUrl ? url : `${appBaseUrl}/portal/${token}/pay`;
    state = `<p class="pay-state act"><strong>Betaallink klaar</strong>${isAccepted(quote) ? ' · klant heeft akkoord gegeven' : ' · wacht op akkoord'}</p><div class="code"><span>${e(shareUrl.replace(/^https?:\/\//, '').slice(0, 42))}${shareUrl.length > 50 ? '…' : ''}</span><button class="btn btn-quiet" type="button" data-copy="${e(shareUrl)}">Kopiëren</button></div>`;
  }
  else state = `<p class="pay-state"><strong>${total > 0 ? 'Betaallink volgt' : 'Nog geen offerte'}</strong> · Mollie maakt de link vanzelf bij opslaan</p>`;
  return `<section class="panel" aria-labelledby="pay-title"><div class="panel-head"><h2 id="pay-title">Betaling</h2><span class="amount-sm num">${total > 0 ? euro(total) : ''}</span></div><div class="panel-body">${state}<details class="reveal"><summary class="btn btn-quiet">Eigen betaallink gebruiken</summary><label class="field"><span>Betaallink <small>(gaat voor op de Mollie-link)</small></span><input name="paymentUrl" form="quote-form" value="${e(quote.paymentUrl && quote.paymentUrl !== quote.molliePaymentUrl ? quote.paymentUrl : '')}" placeholder="https://" autocomplete="off"></label></details></div></section>`;
}

function shippingPanel(quote) {
  const shipping = shippingOf(quote);
  const complete = shipping.name && shipping.address && shipping.postalCode && shipping.city;
  const address = complete ? `<div class="address"><strong>${e(shipping.name)}</strong>${shipping.company ? `<span>${e(shipping.company)}</span>` : ''}<span>${e(shipping.address)}</span><span>${e(shipping.postalCode)} ${e(shipping.city)}</span><span>${e(shipping.country || 'Nederland')}</span></div>` : '<p class="empty">De klant heeft nog geen verzendadres ingevuld.</p>';
  const labelHref = `/admin/quotes/${encodeURIComponent(quote.id)}/label`;
  const makeForm = (text, quiet) => `<form method="post" action="/admin/quotes/${encodeURIComponent(quote.id)}/myparcel"><button class="btn${quiet ? ' btn-quiet' : ''}" type="submit">${text}</button></form>`;
  let label = '';
  if (quote.myParcelShipmentId) {
    const barcode = quote.myParcelBarcode ? ` · barcode <span class="mono">${e(quote.myParcelBarcode)}</span>` : '';
    label = `<div class="btn-row"><a class="btn btn-dark" href="${labelHref}">Label printen</a></div><p class="muted small">MyParcel-zending ${e(quote.myParcelShipmentId)}${barcode}</p>`;
  } else if (isPaid(quote)) {
    const check = canCreateShipment(quote);
    const problem = quote.myParcelStatus === 'error' ? `<p class="callout warn"><strong>MyParcel gaf een fout</strong>${e(String(quote.myParcelError || '').slice(0, 220))}</p>` : '';
    if (!check.ok) label = `${problem}<p class="muted small">Label lukt nog niet: ${e(check.reason)}</p>`;
    else if (isPickup(quote)) label = `<p class="muted small">Klant haalt op, dus er komt geen label.</p>${makeForm('Toch een label maken', true)}`;
    else if (!['shipped', 'delivered'].includes(quote.status) && quote.myParcelStatus !== 'error') label = `<p class="muted small">${quote.status === 'ready_to_ship' ? 'Klaar om te versturen.' : 'Nog in productie.'} Orders naar hetzelfde adres gaan samen in één pakket.</p><a class="btn${quote.status === 'ready_to_ship' ? '' : ' btn-quiet'}" href="/admin/labels?ids=${encodeURIComponent(quote.id)}">Label maken</a>`;
    else label = `${problem}${makeForm('Verzendlabel maken')}`;
  }
  const code = String(quote.trackingCode || '').trim();
  const link = code ? trackingUrl(quote, shipping) : '';
  return `<section class="panel" id="verzending" aria-labelledby="ship-title"><div class="panel-head"><h2 id="ship-title">Verzending</h2>${link ? `<a class="btn btn-quiet" href="${e(link)}" target="_blank" rel="noopener">Volg pakket ↗</a>` : ''}</div><div class="panel-body">${address}${label}<div class="form-grid"><label class="field"><span>Track & trace</span><input name="trackingCode" form="quote-form" value="${e(code)}" placeholder="${e(!code && quote.myParcelBarcode ? quote.myParcelBarcode : 'Bijv. 3SABCD1234567')}" data-tracking autocomplete="off"></label><label class="field"><span>Vervoerder</span><select name="trackingCarrier" form="quote-form">${carriers.map((carrier) => `<option value="${carrier.id}" ${carrierOf(quote).id === carrier.id ? 'selected' : ''}>${e(carrier.name)}</option>`).join('')}</select></label></div>${!code && quote.myParcelBarcode ? '<p class="muted small">Leeg laten mag: zet je de order op Verzonden, dan wordt de MyParcel-barcode de track & trace.</p>' : ''}<p class="muted small" data-tracking-hint hidden>Bij opslaan gaat de status naar Verzonden en krijgt ${e(firstName(quote))} een mail met de track & trace.</p></div></section>`;
}

const producerLabel = (quote, settings) => (settings.users || []).find((account) => account.username === quote.producer)?.name || quote.producer;
const selfName = () => String(process.env.ADMIN_USERNAME || 'admin').toLowerCase();

function productionPanel(quote, settings) {
  const value = quote.productionAmount || quote.productionOfferAmount || quote.productionPrice || '';
  const auto = quote.productionAmountSource === 'auto';
  const team = (settings.users || []).filter((account) => account.role === 'producer' || account.role === 'worker');
  const known = !quote.producer || quote.producer === selfName() || team.some((account) => account.username === quote.producer);
  const options = [['', 'Nog niemand (staat open voor producenten)'], [selfName(), 'Ikzelf'], ...team.map((account) => [account.username, `${account.name || account.username}${account.role === 'producer' ? ' (producent)' : ''}`]), ...(known ? [] : [[quote.producer, quote.producer]])]
    .map(([key, label]) => `<option value="${e(key)}" ${String(quote.producer || '') === key ? 'selected' : ''}>${e(label)}</option>`).join('');
  const fee = producerFee(quote);
  const feeLine = fee.total ? `<p class="muted small">Producent krijgt ${e(euro(fee.total))}${fee.ship ? ` (${e(euro(fee.print))} printen + ${e(euro(fee.ship))} verzenden)` : ''}${quote.producerFee ? ', vastgezet bij accepteren' : ''}.</p>` : '';
  const since = quote.producerAcceptedAt ? `<p class="muted small">Geaccepteerd ${e(ago(quote.producerAcceptedAt))}.</p>` : '';
  return `<section class="panel" aria-labelledby="prod-title"><div class="panel-head"><h2 id="prod-title">Productie</h2>${isPaid(quote) ? `<a class="btn btn-quiet" href="/admin/work#q-${encodeURIComponent(quote.id)}">Naar productie →</a>` : ''}</div><div class="panel-body"><label class="field"><span>Producent</span><select name="producer" form="quote-form">${options}</select><input type="hidden" name="producerWas" form="quote-form" value="${e(quote.producer || '')}"></label>${since}<label class="field"><span>Productievergoeding printen <small>${auto ? '(automatisch berekend)' : '(excl. btw)'}</small></span><input name="productionAmount" form="quote-form" value="${e(value)}" inputmode="decimal" placeholder="Bijv. 12,50"></label>${feeLine}</div></section>`;
}

function morePanel(quote) {
  const current = isWaiting(quote) ? 'waiting_customer' : quote.status || 'received';
  const options = [...steps.slice(0, 3), ['waiting_customer', 'Wacht op klantreactie'], ...steps.slice(3)].map(([value, label]) => `<option value="${value}" ${value === current ? 'selected' : ''}>${value === 'accepted' ? 'Akkoord, wacht op betaling' : label}</option>`).join('');
  return `<section class="panel" aria-labelledby="more-title"><div class="panel-head"><h2 id="more-title">Intern</h2></div><div class="panel-body"><label class="field"><span>Notitie voor jezelf <small>(klant ziet dit niet)</small></span><textarea name="internalNote" form="quote-form" data-autosize placeholder="Bijv. eerst testprint op 0,16 mm">${e(quote.internalNote || '')}</textarea></label><details class="reveal"><summary class="btn btn-quiet">Status handmatig wijzigen</summary><label class="field"><span>Status <small>(gaat normaal vanzelf, klant krijgt een mail bij wijziging)</small></span><select name="status" form="quote-form" data-status-select>${options}</select><input type="hidden" name="statusWas" form="quote-form" value="${e(current)}"></label></details><form method="post" action="/admin/quotes/${encodeURIComponent(quote.id)}/delete" data-confirm="Deze aanvraag naar het archief verplaatsen? Na ${archiveRetentionDays} dagen worden de gegevens en bestanden definitief verwijderd."><button class="btn btn-quiet danger-link" type="submit">Naar archief</button></form></div></section>`;
}

function nextStep(quote, settings, reminder = null) {
  const name = firstName(quote);
  const lines = quoteLines(quote).length;
  const shipping = shippingOf(quote);
  const link = String(quote.trackingCode || '').trim() ? trackingUrl(quote, shipping) : '';
  const step = (title, text, actions = '') => `<section class="next" aria-label="Volgende stap"><span class="label">Volgende stap</span><div class="next-main"><div><h2>${title}</h2><p>${text}</p></div>${actions ? `<div class="btn-row">${actions}</div>` : ''}</div></section>`;
  if (isWaiting(quote)) return step('Wacht op reactie van de klant', `Je hebt ${e(name)} iets gevraagd. Zodra er antwoord is, zie je het in het gesprek.`, '<a class="btn" href="#gesprek">Naar gesprek</a>');
  if (needsQuote(quote) && draftLines(quote)) return step('Offerte controleren en versturen', `De prijs is uit het model berekend. Kijk de regels en de mailtekst na; bij opslaan krijgt ${e(name)} de offerte met een betaallink.`, '<a class="btn btn-dark" href="#offerte">Naar offerte</a>');
  if (needsQuote(quote)) return step(lines ? 'Offerte afmaken en versturen' : 'Maak de offerte', `Vul de regels in of laad de standaardofferte. Bij opslaan krijgt ${e(name)} automatisch een mail met de prijs en een betaallink.`, '<a class="btn btn-dark" href="#offerte">Naar offerte</a>');
  if (quote.status === 'quote_sent' && !isAccepted(quote)) {
    if (!quote.quoteSentAt) return step(`Wacht op akkoord van ${e(name)}`, 'De offerte staat in het portaal, maar is nog niet gemaild. Sla op om hem te versturen.');
    // Automatische herinneringen (na 3 en 7 dagen) en sluiten na 10 dagen: zie quotereminders.js
    const status = reminder ? reminderStatus(quote, reminder) : null;
    const toggle = status && !status.reacted
      ? `<form method="post" action="/admin/quotes/${encodeURIComponent(quote.id)}/reminders"><button class="btn btn-quiet" type="submit" name="action" value="${status.stopped ? 'on' : 'off'}">${status.stopped ? 'Herinneringen weer aanzetten' : 'Herinneringen uitzetten'}</button></form>`
      : '';
    return step(`Wacht op akkoord van ${e(name)}`, `De offerte is ${e(ago(quote.quoteSentAt))} gemaild. Je hoeft nu niks te doen.${status ? ` ${e(status.text)}` : ''}`, toggle);
  }
  if (isAccepted(quote) && !isPaid(quote)) return step('Wacht op betaling', `${e(name)} heeft akkoord gegeven. Zodra Mollie de betaling meldt, gaat de order vanzelf naar Betaald.`);
  if (quote.status === 'paid' && !quote.producer) return step('Wacht op een producent', 'Betaald. De order staat bij Productie open voor producenten. Wil je hem zelf printen of aan iemand geven? Kies dat bij Productie hiernaast.', `<form method="post" action="/admin/work/orders/${encodeURIComponent(quote.id)}/accept"><button class="btn btn-dark" type="submit">Zelf printen</button></form>`);
  if (['paid', 'print_queue'].includes(quote.status)) {
    const who = quote.producer === selfName() ? 'jou' : ((settings.users || []).find((account) => account.username === quote.producer)?.name || quote.producer);
    return step(`In productie bij ${e(who)}`, `${quote.producerAcceptedAt ? `Geaccepteerd ${e(ago(quote.producerAcceptedAt))}. ` : ''}${e(name)} ziet in het portaal dat de print in productie is.`, quote.producer === selfName() ? `<form method="post" action="/admin/work/orders/${encodeURIComponent(quote.id)}/status"><button class="btn btn-primary" type="submit" name="status" value="ready_to_ship">Print is klaar ✓</button></form>` : '');
  }
  if (quote.status === 'ready_to_ship' && !quote.myParcelShipmentId && !String(quote.trackingCode || '').trim() && quote.producer && quote.producer !== selfName() && chargedShipping(quote) && !isPickup(quote)) return step('Wacht op label van de producent', `De print is klaar. ${e(producerLabel(quote, settings))} maakt nu zelf het verzendlabel en brengt het pakket weg. Wil je het voor hem doen, dan kan dat hier.`, `<a class="btn" href="/admin/labels?ids=${encodeURIComponent(quote.id)}">Label maken</a>`);
  if (quote.status === 'ready_to_ship') return step('Klaar om te versturen', quote.myParcelShipmentId ? `Print het label, plak het op het pakket en zet de order op Verzonden. ${e(name)} krijgt dan vanzelf een mail met de track & trace.` : `Vul de track & trace in en sla op. ${e(name)} krijgt dan vanzelf een mail.`, `${quote.myParcelShipmentId ? `<a class="btn" href="/admin/quotes/${encodeURIComponent(quote.id)}/label">Label printen</a>` : ''}<a class="btn btn-dark" href="#verzending">Naar verzending</a>`);
  if (quote.status === 'shipped') return step(`Onderweg met ${e(carrierName(quote))}`, link ? 'Het pakket is verstuurd. Je kunt het zelf ook volgen.' : 'Het pakket is verstuurd.', link ? `<a class="btn" href="${e(link)}" target="_blank" rel="noopener">Volg pakket ↗</a>` : '');
  if (quote.status === 'delivered') {
    const review = quote.review ? ` ${e(name)} gaf een ${e(quote.review.rating)}/5${quote.review.review ? `: “${e(String(quote.review.review).slice(0, 140))}”` : '.'}` : '';
    return step('Geleverd', `Klaar, mooi werk.${review}`);
  }
  return '';
}

function statusBar(quote) {
  const index = stepIndex(quote.status);
  const activeNow = quote.status !== 'delivered';
  const layers = steps.map(([, label], i) => `<span class="${i < index ? 'done' : i === index ? `now${activeNow ? ' active' : ''}` : ''}" style="--i:${i}" data-label="${i + 1}. ${e(label)}"></span>`).join('');
  return `<div class="layers" role="img" aria-label="Stap ${index + 1} van ${steps.length}: ${e(statusText(quote))}">${layers}</div>`;
}

function savedNotice(quote, saved) {
  if (saved === 'restored') return notice('Teruggezet uit het archief.');
  if (!saved) return '';
  const recent = (value) => value && Date.now() - new Date(value).getTime() < 90 * 1000;
  if (recent(quote.myParcelCreatedAt)) return notice('Verzendlabel aangemaakt bij MyParcel.');
  if (quote.myParcelStatus === 'error' && recent(quote.myParcelTriedAt)) return notice('MyParcel kon geen label maken. De foutmelding staat bij Verzending.', 'warn');
  if (recent(quote.quoteSentAt)) return notice(`Opgeslagen. De offerte is gemaild naar ${quote.email}.`);
  if (quote.status === 'shipped' && recent(quote.updatedAt)) return notice(`Verzonden. ${firstName(quote)} krijgt een mail met de track & trace.`);
  return notice('Opgeslagen.');
}

function detailPage({ quote, quotes, settings, user, context, saved, reminder, autoSettings = {} }) {
  const portal = portalUrl(quote);
  const shop = quote.source === 'webshop';
  const created = quote.createdAt ? `${shop ? 'besteld' : 'aangevraagd'} ${ago(quote.createdAt)}` : '';
  const head = pageHead({
    eyebrow: '<a class="back" href="/admin">← Orders</a>',
    title: e(quote.name || 'Order'),
    text: `${shop ? '<em class="tag-shop">Webshop</em> ' : ''}<span class="mono">${e(quote.id)}</span>${created ? ` · ${e(created)}` : ''}`,
    actions: `${statusPill(quote)}<a class="btn" href="${e(portal)}" target="_blank" rel="noopener">Klantportaal ↗</a><button class="btn btn-quiet" type="button" data-copy="${e(portal)}">Link kopiëren</button>`,
  });
  const paid = isPaid(quote) ? '1' : '0';
  const sent = quote.quoteSentAt ? '1' : '0';
  const savebar = `<div class="savebar" data-savebar><span class="savebar-text" data-save-text>Alles is opgeslagen</span><span class="muted small kbd-hint">Ctrl + S</span><form id="quote-form" method="post" action="/admin/quotes/${encodeURIComponent(quote.id)}" data-dirty-form data-paid="${paid}" data-sent="${sent}"><button class="btn btn-primary" type="submit" data-save-label>Opslaan</button></form></div>`;
  const main = `<div class="stack">${quoteEditor(quote, settings, autoSettings)}${messagesPanel(quote, settings)}${filesPanel(quote)}</div>`;
  const side = `<div class="stack">${customerPanel(quote, quotes)}${requestPanel(quote)}${paymentPanel(quote)}${shippingPanel(quote)}${productionPanel(quote, settings)}${morePanel(quote)}</div>`;
  const body = `${savedNotice(quote, saved)}${head}<div class="detail-status">${statusBar(quote)}${nextStep(quote, settings, reminder)}</div><div class="detail-layout">${main}${side}</div>${savebar}`;
  return renderAdmin({ title: quote.name || quote.id, user, active: 'orders', context, body, scripts: viewerScript(quote, { first: fileVersions(quote).current[0]?.index }) });
}

// Gearchiveerde order: alleen inzien. Bewerken kan weer na 'Terugzetten'.
function archivedDetailPage({ quote, user, context }) {
  const id = encodeURIComponent(quote.id);
  const until = new Date(quote.deleteAfter || archiveDeleteDate(quote.archivedAt));
  const head = pageHead({
    eyebrow: '<a class="back" href="/admin/archive">← Archief</a>',
    title: e(quote.name || 'Order'),
    text: `<span class="mono">${e(quote.id)}</span> · ${quote.closedReason ? 'offerte verlopen' : 'gearchiveerd'} ${e(ago(quote.archivedAt))}`,
    actions: `<form method="post" action="/admin/quotes/${id}/terugzetten"><button class="btn btn-dark" type="submit">Terugzetten</button></form>`,
  });
  const lines = quoteLines(quote);
  const total = quoteTotalInclVat(quote);
  const quoteBlock = lines.length ? `<section class="panel"><div class="panel-head"><h2>Offerte</h2><span class="num">${euro(total)} incl. btw</span></div><div class="panel-body"><dl class="spec">${lines.map((line) => `<dt>${e(line.label || '-')}</dt><dd>${e(line.qty || '1')} × ${e(String(line.unit || '0'))}</dd>`).join('')}</dl></div></section>` : '';
  const files = quoteFiles(quote).map((file) => `<li>${e(fileName(file))}</li>`).join('');
  const filesBlock = files ? `<section class="panel"><div class="panel-head"><h2>Bestanden</h2></div><div class="panel-body"><ul class="mini-list">${files}</ul></div></section>` : '';
  const chat = conversation(quote).length ? `<section class="panel"><div class="panel-head"><h2>Gesprek</h2></div><div class="panel-body"><div class="thread">${messageList(quote, context.settings)}</div></div></section>` : '';
  const callout = `<p class="callout">Deze order staat in het archief en wordt op ${e(until.toLocaleDateString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'long' }))} verwijderd. Zet hem terug om hem weer te bewerken.</p>`;
  const body = `${head}${callout}<div class="detail-layout"><div class="stack">${quoteBlock}${chat}</div><div class="stack">${requestPanel(quote).replace(/<details[\s\S]*<\/details>/, '')}${filesBlock}</div></div>`;
  return renderAdmin({ title: quote.name || quote.id, user, active: 'orders', context, body });
}

function notFoundPage(user, context) {
  return renderAdmin({ title: 'Niet gevonden', user, active: 'orders', context, body: `${pageHead({ eyebrow: '<a class="back" href="/admin">← Orders</a>', title: 'Deze order bestaat niet (meer)', text: 'Misschien is hij gearchiveerd of verwijderd.' })}<div><a class="btn btn-dark" href="/admin">Naar orders</a></div>` });
}

// ---------- Routes ----------

export function registerAdminViewRoutes(app) {
  app.get('/admin/login', (req, res) => {
    const user = sessionUser(req);
    if (isTeam(user)) return res.redirect(safeNext(req.query.next, user) || homeFor(user));
    res.send(loginPage({ next: String(req.query.next || '').slice(0, 300) }));
  });

  app.post('/admin/login', async (req, res) => {
    const username = String(req.body?.username || '').slice(0, 80);
    const user = await authenticateUser(username, req.body?.password || '');
    if (!user) return res.status(401).send(loginPage({ error: 'Die combinatie kennen we niet. Check je gebruikersnaam en wachtwoord.', next: String(req.body?.next || '').slice(0, 300), username }));
    setInternalSession(res, user);
    res.clearCookie?.('pr3nt_worker_key');
    return res.redirect(safeNext(req.body?.next, user) || homeFor(user));
  });

  const admin = adminOnly({ allowOpen: true });

  app.get('/admin', (req, res, next) => {
    const user = sessionUser(req);
    if (isTeam(user) && !isAdmin(user)) return res.redirect('/admin/work');
    return next();
  }, admin, async (req, res) => {
    await updateMissingProductionPrices().catch(() => {});
    const context = await adminContext(req.internalUser);
    const flash = req.query.deleted === '1' ? 'Aanvraag naar het archief verplaatst.' : '';
    res.send(ordersPage({ quotes: context.quotes, user: req.internalUser, context, tab: String(req.query.tab || 'actief'), flash }));
  });

  app.get('/admin/archive', admin, async (req, res) => {
    const context = await adminContext(req.internalUser);
    res.send(archivePage({ quotes: context.quotes, user: req.internalUser, context }));
  });

  // Wel/niet printen per bestand: stuurt bij wat producenten als 'te printen' zien.
  app.post('/admin/quotes/:id/bestanden/:key', admin, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && !item.archivedAt);
    const item = quote && findFile(quote, String(req.params.key || ''));
    if (!item || !Array.isArray(quote.files)) return res.status(404).send('Bestand niet gevonden');
    item.file.print = req.body?.print === 'yes' ? 'yes' : 'no';
    item.file.printSetAt = new Date().toISOString();
    await writeQuotes(quotes);
    return res.redirect(`/admin/quotes/${encodeURIComponent(quote.id)}#files-title`);
  });

  app.get('/admin/quotes/:id', admin, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id);
    const context = await adminContext(req.internalUser, { quotes });
    if (!quote) return res.status(404).send(notFoundPage(req.internalUser, context));
    if (quote.archivedAt) return res.send(archivedDetailPage({ quote, user: req.internalUser, context }));
    ensurePortalToken(quote);
    applyAutomaticStatus(quote);
    // Order geopend: een bericht van de klant telt als gelezen en verdwijnt uit 'Nieuw bericht'.
    if (waitsForReply(quote)) quote.messagesReadAt = new Date().toISOString();
    await writeQuotes(quotes);
    const reminder = reminderEntry(await readReminderState(), quote);
    res.send(detailPage({ quote, quotes, settings: context.settings, user: req.internalUser, context, saved: req.query.restored === '1' ? 'restored' : req.query.saved === '1', reminder, autoSettings: await readAutoQuoteSettings() }));
  });

  // Uit het archief terughalen: de order komt terug met de status van vóór het archiveren.
  app.post('/admin/quotes/:id/terugzetten', admin, async (req, res) => {
    const quotes = await readQuotes();
    const quote = quotes.find((item) => item.id === req.params.id && item.archivedAt);
    if (!quote) return res.redirect('/admin/archive');
    const now = new Date().toISOString();
    quote.status = quote.previousStatus && quote.previousStatus !== 'archived' ? quote.previousStatus : 'received';
    if (String(quote.portalToken || '').startsWith('archived-')) quote.portalToken = quote.previousPortalToken || randomUUID();
    for (const key of ['archivedAt', 'deleteAfter', 'previousStatus', 'previousPortalToken', 'closedReason']) delete quote[key];
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    quote.messages.push({ from: 'pr3nt', text: 'Teruggezet uit het archief.', createdAt: now });
    quote.updatedAt = now;
    await writeQuotes(quotes);
    res.redirect(`/admin/quotes/${encodeURIComponent(quote.id)}?restored=1`);
  });
}

