// Testomgeving (APP_ENV=test): de app draait dan als kopie naast de live app, en niets mag de buitenwereld raken.
// - Geen enkele mail gaat echt weg: alles komt in data/test-mails/ en is te lezen op /test/mails.
// - Uitgaande verzoeken zijn dicht, behalve Mollie met een test_-sleutel (testbetalingen) en de Bambu-prijzen (alleen lezen).
//   Dus geen MyParcel-labels, geen Shopify, geen e-Boekhouden en ook niet de live website op deze server.
// - Achtergrondtaken die buiten de deur kijken (webshop-sync, track & trace, MyParcel automatisch) staan uit.
// - De app weigert te starten als hij in de live map staat, naar live data wijst of op de live poort luistert.
// - Bovenaan elke pagina staat een oranje balk "TESTOMGEVING".
// Dit bestand wordt als allereerste geladen (zie server.js), dus vóór elke module die mailt of iets ophaalt.
import 'dotenv/config';
import nodemailer from 'nodemailer';
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const isTestMode = String(process.env.APP_ENV || '').toLowerCase() === 'test';

const LIVE_ROOT = path.resolve(process.env.LIVE_ROOT || '/var/www/pr3nt/pr3nt-theme-pack');
const LIVE_PORT = Number(process.env.LIVE_PORT || 3000);
const dataDir = path.resolve(appRoot, process.env.DATA_DIR || 'data');
const uploadDir = path.resolve(appRoot, process.env.UPLOAD_DIR || 'uploads/quotes');
const mailDir = path.join(dataDir, 'test-mails');

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function refuse(reason) {
  console.error(`\n[TESTOMGEVING] Start geweigerd: ${reason}\n`);
  process.exit(1);
}

if (isTestMode) {
  if (inside(appRoot, LIVE_ROOT)) refuse(`de app staat in de live map ${LIVE_ROOT}.`);
  if (inside(dataDir, LIVE_ROOT)) refuse(`DATA_DIR wijst naar de live data (${dataDir}).`);
  if (inside(uploadDir, LIVE_ROOT)) refuse(`UPLOAD_DIR wijst naar de live uploads (${uploadDir}).`);
  for (const [name, fallback] of [['INVOICE_DIR', 'data/invoices'], ['SITE_MEDIA_DIR', 'uploads/site-media'], ['CUSTOM_DESIGN_EXPORT_DIR', ''], ['ICLOUD_CUSTOM_DESIGN_DIR', '']]) {
    const value = process.env[name] || fallback;
    if (value && inside(path.resolve(appRoot, value), LIVE_ROOT)) refuse(`${name} wijst naar een live map (${path.resolve(appRoot, value)}).`);
  }
  if (Number(process.env.PORT || 3000) === LIVE_PORT) refuse(`PORT is ${LIVE_PORT}, de poort van de live app.`);
  if (process.env.MOLLIE_API_KEY && !String(process.env.MOLLIE_API_KEY).startsWith('test_')) {
    console.warn('[TESTOMGEVING] MOLLIE_API_KEY is geen test_-sleutel. Mollie wordt geblokkeerd.');
  }

  // Taken die buiten de deur kijken altijd uit, wat er ook in .env staat.
  process.env.MYPARCEL_AUTO = 'off';
  process.env.WEBSHOP_SYNC = 'off';
  process.env.TRACKING_SYNC = 'off';
  process.env.SHOPIFY_METAOBJECTS_ENABLED = 'false';
  process.env.SHOPIFY_CUSTOMERS_ENABLED = 'false';

  mkdirSync(mailDir, { recursive: true });
  installMailTrap();
  installFetchGuard();
  console.log(`[TESTOMGEVING] Aan. Mails gaan naar ${mailDir}, uitgaande verzoeken zijn dicht.`);
}

// ---- Mail: alles opvangen, niets versturen ----
function addressList(value) {
  if (!value) return '';
  if (Array.isArray(value)) return value.map(addressList).join(', ');
  if (typeof value === 'object') return value.name ? `${value.name} <${value.address}>` : String(value.address || '');
  return String(value);
}

function installMailTrap() {
  const realCreate = nodemailer.createTransport.bind(nodemailer);
  nodemailer.createTransport = function trapTransport() {
    const inner = realCreate({ jsonTransport: true });
    const transport = {
      async sendMail(options = {}, callback) {
        try {
          const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`;
          const record = {
            id,
            at: new Date().toISOString(),
            from: addressList(options.from),
            to: addressList(options.to),
            cc: addressList(options.cc),
            bcc: addressList(options.bcc),
            replyTo: addressList(options.replyTo),
            subject: String(options.subject || ''),
            text: typeof options.text === 'string' ? options.text : '',
            html: typeof options.html === 'string' ? options.html : '',
            attachments: (options.attachments || []).map((a) => a.filename || (a.path ? path.basename(String(a.path)) : 'bijlage')),
          };
          writeFileSync(path.join(mailDir, `${id}.json`), JSON.stringify(record, null, 2));
          console.log(`[TESTOMGEVING] Mail opgevangen (niet verstuurd): "${record.subject}" aan ${record.to}`);
          const info = { messageId: `<${id}@testomgeving>`, accepted: [record.to].filter(Boolean), rejected: [], response: 'opgevangen in testomgeving' };
          if (typeof callback === 'function') callback(null, info);
          return info;
        } catch (error) {
          if (typeof callback === 'function') return callback(error);
          throw error;
        }
      },
      verify(callback) { if (typeof callback === 'function') callback(null, true); return Promise.resolve(true); },
      close() { inner.close?.(); },
      on() { return transport; },
      once() { return transport; },
      isIdle() { return true; },
      use() { return transport; },
      set() { return transport; },
    };
    return transport;
  };
}

// ---- Uitgaande verzoeken: dicht, op een paar veilige na ----
function allowedRequest(url, init) {
  const own = Number(process.env.PORT || 3000);
  const host = url.hostname.toLowerCase();
  if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return Number(url.port || 80) === own;
  if (host === 'api.mollie.com') {
    const key = String(process.env.MOLLIE_API_KEY || '');
    return key.startsWith('test_');
  }
  if (host === 'eu.store.bambulab.com') return String(init?.method || 'GET').toUpperCase() === 'GET';
  return false;
}

function installFetchGuard() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function guardedFetch(input, init) {
    const raw = typeof input === 'string' ? input : input?.url || String(input);
    let url;
    try { url = new URL(raw); } catch { return realFetch(input, init); }
    if (!allowedRequest(url, init)) {
      console.warn(`[TESTOMGEVING] Verzoek geblokkeerd: ${String(init?.method || 'GET').toUpperCase()} ${url.origin}${url.pathname}`);
      throw new Error(`Geblokkeerd in de testomgeving: ${url.hostname}`);
    }
    return realFetch(input, init);
  };
}

// ---- Oranje balk en mailpagina ----
const BANNER = '<div style="position:sticky;top:0;z-index:99999;background:#FF8A3D;color:#101820;font:600 13px/1.4 system-ui,sans-serif;text-align:center;padding:6px 12px">TESTOMGEVING · niets gaat echt de deur uit · <a href="/test/mails" style="color:#101820">opgevangen mails</a></div>';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function readMails() {
  if (!existsSync(mailDir)) return [];
  return readdirSync(mailDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, 300)
    .map((f) => { try { return JSON.parse(readFileSync(path.join(mailDir, f), 'utf8')); } catch { return null; } })
    .filter(Boolean);
}

export function registerTestMode(app, { adminOnly } = {}) {
  if (!isTestMode) return;

  app.use((_req, res, next) => {
    const send = res.send.bind(res);
    res.send = (body) => {
      if (typeof body === 'string' && /<body[^>]*>/i.test(body) && String(res.get('Content-Type') || 'text/html').includes('html')) {
        body = body.replace(/<body[^>]*>/i, (tag) => `${tag}${BANNER}`);
      }
      return send(body);
    };
    next();
  });

  const guard = adminOnly ? adminOnly() : (_req, _res, next) => next();
  app.get('/test/mails', guard, (_req, res) => {
    const rows = readMails().map((m) => `<tr><td>${escapeHtml(new Date(m.at).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam' }))}</td><td>${escapeHtml(m.to)}</td><td><a href="/test/mails/${encodeURIComponent(m.id)}">${escapeHtml(m.subject || '(geen onderwerp)')}</a></td></tr>`).join('');
    res.send(`<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Opgevangen mails</title></head><body style="font:14px/1.5 system-ui,sans-serif;margin:0">
<main style="max-width:960px;margin:24px auto;padding:0 16px"><h1 style="font-size:20px">Opgevangen mails</h1><p>Deze mails zijn in de testomgeving gemaakt en niet verstuurd.</p>
<table style="width:100%;border-collapse:collapse" cellpadding="6"><thead><tr style="text-align:left;border-bottom:1px solid #ccc"><th>Wanneer</th><th>Aan</th><th>Onderwerp</th></tr></thead><tbody>${rows || '<tr><td colspan="3">Nog geen mails.</td></tr>'}</tbody></table></main></body></html>`);
  });

  app.get('/test/mails/:id', guard, (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9-]/g, '');
    const file = path.join(mailDir, `${id}.json`);
    if (!id || !existsSync(file)) return res.status(404).send('<!doctype html><html><body>Mail niet gevonden.</body></html>');
    const m = JSON.parse(readFileSync(file, 'utf8'));
    const meta = [['Van', m.from], ['Aan', m.to], ['Cc', m.cc], ['Bcc', m.bcc], ['Antwoord naar', m.replyTo], ['Bijlagen', (m.attachments || []).join(', ')]]
      .filter(([, v]) => v).map(([k, v]) => `<div><b>${k}:</b> ${escapeHtml(v)}</div>`).join('');
    const content = m.html
      ? `<iframe sandbox srcdoc="${escapeHtml(m.html)}" style="width:100%;height:70vh;border:1px solid #ccc;background:#fff"></iframe>`
      : `<pre style="white-space:pre-wrap">${escapeHtml(m.text)}</pre>`;
    res.send(`<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(m.subject)}</title></head><body style="font:14px/1.5 system-ui,sans-serif;margin:0">
<main style="max-width:960px;margin:24px auto;padding:0 16px"><p><a href="/test/mails">← alle mails</a></p><h1 style="font-size:20px">${escapeHtml(m.subject)}</h1>${meta}<div style="margin-top:16px">${content}</div></main></body></html>`);
  });
}
