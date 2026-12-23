// Verzendlabels printen: eerst een bevestiging met formaatkeuze, dan een pagina met downloadlink. Het label gaat
// ook als PDF naar de producent per mail. Een gemaakt label bewaren we, zodat downloaden of opnieuw mailen niets kost.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import { e } from './ui/layout.js';
import { renderAdmin, pageHead, notice, teamOnly, adminOnly } from './ui/adminshell.js';
import { adminContext } from './ui/orders.js';
import { readQuotes, writeQuotes } from './admin.js';
import { isAdmin, isProducer, isWorker, readSettings, updateUsers, fetchLabelPdf, shipmentBarcode, labelFormatOf, deleteShipment, createMyParcelShipmentForQuote, applyShipmentResult, canCreateShipment, fillTrackingFromMyParcel, carrierFor, addressKey, LabelError } from './myparcel.js';
import { needsLabel, makeLabel } from './payoutview.js';
import { bundlePackage, carrierInfo, dropOffCarriers, isCarrierId } from './packages.js';
import { carrierName } from './carriers.js';
import { transactionalMailOptions } from './mailutils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', process.env.DATA_DIR || 'data');
const labelDir = path.join(dataDir, 'labels');

export const labelFormats = [
  { id: 'A6', name: 'A6, labelprinter', hint: '10 × 15 cm, past op een standaard verzendlabel' },
  { id: 'A4', name: 'A4, gewone printer', hint: 'Label linksboven op een A4-vel; knip het los' },
];

const idList = (value) => [...new Set([].concat(value || []).flatMap((item) => String(item).split(',')).map((id) => id.trim()).filter(Boolean))].slice(0, 20);
const sameUser = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const mayPrint = (user, quote) => isWorker(user) || (isProducer(user) && sameUser(quote.producer, user.username));
const shipmentIds = (quotes) => [...new Set(quotes.map((quote) => String(quote.myParcelShipmentId || '').replace(/\D/g, '')).filter(Boolean))].sort();
const cacheFile = (quotes, format) => path.join(labelDir, `${shipmentIds(quotes).join('-')}-${labelFormatOf(format)}.pdf`);
const accountOf = (settings, user) => (settings.users || []).find((account) => sameUser(account.username, user?.username)) || null;
const addressOf = (account) => account?.email || (/@/.test(account?.username || '') ? account.username : '');
const firstName = (name = '') => String(name || '').trim().split(/\s+/)[0] || '';
const query = (quotes, format) => `ids=${encodeURIComponent(quotes.map((quote) => quote.id).join(','))}${format ? `&format=${labelFormatOf(format)}` : ''}`;

// De orders die deze gebruiker mag printen. Bij een gebundelde zending horen de andere orders er vanzelf bij.
async function printable(user, ids) {
  const quotes = await readQuotes();
  const picked = quotes.filter((quote) => ids.includes(quote.id) && quote.myParcelShipmentId && mayPrint(user, quote));
  const shipments = new Set(picked.map((quote) => quote.myParcelShipmentId));
  return quotes.filter((quote) => shipments.has(quote.myParcelShipmentId) && !quote.archivedAt && mayPrint(user, quote));
}

// Nog geen label: orders die klaar zijn (Print is klaar), waar de klant verzending betaalde en die van deze gebruiker zijn.
// Andere klare orders van dezelfde producent naar hetzelfde adres gaan mee in hetzelfde pakket.
async function labelToMake(user, ids) {
  const quotes = await readQuotes();
  // Het eigen team mag ook al een label maken terwijl de print nog loopt; een producent pas na 'Print is klaar'.
  const ready = (quote) => (quote.status === 'ready_to_ship' || isWorker(user)) && needsLabel(quote) && mayPrint(user, quote);
  const picked = quotes.filter((quote) => ids.includes(quote.id) && ready(quote));
  if (!picked.length) return [];
  const first = picked[0];
  return quotes.filter((quote) => ready(quote) && sameUser(quote.producer, first.producer) && addressKey(quote) === addressKey(first));
}

// Haal het label (uit de bewaarde PDF of vers van MyParcel) en bewaar de barcode voor de track & trace.
export async function labelPdf(quotes, format) {
  const file = cacheFile(quotes, format);
  try { return await readFile(file); } catch { /* nog niet gemaakt */ }
  const pdf = await fetchLabelPdf(quotes.map((quote) => quote.myParcelShipmentId), format);
  await mkdir(labelDir, { recursive: true });
  await writeFile(file, pdf);
  const barcodes = new Map();
  for (const id of new Set(quotes.filter((quote) => !quote.myParcelBarcode).map((quote) => quote.myParcelShipmentId))) barcodes.set(id, await shipmentBarcode(id));
  const now = new Date().toISOString();
  const wanted = new Set(quotes.map((quote) => quote.id));
  const latest = await readQuotes();
  latest.forEach((quote) => {
    if (!wanted.has(quote.id)) return;
    if (!quote.myParcelBarcode && barcodes.get(quote.myParcelShipmentId)) quote.myParcelBarcode = barcodes.get(quote.myParcelShipmentId);
    // Track & trace meteen bij de klant zetten, niet pas bij Verzonden.
    fillTrackingFromMyParcel(quote, { anyStatus: true });
    if (!quote.myParcelPrintedAt) quote.myParcelPrintedAt = now;
  });
  await writeQuotes(latest);
  return pdf;
}

// ---------- Mail ----------

let transport;
function mailer() {
  if (transport) return transport;
  if (process.env.MAIL_TRANSPORT === 'json') transport = nodemailer.createTransport({ jsonTransport: true });
  else transport = nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.transip.email', port: Number(process.env.SMTP_PORT || 465), secure: String(process.env.SMTP_SECURE || 'true') === 'true', auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
  return transport;
}

function labelMailHtml(account, quotes, format) {
  const carrier = carrierName(quotes[0]);
  const rows = quotes.map((quote) => `<tr><td style="padding:8px 0;border-top:1px solid #eee7dd"><strong>Order voor ${e(firstName(quote.name) || 'klant')}</strong><br><span style="color:#5b6470;font-size:13px">${e(quote.id)}</span></td></tr>`).join('');
  const link = `${String(process.env.APP_BASE_URL || 'https://app.pr3nt.nl').replace(/\/$/, '')}/admin/labels/klaar?${query(quotes, format)}`;
  return `<div style="margin:0;padding:0;background:#F7F4EF;font-family:Inter,Arial,sans-serif;color:#101820"><div style="max-width:560px;margin:0 auto;padding:28px 16px"><div style="background:#fff;border-radius:20px;padding:28px;border:1px solid #e9e4dc">
<p style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#00A86B;margin:0 0 6px">Pr3nt verzendlabel</p>
<h1 style="font-size:23px;line-height:1.25;margin:0 0 12px">Je label zit in de bijlage</h1>
<p style="line-height:1.6;margin:0">Hoi ${e(firstName(account?.name) || 'daar')}, print de PDF (${e(labelFormatOf(format))}), plak het label op het pakket en breng het naar een ${e(carrier)}-punt. Zet de order daarna op Verzonden, dan krijgt de klant de track &amp; trace.</p>
<table role="presentation" style="width:100%;border-collapse:collapse;margin:16px 0">${rows}</table>
<p style="margin:20px 0 8px"><a href="${e(link)}" style="display:inline-block;background:#101820;color:#fff;text-decoration:none;padding:13px 20px;border-radius:12px;font-weight:600">Label in een ander formaat</a></p>
</div></div></div>`;
}

export async function mailLabel(account, quotes, pdf, format) {
  const to = addressOf(account);
  if (!to || !pdf) return false;
  const name = quotes.length === 1 ? `label-${quotes[0].id}` : 'labels-pr3nt';
  await mailer().sendMail(transactionalMailOptions({ to, subject: quotes.length === 1 ? `Verzendlabel order ${quotes[0].id}` : `${quotes.length} verzendlabels`, html: labelMailHtml(account, quotes, format), attachments: [{ filename: `${name}-${labelFormatOf(format)}.pdf`, content: pdf, contentType: 'application/pdf' }] }));
  if (process.env.MAIL_TRANSPORT === 'json') console.log(`[label-mail] ${to} · ${quotes.map((quote) => quote.id).join(', ')}`);
  return to;
}

// Labels zijn net gemaakt in het beheer: stuur de producent het label meteen als PDF in zijn eigen formaat.
// Lukt het label (nog) niet, dan geeft dit false en stuurt producermail.js de gewone 'label klaar'-mail.
export async function mailLabelToProducer(username, quotes) {
  const settings = await readSettings();
  const account = (settings.users || []).find((user) => user.username === username && user.role === 'producer');
  if (!account || !addressOf(account)) return false;
  const format = account.labelFormat || 'A6';
  try {
    const pdf = await labelPdf(quotes, format);
    return Boolean(await mailLabel(account, quotes, pdf, format));
  } catch (error) {
    console.warn('[label-mail] label niet meegestuurd:', error.message.slice(0, 200));
    if (error instanceof LabelError && error.status === 402) alertAdmin(quotes, error).catch(() => {});
    return false;
  }
}

// MyParcel wil eerst betaald worden: laat het Jan-Paul weten, de producent kan daar niets aan doen.
const alerted = new Map();
async function alertAdmin(quotes, error) {
  const key = shipmentIds(quotes).join('-');
  if (Date.now() - (alerted.get(key) || 0) < 6 * 3600000) return;
  alerted.set(key, Date.now());
  const to = process.env.MAIL_TO || 'bestellingen@pr3nt.nl';
  const base = String(process.env.APP_BASE_URL || 'https://app.pr3nt.nl').replace(/\/$/, '');
  const html = `<div style="font-family:Inter,Arial,sans-serif;color:#101820;line-height:1.6"><h2 style="margin:0 0 8px">MyParcel houdt een label tegen</h2><p>Order ${e(quotes.map((quote) => quote.id).join(', '))}: MyParcel geeft het label pas vrij na betaling (vooruitbetalen). De producent ziet alleen dat Pr3nt het oplost.</p><p><a href="${e(`${base}/admin/labels/klaar?${query(quotes)}`)}">Bekijk wat je kunt doen</a>${error.payUrl ? ` of <a href="${e(error.payUrl)}">betaal direct bij MyParcel</a>` : ''}.</p></div>`;
  await mailer().sendMail(transactionalMailOptions({ to, subject: 'MyParcel: label wacht op betaling', html }));
}

// ---------- Pagina's ----------

function summary(quotes, settings, user) {
  if (shipmentIds(quotes).length > 1) return `<ul class="request-list">${quotes.map((quote) => `<li class="request"><span><strong>${e(isProducer(user) ? `Order voor ${firstName(quote.name) || 'klant'}` : quote.name || 'Order')}</strong><small>${e(quote.id)} · ${e([quote.shipping?.postalCode, quote.shipping?.city].filter(Boolean).join(' '))}</small></span></li>`).join('')}</ul>`;
  const size = bundlePackage(quotes, settings);
  const first = quotes[0];
  const ship = first.shipping || {};
  const who = isProducer(user) ? `Order voor ${firstName(first.name) || 'klant'}` : (first.name || 'Order');
  const carrier = first.myParcelCarrier ? carrierName(first) : carrierInfo(carrierFor(quotes, settings)).name;
  return `<dl class="spec"><dt>${quotes.length > 1 ? 'Orders' : 'Order'}</dt><dd>${e(who)} <span class="muted small mono">${e(quotes.map((quote) => quote.id).join(', '))}</span></dd><dt>Pakket</dt><dd>${e(size.name)}${quotes.length > 1 ? ' <span class="muted small">(samen in één doos)</span>' : ''}</dd><dt>Vervoerder</dt><dd>${e(carrier)}</dd><dt>Naar</dt><dd>${e([ship.postalCode, ship.city].filter(Boolean).join(' ') || '-')}</dd></dl>`;
}

// Vervoerder kiezen bij een nieuw label: standaard de voorkeur uit het account. Een brievenbuspakje is altijd PostNL.
function carrierChoice(quotes, settings) {
  const current = carrierFor(quotes, settings);
  if (bundlePackage(quotes, settings).packageType === 2 && current === 1) return '<p class="muted small" style="margin:0">Vervoerder: <strong>PostNL</strong> (brievenbuspakje)</p>';
  return `<label class="field"><span>Vervoerder</span><select name="carrier">${dropOffCarriers.map((carrier) => `<option value="${carrier.id}" ${carrier.id === current ? 'selected' : ''}>${e(carrier.name)}</option>`).join('')}</select><small class="muted">Je vaste voorkeur stel je in bij Account.</small></label>`;
}

function formatChoice(selected) {
  return `<div class="choice pkg-choice">${labelFormats.map((format) => `<label title="${e(format.hint)}"><input type="radio" name="format" value="${format.id}" ${format.id === selected ? 'checked' : ''}><span><strong>${e(format.name)}</strong><small>${e(format.hint)}</small></span></label>`).join('')}</div>`;
}

async function page(user, title, body) {
  const context = await adminContext(user);
  return renderAdmin({ title, user, active: isAdmin(user) ? 'ship' : 'work', context, body });
}

function confirmBody(quotes, settings, user, fresh = false) {
  const account = accountOf(settings, user);
  if (fresh) {
    const check = canCreateShipment(quotes[0]);
    if (!check.ok) return `${pageHead({ eyebrow: 'Verzendlabel', title: 'Label lukt nog niet', text: isAdmin(user) ? e(check.reason) : `${e(check.reason)} Stuur Pr3nt even een bericht bij de order, dan lossen wij dat op.` })}<p><a class="btn" href="${isProducer(user) ? `/admin/work/orders/${encodeURIComponent(quotes[0].id)}` : `/admin/quotes/${encodeURIComponent(quotes[0].id)}`}">Terug</a></p>`;
  }
  const selected = labelFormatOf(account?.labelFormat || 'A6');
  const again = !fresh && quotes.some((quote) => quote.myParcelPrintedAt || quote.myParcelBarcode);
  const mail = isProducer(user) && addressOf(account) ? ` We sturen het label ook naar <strong>${e(addressOf(account))}</strong>.` : '';
  const head = pageHead({ eyebrow: 'Verzendlabel', title: shipmentIds(quotes).length > 1 ? `${shipmentIds(quotes).length} labels maken` : quotes.length > 1 ? `${quotes.length} orders, één label` : 'Label maken', text: again ? 'Dit label is al eerder gemaakt. Opnieuw downloaden kost niets extra.' : (fresh ? `Controleer de order${quotes.length > 1 ? 's' : ''}, kies het formaat en bevestig. Het label is gratis voor jou: Pr3nt betaalt het.${quotes.length > 1 ? ' Deze orders gaan naar hetzelfde adres en krijgen samen één label.' : ''}` : 'Kies het formaat en bevestig. Daarna kun je het label downloaden.') });
  const form = `<form method="post" action="/admin/labels/maken" class="form" style="display:grid;gap:16px">${quotes.map((quote) => `<input type="hidden" name="ids" value="${e(quote.id)}">`).join('')}<div><span class="label">Formaat</span>${formatChoice(selected)}</div>${fresh ? carrierChoice(quotes, settings) : ''}${account ? '<label class="check"><input type="checkbox" name="remember" value="on" checked><span>Onthoud dit formaat voor de volgende keer</span></label>' : ''}<div class="btn-row"><button class="btn btn-dark" type="submit">${again ? 'Label downloaden' : 'Bevestigen en label maken'}</button><a class="btn btn-quiet" href="/admin/work">Annuleren</a></div><p class="muted small">${again ? '' : (fresh ? 'Maak het label pas als het pakket klaar is om weg te brengen. Na bevestigen wordt het pakket aangemeld bij de vervoerder.' : 'Na bevestigen meldt MyParcel het pakket aan bij de vervoerder.')}${mail}</p></form>`;
  return `${head}<div class="grid-2"><section class="panel"><div class="panel-head"><h2>Bevestigen</h2></div><div class="panel-body">${form}</div></section><section class="panel"><div class="panel-head"><h2>Wat er verstuurd wordt</h2></div><div class="panel-body">${summary(quotes, settings, user)}</div></section></div>`;
}

function readyBody(quotes, settings, user, format, mailedTo) {
  const carrier = carrierName(quotes[0]);
  const pdfHref = `/admin/labels/pdf?${query(quotes, format)}`;
  const other = labelFormats.find((item) => item.id !== format);
  const otherForm = `<form method="post" action="/admin/labels/maken" style="display:inline">${quotes.map((quote) => `<input type="hidden" name="ids" value="${e(quote.id)}">`).join('')}<input type="hidden" name="format" value="${other.id}"><button class="btn btn-quiet" type="submit">Liever ${e(other.name)}</button></form>`;
  const head = pageHead({ eyebrow: 'Verzendlabel', title: 'Je label staat klaar', text: mailedTo ? `We hebben het label ook gemaild naar ${e(mailedTo)}.` : 'Download het label en print het.' });
  const steps = `<ol class="steps-list" style="margin:0;padding-left:20px;line-height:1.8"><li>Print het label (${e(format)})</li><li>Plak het op het pakket</li><li>Breng het naar een ${e(carrier)}-punt</li><li>Zet de order op <strong>Verzonden</strong></li></ol>`;
  const back = quotes.length === 1 ? (isProducer(user) ? `/admin/work/orders/${encodeURIComponent(quotes[0].id)}` : `/admin/quotes/${encodeURIComponent(quotes[0].id)}`) : '/admin/work';
  return `${notice('Gelukt! Het label is gemaakt.', 'party')}${head}<div class="grid-2"><section class="panel"><div class="panel-head"><h2>Downloaden</h2></div><div class="panel-body" style="display:grid;gap:14px"><div class="btn-row"><a class="btn btn-dark" href="${e(pdfHref)}" download>Label downloaden (PDF)</a><a class="btn" href="${e(pdfHref)}&inline=1" target="_blank" rel="noopener">Openen en printen</a></div><p class="muted small">Ander formaat nodig? ${otherForm}</p></div></section><section class="panel"><div class="panel-head"><h2>Zo verstuur je het</h2></div><div class="panel-body">${steps}<p style="margin-top:14px"><a class="btn btn-quiet" href="${e(back)}">Terug naar de order</a></p></div></section></div>`;
}

function errorBody(quotes, user, error) {
  const ids = quotes.map((quote) => quote.id);
  const back = '/admin/work';
  if (error.status === 402 && !isAdmin(user)) {
    return `${pageHead({ eyebrow: 'Verzendlabel', title: 'Het label komt zo', text: 'MyParcel heeft het label nog niet vrijgegeven. Dat ligt niet aan jou: Pr3nt is op de hoogte en lost het op. Probeer het later nog eens; komt er een nieuw label, dan krijg je dat per mail.' })}<p><a class="btn" href="${back}">Terug</a></p>`;
  }
  if (error.status === 402) {
    const recreate = `<form method="post" action="/admin/labels/opnieuw">${ids.map((id) => `<input type="hidden" name="ids" value="${e(id)}">`).join('')}<button class="btn" type="submit">Zending opnieuw aanmaken</button></form>`;
    const pay = error.payUrl ? `<a class="btn btn-dark" href="${e(error.payUrl)}" target="_blank" rel="noopener">Deze factuur betalen bij MyParcel</a>` : '';
    return `${pageHead({ eyebrow: 'Verzendlabel', title: 'MyParcel wil eerst betaald worden', text: 'MyParcel gaf geen label maar een betaalverzoek (vooruitbetalen). De producent ziet dit niet; die krijgt alleen te horen dat jij het oplost.' })}<section class="panel"><div class="panel-body" style="display:grid;gap:12px"><p><strong>Automatische incasso net goedgekeurd?</strong> Dan kan het zijn dat deze zending nog onder vooruitbetalen is aangemaakt en zijn losse factuur houdt. Maak de zending opnieuw aan: de oude concept-zending wordt verwijderd en er komt een nieuwe, die onder de incasso zou moeten vallen.</p><p>Gebeurt het ook bij een nieuwe zending, dan staat het account voor MyParcel nog op vooruitbetalen. Kijk in je MyParcel-account bij de betaal- of facturatie-instellingen of automatische incasso echt actief is, en of de API-sleutel in <code>.env</code> bij diezelfde winkel hoort. Anders even bellen of mailen met MyParcel.</p><div class="btn-row">${recreate}${pay}</div></div></section>`;
  }
  if (error.status === 401 || error.status === 403) return `${pageHead({ eyebrow: 'Verzendlabel', title: isAdmin(user) ? 'MyParcel weigert de API-sleutel' : 'Label lukt even niet', text: isAdmin(user) ? 'Controleer MYPARCEL_API_KEY in .env (zonder spaties of aanhalingstekens) en herstart de app.' : 'Pr3nt kijkt ernaar. Probeer het later nog eens.' })}<p><a class="btn" href="${back}">Terug</a></p>`;
  return `${pageHead({ eyebrow: 'Verzendlabel', title: 'MyParcel gaf geen label', text: 'Probeer het zo nog eens.' })}${isAdmin(user) ? `<p class="muted small"><code>${e(String(error.message).slice(0, 300))}</code></p>` : ''}<p><a class="btn" href="${back}">Terug</a></p>`;
}

// ---------- Routes ----------

export function registerLabelRoutes(app) {
  // Bevestigen: een order (oude link /admin/quotes/:id/label) of meerdere (/admin/labels?ids=a,b).
  const confirm = async (req, res, ids) => {
    const quotes = await printable(req.internalUser, ids);
    if (!quotes.length) return res.status(404).send(await page(req.internalUser, 'Label', `${pageHead({ eyebrow: 'Verzendlabel', title: 'Geen label gevonden', text: 'Voor deze order is nog geen zending gemaakt.' })}`));
    return res.send(await page(req.internalUser, 'Label maken', confirmBody(quotes, await readSettings(), req.internalUser)));
  };
  const confirmOrNew = async (req, res, ids) => {
    const fresh = (await printable(req.internalUser, ids)).length ? [] : await labelToMake(req.internalUser, ids);
    if (!fresh.length) return confirm(req, res, ids);
    return res.send(await page(req.internalUser, 'Label maken', confirmBody(fresh, await readSettings(), req.internalUser, true)));
  };
  app.get('/admin/quotes/:id/label', teamOnly, (req, res) => confirmOrNew(req, res, [req.params.id]));
  app.get('/admin/labels', teamOnly, (req, res) => confirmOrNew(req, res, idList(req.query.ids)));

  // Maken: label ophalen, bewaren, mailen naar de producent en de downloadpagina tonen.
  app.post('/admin/labels/maken', teamOnly, async (req, res) => {
    const user = req.internalUser;
    let quotes = await printable(user, idList(req.body?.ids));
    // Nog geen zending? Dan maakt de producent (of het beheer) hem hier zelf aan, zonder tussenkomst van Pr3nt.
    if (!quotes.length) {
      const fresh = await labelToMake(user, idList(req.body?.ids));
      if (fresh.length) {
        const result = await makeLabel(fresh.map((quote) => quote.id), { notify: false, carrier: isCarrierId(req.body?.carrier) ? Number(req.body.carrier) : 0 });
        if (result.error) {
          console.warn('[label] zending maken mislukt:', String(result.error).slice(0, 200));
          return res.status(502).send(await page(user, 'Label', errorBody(fresh, user, new LabelError(result.error, /40[13]/.test(result.error) ? 401 : 0))));
        }
        quotes = await printable(user, fresh.map((quote) => quote.id));
      }
    }
    if (!quotes.length) return res.redirect('/admin/work');
    const format = labelFormatOf(req.body?.format || 'A6');
    const settings = await readSettings();
    const account = accountOf(settings, user);
    if (account && req.body?.remember === 'on' && account.labelFormat !== format) await updateUsers((users) => users.map((item) => (sameUser(item.username, user.username) ? { ...item, labelFormat: format } : item)));
    let pdf;
    try { pdf = await labelPdf(quotes, format); } catch (error) {
      console.warn('[label] mislukt:', String(error.message).slice(0, 200));
      if (error instanceof LabelError && error.status === 402 && !isAdmin(user)) alertAdmin(quotes, error).catch(() => {});
      return res.status(error.status === 402 ? 402 : 502).send(await page(user, 'Label', errorBody(quotes, user, error)));
    }
    let mailedTo = '';
    if (isProducer(user)) {
      try { mailedTo = await mailLabel(account, quotes, pdf, format) || ''; } catch (error) { console.warn('[label-mail] niet verstuurd:', error.message); }
    }
    const params = new URLSearchParams({ ids: quotes.map((quote) => quote.id).join(','), format, ...(mailedTo ? { mailed: '1' } : {}) });
    return res.redirect(303, `/admin/labels/klaar?${params}`);
  });

  // Klaar: bevestiging met downloadlink. Ook de link uit de mail komt hier. Zonder bewaard label: eerst bevestigen.
  app.get('/admin/labels/klaar', teamOnly, async (req, res) => {
    const user = req.internalUser;
    const quotes = await printable(user, idList(req.query.ids));
    if (!quotes.length) return res.redirect('/admin/work');
    const format = labelFormatOf(req.query.format || 'A6');
    try { await readFile(cacheFile(quotes, format)); } catch { return res.redirect(`/admin/labels?${query(quotes)}`); }
    const account = accountOf(await readSettings(), user);
    return res.send(await page(user, 'Label klaar', readyBody(quotes, await readSettings(), user, format, req.query.mailed === '1' ? addressOf(account) : '')));
  });

  // De PDF zelf. Alleen een al gemaakt label; een nieuw label maken gaat altijd via de bevestiging.
  app.get('/admin/labels/pdf', teamOnly, async (req, res) => {
    const quotes = await printable(req.internalUser, idList(req.query.ids));
    const format = labelFormatOf(req.query.format || 'A6');
    let pdf;
    try { pdf = quotes.length ? await readFile(cacheFile(quotes, format)) : null; } catch { pdf = null; }
    if (!pdf) return res.redirect(`/admin/labels?${query(quotes.length ? quotes : idList(req.query.ids).map((id) => ({ id })))}`);
    const name = quotes.length === 1 ? `label-${quotes[0].id}` : 'labels-pr3nt';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${name}-${format}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(pdf);
  });

  // Alleen beheer: zending opnieuw aanmaken (bijv. na overstap van vooruitbetalen naar automatische incasso).
  app.post('/admin/labels/opnieuw', adminOnly(), async (req, res) => {
    const ids = idList(req.body?.ids);
    const quotes = await readQuotes();
    const bundle = quotes.filter((quote) => ids.includes(quote.id) && quote.myParcelShipmentId && !quote.archivedAt);
    if (!bundle.length) return res.redirect('/admin/work');
    const old = bundle[0].myParcelShipmentId;
    const all = quotes.filter((quote) => quote.myParcelShipmentId === old && !quote.archivedAt);
    await deleteShipment(old);
    const fresh = all.map((quote) => { const copy = { ...quote }; delete copy.myParcelShipmentId; delete copy.myParcelBarcode; delete copy.myParcelPrintedAt; return copy; });
    let outcome;
    try { outcome = await createMyParcelShipmentForQuote(fresh[0], fresh); } catch (error) { outcome = { error: error.message }; }
    if (!outcome.shipmentId) return res.status(502).send(await page(req.internalUser, 'Label', errorBody(all, req.internalUser, new LabelError(outcome.error || outcome.reason || 'MyParcel maakte geen nieuwe zending.'))));
    const latest = await readQuotes();
    const updated = [];
    latest.forEach((quote) => {
      if (quote.myParcelShipmentId !== old) return;
      delete quote.myParcelBarcode;
      delete quote.myParcelPrintedAt;
      applyShipmentResult(quote, outcome);
      quote.messages.push({ from: 'pr3nt', text: `Oude MyParcel-zending ${old} vervangen.`, createdAt: new Date().toISOString() });
      updated.push(quote);
    });
    await writeQuotes(latest);
    const { notifyLabelsReady } = await import('./producermail.js');
    notifyLabelsReady(updated).catch((error) => console.warn('[producent-mail] labelmail niet verstuurd:', error.message));
    return res.redirect(`/admin/labels?${query(updated)}`);
  });
}

