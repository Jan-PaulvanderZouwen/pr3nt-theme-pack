// Beheer › Mailing: één mail aan alle (of een paar) producenten, bijvoorbeeld voor een vraag of een custom opdracht.
// Iedere producent krijgt een eigen mail (niemand ziet de adressen van de anderen). Antwoorden komen bij Pr3nt binnen.
// De mail is bewust een gewone, persoonlijke mail zonder huisstijlkaart. Verstuurde mailings staan in data/producer-mailings.json.
import { readFile, writeFile, mkdir, rename, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import nodemailer from 'nodemailer';
import { readSettings } from './myparcel.js';
import { transactionalMailOptions } from './mailutils.js';
import { e } from './ui/layout.js';
import { adminOnly, renderAdmin, pageHead, notice, emptyState, ago, plural, displayName } from './ui/adminshell.js';
import { adminContext } from './ui/orders.js';
import { readSignature, signatureForMail, signatureHtml, hasSignature } from './mailsignature.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', process.env.DATA_DIR || 'data');
const logFile = path.join(dataDir, 'producer-mailings.json');
const filesDir = path.join(dataDir, 'mailing-files');
const maxFiles = 5;
// Zelfde grens als voor offerte-uploads, zodat de webserver (nginx) het ook al toelaat.
const maxFileMb = Math.max(10, Number(process.env.MAILING_MAX_FILE_MB || process.env.MAX_FILE_SIZE_MB || 50) || 50);
// Mailservers weigeren vaak alles boven ~20 MB. Wordt het samen groter, dan sturen we downloadlinks in plaats van bijlagen.
const maxAttachMb = Math.max(1, Number(process.env.MAILING_ATTACH_MB || 18) || 18);
// Mailings gaan van en naar info@pr3nt.nl, zodat antwoorden in die inbox binnenkomen.
const replyAddress = () => process.env.MAILING_REPLY_TO || 'info@pr3nt.nl';
const mailingFrom = () => {
  const value = process.env.MAILING_FROM || 'info@pr3nt.nl';
  return value.includes('<') ? value : `${process.env.MAILING_FROM_NAME || 'Pr3nt'} <${value}>`;
};
const baseUrl = () => String(process.env.APP_BASE_URL || 'https://app.pr3nt.nl').replace(/\/$/, '');

const firstName = (name = '') => String(name || '').trim().split(/\s+/)[0] || '';
const addressOf = (account) => account?.email || (/@/.test(account?.username || '') ? account.username : '');
const safeId = (value = '') => (/^[a-z0-9-]{8,40}$/i.test(String(value)) ? String(value) : '');

let transport;
function mailer() {
  if (transport) return transport;
  // Eigen inlog voor info@pr3nt.nl als die er is (MAILING_SMTP_USER/PASS); anders de gewone mailbox van de app.
  const user = process.env.MAILING_SMTP_USER || process.env.SMTP_USER;
  const pass = process.env.MAILING_SMTP_USER ? process.env.MAILING_SMTP_PASS : process.env.SMTP_PASS;
  if (process.env.MAIL_TRANSPORT === 'json') transport = nodemailer.createTransport({ jsonTransport: true });
  else transport = nodemailer.createTransport({ host: process.env.MAILING_SMTP_HOST || process.env.SMTP_HOST || 'smtp.transip.email', port: Number(process.env.SMTP_PORT || 465), secure: String(process.env.SMTP_SECURE || 'true') === 'true', auth: { user, pass } });
  return transport;
}

// ---------- Opslag ----------

export async function readMailings() {
  try { const list = JSON.parse(await readFile(logFile, 'utf8')); return Array.isArray(list) ? list : []; } catch { return []; }
}

async function writeMailings(list) {
  await mkdir(dataDir, { recursive: true });
  const temp = `${logFile}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(list, null, 2));
  await rename(temp, logFile);
}

// Bijlagen per concept in een eigen map, zodat ze een testmail overleven en niet opnieuw gekozen hoeven te worden.
const upload = multer({
  storage: multer.diskStorage({
    destination: async (req, _file, cb) => {
      try {
        // Het verborgen concept-veld staat vóór het bestandsveld, dus req.body.concept is hier al gelezen.
        req.draftId = req.draftId || safeId(req.body?.concept) || randomUUID();
        const dir = path.join(filesDir, req.draftId);
        await mkdir(dir, { recursive: true });
        cb(null, dir);
      } catch (error) { cb(error); }
    },
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${String(file.originalname || 'bijlage').replace(/[^\w.\- ]+/g, '_').slice(-80)}`),
  }),
  limits: { fileSize: maxFileMb * 1024 * 1024, files: maxFiles },
});

async function draftFiles(draftId) {
  if (!safeId(draftId)) return [];
  try {
    const names = (await readdir(path.join(filesDir, draftId))).sort();
    const list = names.map((stored) => ({ stored, name: stored.replace(/^\d+-/, ''), path: path.join(filesDir, draftId, stored) }));
    for (const file of list) file.size = (await stat(file.path)).size;
    return list.map((file) => ({ ...file, url: `${baseUrl()}/mailing-bestand/${draftId}/${encodeURIComponent(file.stored)}` }));
  } catch { return []; }
}

// ---------- Ontvangers ----------

function producersOf(settings) {
  return (settings.users || []).filter((user) => user.role === 'producer')
    .map((account) => ({ username: account.username, name: account.name || account.username, company: account.company || '', email: addressOf(account), paused: account.paused === 'on', active: Boolean(account.passwordHash) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'nl'));
}

// Standaard aangevinkt: iedereen met een mailadres die niet op pauze staat.
const defaultPick = (producer) => Boolean(producer.email) && !producer.paused;

// ---------- De mail zelf ----------

export function personalize(text = '', producer = {}) {
  return String(text || '').replace(/\{\s*naam\s*\}/gi, firstName(producer.name) || 'daar');
}

// Gewone mail zoals uit Outlook: alinea's in een standaardletter, geen kaart, kleuren of knoppen. Links worden klikbaar.
export function plainMailHtml(text = '', signature = '') {
  const linkify = (value) => value.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1">$1</a>');
  const paragraphs = String(text || '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/).filter(Boolean)
    .map((block) => `<p style="margin:0 0 12px">${linkify(e(block)).replace(/\n/g, '<br>')}</p>`).join('');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${paragraphs}${signature}</div>`;
}

const mb = (bytes) => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toLocaleString('nl-NL', { maximumFractionDigits: 1 })} MB`);
// Vaste bijlagen uit de handtekening (fixed) gaan altijd als bijlage mee; alleen eigen bestanden kunnen een link worden.
const tooBigToAttach = (files) => files.reduce((sum, file) => sum + (file.size || 0), 0) > maxAttachMb * 1048576;

// Eenvoudige mail met (als je die hebt) je handtekening eronder. Te grote bijlagen gaan als downloadlink mee.
async function sendOne({ to, subject, body, files, producer, entity, signature = null }) {
  const own = files.filter((file) => !file.fixed);
  const links = tooBigToAttach(own);
  const attach = links ? files.filter((file) => file.fixed) : files;
  const linkText = links && own.length ? `\n\nBestanden downloaden:\n${own.map((file) => `${file.name} (${mb(file.size)}): ${file.url}`).join('\n')}` : '';
  const message = personalize(body, producer) + linkText;
  await mailer().sendMail(transactionalMailOptions({
    from: mailingFrom(),
    to,
    replyTo: replyAddress(),
    subject,
    html: plainMailHtml(message, signature?.html || ''),
    text: `${message}${signature?.text ? `\n\n${signature.text}` : ''}`,
    attachments: [...attach.map((file) => ({ filename: file.name, path: file.path })), ...(signature?.inline || [])],
    entityRefId: entity,
  }));
  console.log(`[mailing] verstuurd naar ${to} · ${subject}`);
}

// ---------- Pagina ----------

// Met een handtekening komt de groet daaruit; zonder handtekening zetten we hem in de tekst.
const defaultBody = (user, signature) => (signature && hasSignature(signature) ? 'Hoi {naam},\n\n' : `Hoi {naam},\n\n\n\nMet creatieve groet,\n${displayName(user) || 'Pr3nt'}`);

function composePage({ user, context, producers, signature, draft = {}, files = [], mailings = [], flash = '', warn = '' }) {
  const picked = draft.to ? new Set(draft.to) : new Set(producers.filter(defaultPick).map((producer) => producer.username));
  const rows = producers.map((producer) => {
    const tags = [producer.paused ? '<em class="tag-rush">pauze</em>' : '', !producer.active ? '<small class="muted">nog niet ingelogd</small>' : ''].filter(Boolean).join(' ');
    return `<label class="mailing-to"><input type="checkbox" name="to" value="${e(producer.username)}" ${picked.has(producer.username) && producer.email ? 'checked' : ''} ${producer.email ? '' : 'disabled'}><span><strong>${e(producer.name)}</strong>${producer.company ? ` <small class="muted">${e(producer.company)}</small>` : ''} ${tags}<br><small class="muted">${producer.email ? e(producer.email) : 'geen mailadres'}</small></span></label>`;
  }).join('');
  const reachable = producers.filter((producer) => producer.email).length;
  const toggles = reachable > 1 ? '<div class="btn-row"><button class="btn btn-quiet btn-sm" type="button" data-pick="all">Iedereen</button><button class="btn btn-quiet btn-sm" type="button" data-pick="none">Niemand</button></div>' : '';
  const useSig = draft.posted ? draft.useSignature : true;
  const sigPicked = draft.posted ? new Set(draft.sigFiles || []) : new Set(signature.files.map((file) => file.stored));
  const fileRows = [
    ...signature.files.map((file) => `<li class="request"><span><strong>${e(file.name)}</strong><small>vaste bijlage</small></span><label class="check"><input type="checkbox" name="sigFile" value="${e(file.stored)}" ${sigPicked.has(file.stored) ? 'checked' : ''}><span><small>meesturen</small></span></label></li>`),
    ...files.map((file) => `<li class="request"><span><strong>${e(file.name)}</strong><small>${e(mb(file.size))}</small></span><label class="check"><input type="checkbox" name="dropFile" value="${e(file.stored)}"><span><small>weghalen</small></span></label></li>`),
  ];
  const fileList = `<ul class="request-list" data-file-list>${fileRows.join('')}</ul>`;
  const sigBlock = hasSignature(signature)
    ? `<div class="field"><label class="check"><input type="checkbox" name="useSignature" value="on" ${useSig ? 'checked' : ''}><span>Handtekening toevoegen <a class="small" href="/admin/instellingen/handtekening">wijzigen</a></span></label><div class="muted" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;border-left:3px solid #e3ded6;padding:4px 0 4px 12px">${signatureHtml(signature)}</div></div>`
    : '<p class="muted small"><a href="/admin/instellingen/handtekening">Handtekening instellen</a></p>';

  const form = `<form method="post" action="/admin/producenten/mailing" enctype="multipart/form-data" class="grid-2" data-mailing data-own-busy>
<input type="hidden" name="concept" value="${e(draft.id || '')}">
<section class="panel"><div class="panel-head"><h2>Bericht</h2></div><div class="panel-body">
<label class="field"><span>Onderwerp</span><input class="form-control" name="subject" value="${e(draft.subject || '')}" required maxlength="160"></label>
<label class="field"><span>Tekst <small>({naam} wordt de voornaam van de producent)</small></span><textarea class="form-control" name="body" rows="8" required maxlength="20000">${e(draft.body ?? defaultBody(user, signature))}</textarea></label>
${sigBlock}
<div class="field"><span>Bijlagen <small>(max ${maxFiles}, tot ${maxFileMb} MB per stuk)</small></span><input type="file" name="files" multiple hidden data-file-store><input class="form-control" type="file" multiple data-file-pick></div>
${fileList}
${files.length && tooBigToAttach(files) ? `<p class="muted small">Samen groter dan ${maxAttachMb} MB: de bestanden gaan als downloadlink in de mail mee.</p>` : ''}
<div class="btn-row"><button class="btn btn-dark" type="submit" name="action" value="send" data-send-label>Versturen</button><button class="btn" type="submit" name="action" value="test" formnovalidate>Testmail naar mezelf</button></div>
</div></section>
<section class="panel"><div class="panel-head"><h2>Aan</h2><span class="muted small" data-pick-count></span></div><div class="panel-body">${producers.length ? `${toggles}<div class="stack">${rows}</div>` : emptyState('Nog geen producenten', 'Keur eerst een aanmelding goed bij Producenten.')}</div></section>
</form>`;

  const history = mailings.slice(0, 20).map((mailing) => {
    const failed = mailing.recipients.filter((item) => !item.ok).length;
    return `<li class="request"><span><strong><a href="/admin/producenten/mailing/${encodeURIComponent(mailing.id)}">${e(mailing.subject)}</a></strong><small>${e(ago(mailing.sentAt))} · ${plural(mailing.recipients.length - failed, 'producent', 'producenten')}${failed ? ` · <span class="warn-text">${failed} niet gelukt</span>` : ''}${mailing.attachments?.length ? ` · ${plural(mailing.attachments.length, 'bijlage', 'bijlagen')}` : ''}</small></span><a class="btn btn-quiet" href="/admin/producenten/mailing?van=${encodeURIComponent(mailing.id)}">Opnieuw gebruiken</a></li>`;
  }).join('');
  const historyPanel = history ? `<section class="panel"><div class="panel-head"><h2>Eerder verstuurd</h2></div><div class="panel-body"><ul class="request-list">${history}</ul></div></section>` : '';

  const head = pageHead({ title: 'Mailing aan producenten', actions: '<a class="btn btn-quiet" href="/admin/website/producenten">Producenten</a>' });
  const script = `<script>(function(){var form=document.querySelector('[data-mailing]');if(!form)return;var boxes=[].slice.call(form.querySelectorAll('input[name="to"]:not([disabled])'));var count=form.querySelector('[data-pick-count]');var send=form.querySelector('[data-send-label]');function update(){var n=boxes.filter(function(b){return b.checked}).length;if(count)count.textContent=n+' gekozen';if(send){send.textContent=n?'Versturen naar '+n+(n===1?' producent':' producenten'):'Versturen';send.disabled=!n;}}boxes.forEach(function(b){b.addEventListener('change',update)});[].slice.call(form.querySelectorAll('[data-pick]')).forEach(function(btn){btn.addEventListener('click',function(){boxes.forEach(function(b){b.checked=btn.getAttribute('data-pick')==='all'});update();})});form.addEventListener('submit',function(ev){var by=ev.submitter;if(by&&by.value==='send'){var n=boxes.filter(function(b){return b.checked}).length;if(!window.confirm('Deze mail nu versturen naar '+n+(n===1?' producent':' producenten')+'?')){ev.preventDefault();return;}}if(by){setTimeout(function(){form.querySelectorAll('button[type=submit]').forEach(function(b){b.disabled=true});by.classList.add('is-busy');by.setAttribute('aria-busy','true');},0);}});window.addEventListener('pageshow',function(){form.querySelectorAll('button[type=submit]').forEach(function(b){b.disabled=false;b.classList.remove('is-busy');b.removeAttribute('aria-busy')});update();});
var store=form.querySelector('[data-file-store]'),pick=form.querySelector('[data-file-pick]'),list=form.querySelector('[data-file-list]');if(store&&pick&&window.DataTransfer){var chosen=[];function sizeText(n){return n<1048576?Math.max(1,Math.round(n/1024))+' KB':(n/1048576).toLocaleString('nl-NL',{maximumFractionDigits:1})+' MB';}function sync(){var dt=new DataTransfer();chosen.forEach(function(f){dt.items.add(f)});store.files=dt.files;list.querySelectorAll('[data-new-file]').forEach(function(li){li.remove()});chosen.forEach(function(f,i){var li=document.createElement('li');li.className='request';li.setAttribute('data-new-file','');li.innerHTML='<span><strong></strong><small></small></span><button type="button" class="btn btn-quiet btn-sm">Weghalen</button>';li.querySelector('strong').textContent=f.name;li.querySelector('small').textContent=sizeText(f.size);li.querySelector('button').addEventListener('click',function(){chosen.splice(i,1);sync();});list.appendChild(li);});}pick.addEventListener('change',function(){[].slice.call(pick.files).forEach(function(f){if(!chosen.some(function(c){return c.name===f.name&&c.size===f.size}))chosen.push(f);});pick.value='';sync();});}else if(store&&pick){pick.name='files';store.remove();}
update();})();</script>`;
  const body = `${warn ? notice(warn, 'warn') : flash ? notice(flash, 'party') : ''}${head}${form}${historyPanel}`;
  return renderAdmin({ title: 'Mailing', user, active: 'mailing', context, body, scripts: script });
}

function detailPage({ user, context, mailing }) {
  const rows = mailing.recipients.map((item) => `<li class="request"><span><strong>${e(item.name)}</strong><small>${e(item.email)}${item.ok ? '' : ` · <span class="warn-text">niet gelukt: ${e(item.error || '')}</span>`}</small></span>${item.ok ? '<span class="pill ok">Verstuurd</span>' : '<span class="pill wait">Mislukt</span>'}</li>`).join('');
  const head = pageHead({ eyebrow: `Mailing · ${new Date(mailing.sentAt).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}`, title: e(mailing.subject), actions: `<a class="btn" href="/admin/producenten/mailing?van=${encodeURIComponent(mailing.id)}">Opnieuw gebruiken</a><a class="btn btn-quiet" href="/admin/producenten/mailing">Terug</a>` });
  const attachments = mailing.attachments?.length ? `<p class="muted small">Bijlagen: ${mailing.attachments.map(e).join(', ')}</p>` : '';
  const body = `${head}<div class="grid-2"><section class="panel"><div class="panel-head"><h2>Bericht</h2></div><div class="panel-body">${plainMailHtml(mailing.body)}${attachments}</div></section><section class="panel"><div class="panel-head"><h2>Aan</h2><span class="muted small">${plural(mailing.recipients.length, 'producent', 'producenten')}</span></div><div class="panel-body"><ul class="request-list">${rows}</ul></div></section></div>`;
  return renderAdmin({ title: mailing.subject, user, active: 'mailing', context, body });
}

// ---------- Voor de producent zelf: laatste mailing ook in de app ----------

export async function latestMailingFor(username, days = 14) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const list = await readMailings();
  return list.find((mailing) => mailing.sentAt >= since && mailing.recipients.some((item) => item.ok && String(item.username).toLowerCase() === String(username || '').toLowerCase())) || null;
}

export function mailingNotice(mailing, account = {}) {
  if (!mailing) return '';
  return `<section class="panel"><div class="panel-head"><h2>Bericht van Pr3nt: ${e(mailing.subject)}</h2><span class="muted small">${e(ago(mailing.sentAt))}</span></div><div class="panel-body">${plainMailHtml(personalize(mailing.body, account))}<p class="muted small">Ook per mail gestuurd. Reageren kan gewoon op die mail.</p></div></section>`;
}

// ---------- Routes ----------

export function registerProducerMailingRoutes(app) {
  const admin = adminOnly();

  const show = async (req, res, extra = {}) => {
    const [context, mailings, signature] = await Promise.all([adminContext(req.internalUser), readMailings(), readSignature()]);
    const producers = producersOf(context.settings);
    const files = await draftFiles(extra.draft?.id);
    res.send(composePage({ user: req.internalUser, context, producers, mailings, files, signature, ...extra }));
  };

  app.get('/admin/producenten/mailing', admin, async (req, res) => {
    const from = req.query.van ? (await readMailings()).find((mailing) => mailing.id === String(req.query.van)) : null;
    const draft = from ? { subject: from.subject, body: from.body } : {};
    const flash = req.query.verstuurd ? `Verstuurd naar ${plural(Number(req.query.verstuurd) || 0, 'producent', 'producenten')}.` : '';
    const warn = req.query.mislukt ? `${req.query.mislukt} mail(s) niet gelukt. Kijk bij Eerder verstuurd voor de details.` : '';
    await show(req, res, { draft, flash, warn });
  });

  // Downloadlink voor grote bijlagen. De map heet naar een willekeurige UUID, dus de link is niet te raden.
  app.get('/mailing-bestand/:id/:file', async (req, res) => {
    const id = safeId(req.params.id);
    const file = path.basename(String(req.params.file || ''));
    if (!id || !file) return res.status(404).send('Niet gevonden');
    const full = path.join(filesDir, id, file);
    try { await stat(full); } catch { return res.status(404).send('Niet gevonden'); }
    return res.download(full, file.replace(/^\d+-/, ''));
  });

  app.get('/admin/producenten/mailing/:id', admin, async (req, res) => {
    const mailing = (await readMailings()).find((item) => item.id === req.params.id);
    if (!mailing) return res.redirect('/admin/producenten/mailing');
    const context = await adminContext(req.internalUser);
    return res.send(detailPage({ user: req.internalUser, context, mailing }));
  });

  app.post('/admin/producenten/mailing', admin, (req, res, next) => {
    upload.array('files', maxFiles)(req, res, (error) => { req.uploadError = error; next(); });
  }, async (req, res) => {
    const body = req.body || {};
    // Nieuwe bijlagen kwamen in een eigen map (req.draftId). Hoort er al een concept bij, verhuis ze daarheen.
    let draftId = safeId(body.concept);
    if (req.draftId && draftId && req.draftId !== draftId) {
      await mkdir(path.join(filesDir, draftId), { recursive: true });
      for (const file of req.files || []) await rename(file.path, path.join(filesDir, draftId, path.basename(file.path)));
      await rm(path.join(filesDir, req.draftId), { recursive: true, force: true });
    } else if (req.draftId) draftId = req.draftId;
    if (!draftId) draftId = randomUUID();
    for (const stored of [].concat(body.dropFile || [])) {
      const name = path.basename(String(stored));
      if (name) await rm(path.join(filesDir, draftId, name), { force: true });
    }

    const subject = String(body.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const text = String(body.body || '').slice(0, 20000);
    const to = [...new Set([].concat(body.to || []).map(String))];
    const draft = { id: draftId, subject, body: text, to, posted: true, useSignature: body.useSignature === 'on', sigFiles: [].concat(body.sigFile || []).map(String) };
    const sig = await signatureForMail();
    const signature = draft.useSignature && hasSignature(sig.signature) ? sig : null;
    const own = await draftFiles(draftId);
    const files = [...sig.files.filter((file) => draft.sigFiles.includes(file.stored)).map((file) => ({ ...file, fixed: true })), ...own];
    const settings = await readSettings();
    const producers = producersOf(settings);

    if (req.uploadError) return show(req, res, { draft, warn: req.uploadError.code === 'LIMIT_FILE_SIZE' ? `Een bijlage is groter dan ${maxFileMb} MB.` : req.uploadError.code === 'LIMIT_FILE_COUNT' ? `Maximaal ${maxFiles} bijlagen.` : 'Bijlage uploaden lukte niet.' });
    if (own.length > maxFiles) return show(req, res, { draft, warn: `Maximaal ${maxFiles} bijlagen. Haal er een paar weg.` });
    if (!subject || !text.trim()) return show(req, res, { draft, warn: 'Vul een onderwerp en een tekst in.' });

    if (body.action === 'test') {
      // Eén testmail naar jezelf, met je eigen naam op de plek van {naam}. Er gaat niets naar producenten.
      const me = replyAddress();
      const self = { name: displayName(req.internalUser) || 'Jan-Paul' };
      try {
        await sendOne({ to: me, subject: `[Test] ${subject}`, body: text, files, producer: self, signature, entity: `pr3nt-mailing-test-${draftId}-${Date.now()}` });
        return show(req, res, { draft, flash: `Testmail gestuurd naar ${me}. Er is niets naar producenten gegaan.` });
      } catch (error) {
        return show(req, res, { draft, warn: `Testmail niet gelukt: ${error.message}` });
      }
    }

    const recipients = producers.filter((producer) => to.includes(producer.username) && producer.email);
    if (!recipients.length) return show(req, res, { draft, warn: 'Kies minstens één producent met een mailadres.' });

    const mailing = { id: draftId, subject, body: text, attachments: files.map((file) => file.name), sentAt: new Date().toISOString(), by: req.internalUser?.username || 'admin', recipients: [] };
    for (const producer of recipients) {
      try {
        await sendOne({ to: producer.email, subject, body: text, files, producer, signature, entity: `pr3nt-mailing-${draftId}-${producer.username}` });
        mailing.recipients.push({ username: producer.username, name: producer.name, email: producer.email, ok: true });
      } catch (error) {
        console.warn(`[mailing] ${producer.email}:`, error.message);
        mailing.recipients.push({ username: producer.username, name: producer.name, email: producer.email, ok: false, error: String(error.message || '').slice(0, 200) });
      }
    }
    const list = await readMailings();
    await writeMailings([mailing, ...list.filter((item) => item.id !== mailing.id)].slice(0, 200));
    const failed = mailing.recipients.filter((item) => !item.ok).length;
    return res.redirect(`/admin/producenten/mailing?verstuurd=${mailing.recipients.length - failed}${failed ? `&mislukt=${failed}` : ''}`);
  });
}
