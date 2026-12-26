// Klantportaal: alles wat de klant opslaat (gegevens, berichten, bestanden, verzendadres, review, herhaalbestelling).
// De pagina's zelf staan in portalview.js; akkoord geven op de offerte in orders/statusmails.js.
import { rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import multer from 'multer';
import nodemailer from 'nodemailer';
import { readQuotesFile, writeQuotesFile } from '../data/quotesfile.js';
import { fromRoot, uploadDir } from '../paths.js';

const baseUrl = process.env.APP_BASE_URL || 'https://app.pr3nt.nl';
// Oude facturen (pdf) van vóór Mollie; nieuwe facturen zijn de pagina /portal/:token/invoice (payments/mollie.js).
const invoiceDir = fromRoot(process.env.INVOICE_DIR || 'data/invoices');
const allowedExtensions = new Set(['.stl', '.3mf', '.obj', '.step', '.stp']);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${randomUUID()}${path.extname(file.originalname || '').toLowerCase()}`),
  }),
  limits: { fileSize: Number(process.env.MAX_FILE_SIZE_MB || 50) * 1024 * 1024, files: Number(process.env.MAX_FILES || 8) },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!allowedExtensions.has(ext)) return cb(new Error('Upload STL, 3MF, OBJ, STEP of STP.'));
    cb(null, true);
  },
});

await mkdir(uploadDir, { recursive: true });
await mkdir(invoiceDir, { recursive: true });

function e(value = '') {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function clean(value = '', max = 3000) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, max);
}

// Lezen en schrijven via quotesfile.js: veilig bij gelijktijdig schrijven, en nooit een lege lijst bij een kapot bestand.
const readQuotes = readQuotesFile;
const writeQuotes = writeQuotesFile;

function transporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.transip.email',
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

async function notifyAdmin(quote, title, message) {
  try {
    const mailer = transporter();
    const from = process.env.MAIL_FROM || process.env.SMTP_USER;
    const to = process.env.MAIL_TO || 'bestellingen@pr3nt.nl';
    const adminUrl = `${baseUrl}/admin/quotes/${encodeURIComponent(quote.id)}`;
    await mailer.sendMail({
      from,
      to,
      replyTo: quote.email || from,
      subject: `${title} · ${quote.name || quote.id}`,
      html: `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#101820"><h1>${e(title)}</h1><p>${e(message)}</p><p><strong>Klant:</strong> ${e(quote.name || '-')}<br><strong>E-mail:</strong> ${e(quote.email || '-')}<br><strong>Aanvraag:</strong> ${e(quote.id)}</p><p><a href="${adminUrl}" style="display:inline-block;background:#101820;color:#fff;text-decoration:none;padding:12px 18px;border-radius:999px;font-weight:700">Open aanvraag</a></p></div>`,
    });
  } catch (error) {
    console.warn('Admin notificatie kon niet worden verzonden:', error.message);
  }
}

function findQuote(quotes, token) {
  return quotes.find((item) => !item.archivedAt && (item.portalToken ? item.portalToken === token : item.id === token));
}

export function registerPortalActionRoutes(app) {
  app.post('/portal/:token/account', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Account niet gevonden');
    const oldEmail = String(quote.email || '').toLowerCase();
    const updates = {
      name: clean(req.body.name, 200),
      email: clean(req.body.email, 200),
      phone: clean(req.body.phone, 80),
      billing: {
        name: clean(req.body.billingName, 200),
        company: clean(req.body.company, 200),
        vat: clean(req.body.vat, 80),
        address: clean(req.body.address, 240),
        postalCode: clean(req.body.postalCode, 40),
        city: clean(req.body.city, 120),
        country: clean(req.body.country, 120),
      },
    };
    quotes.forEach((item) => {
      if (!item.archivedAt && String(item.email || '').toLowerCase() === oldEmail) {
        item.name = updates.name;
        item.email = updates.email;
        item.phone = updates.phone;
        item.billing = updates.billing;
        item.updatedAt = new Date().toISOString();
      }
    });
    await writeQuotes(quotes);
    await notifyAdmin(quote, 'Accountgegevens bijgewerkt', 'De klant heeft account- of factureringsgegevens aangepast.');
    res.redirect(`/portal/${encodeURIComponent(req.params.token)}/account?saved=Gegevens%20opgeslagen`);
  });

  app.post('/portal/:token/message', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const message = clean(req.body.message, 2000);
    if (message) {
      quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
      quote.messages.push({ from: 'klant', text: message, createdAt: new Date().toISOString() });
      quote.updatedAt = new Date().toISOString();
      await writeQuotes(quotes);
      await notifyAdmin(quote, 'Nieuwe klantreactie', message);
    }
    res.redirect(`/portal/${encodeURIComponent(req.params.token)}?saved=Bericht%20verstuurd`);
  });

  app.post('/portal/:token/upload', upload.array('file', Number(process.env.MAX_FILES || 8)), async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const files = req.files || [];
    quote.files = Array.isArray(quote.files) ? quote.files : [];
    const description = clean(req.body.description, 1000);
    const material = clean(req.body.material, 80);
    const color = clean(req.body.color, 80);
    for (const file of files) {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '-');
      const storedSafeName = `${Date.now()}-${safeName}`;
      const storedName = `${quote.id}-${storedSafeName}`;
      await rename(file.path, path.join(uploadDir, storedName));
      quote.files.push({ originalName: clean(file.originalname, 200), storedName, url: `${baseUrl}/files/${quote.id}/${encodeURIComponent(storedSafeName)}`, uploadedBy: 'klant', description, material, color, createdAt: new Date().toISOString() });
    }
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    const text = `${files.length} extra bestand(en) geüpload.${description ? ` Toelichting: ${description}` : ''}${material ? ` Materiaal: ${material}.` : ''}${color ? ` Kleur: ${color}.` : ''}`;
    quote.messages.push({ from: 'klant', text, createdAt: new Date().toISOString() });
    await writeQuotes(quotes);
    await notifyAdmin(quote, 'Nieuwe upload van klant', text);
    res.redirect(`/portal/${encodeURIComponent(req.params.token)}?saved=Bestand%20geüpload`);
  });

  app.post('/portal/:token/shipping', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');

    quote.shipping = {
      name: clean(req.body.shippingName, 200),
      company: clean(req.body.shippingCompany, 200),
      address: clean(req.body.shippingAddress, 240),
      postalCode: clean(req.body.shippingPostalCode, 40),
      city: clean(req.body.shippingCity, 120),
      country: clean(req.body.shippingCountry, 120) || 'Nederland',
      updatedAt: new Date().toISOString(),
    };
    quote.updatedAt = new Date().toISOString();
    await writeQuotes(quotes);
    res.redirect(`/portal/${encodeURIComponent(req.params.token)}?saved=Verzendadres%20opgeslagen`);
  });

  app.post('/portal/:token/review', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const rating = clean(req.body.rating, 10);
    const review = clean(req.body.review, 1200);
    quote.review = { rating, review, createdAt: new Date().toISOString() };
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    quote.messages.push({ from: 'klant', text: `Review (${rating}/5): ${review || '-'}`, createdAt: new Date().toISOString() });
    await writeQuotes(quotes);
    await notifyAdmin(quote, 'Nieuwe review ontvangen', `Score: ${rating}/5. ${review}`);
    res.redirect(`/portal/${encodeURIComponent(req.params.token)}?saved=Review%20verstuurd`);
  });

  app.post('/portal/:token/reorder', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const now = new Date().toISOString();
    const newQuote = { ...quote, id: `quote-${Date.now()}-${randomUUID().slice(0, 8)}`, portalToken: randomUUID(), status: 'received', createdAt: now, updatedAt: now, originalQuoteId: quote.id, quoteLines: [], quoteAmount: '', acceptedAt: '', paidAt: '', quoteSentAt: '', paymentUrl: '', trackingCode: '', invoices: [], messages: [{ from: 'klant', text: `Herhaalbestelling aangevraagd op basis van ${quote.id}.`, createdAt: now }] };
    delete newQuote.archivedAt;
    delete newQuote.deleteAfter;
    quotes.unshift(newQuote);
    await writeQuotes(quotes);
    await notifyAdmin(newQuote, 'Herhaalbestelling aangevraagd', `Klant wil project ${quote.id} opnieuw laten printen.`);
    res.redirect(`/portal/${encodeURIComponent(newQuote.portalToken)}?saved=Herhaalbestelling%20aangemaakt`);
  });

  app.post('/portal/:token/selfservice-upload', upload.array('file', Number(process.env.MAX_FILES || 8)), async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Aanvraag niet gevonden');
    const files = req.files || [];
    quote.files = Array.isArray(quote.files) ? quote.files : [];
    const description = clean(req.body.description, 1000);
    const material = clean(req.body.material, 80);
    const color = clean(req.body.color, 80);
    const materialAdvice = clean(req.body.materialAdvice, 120);
    const uploaded = [];
    for (const file of files) {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '-');
      const storedSafeName = `${Date.now()}-${safeName}`;
      const storedName = `${quote.id}-${storedSafeName}`;
      await rename(file.path, path.join(uploadDir, storedName));
      uploaded.push({ originalName: clean(file.originalname, 200), storedName, url: `${baseUrl}/files/${quote.id}/${encodeURIComponent(storedSafeName)}`, uploadedBy: 'klant', description, material, color, materialAdvice, replaceExisting: true, createdAt: new Date().toISOString() });
    }
    quote.files = [...uploaded, ...quote.files];
    quote.messages = Array.isArray(quote.messages) ? quote.messages : [];
    const text = `${files.length} vervangend bestand(en) geüpload.${description ? ` Toelichting: ${description}` : ''}${material ? ` Materiaal: ${material}.` : ''}${color ? ` Kleur: ${color}.` : ''}${materialAdvice ? ` Advieskeuze: ${materialAdvice}.` : ''}`;
    quote.messages.push({ from: 'klant', text, createdAt: new Date().toISOString() });
    await writeQuotes(quotes);
    await notifyAdmin(quote, 'Klant heeft bestand vervangen', text);
    res.redirect(`/portal/${encodeURIComponent(req.params.token)}?saved=Bestand%20vervangen`);
  });

  app.get('/portal/:token/invoices/:fileName', async (req, res) => {
    const quotes = await readQuotes();
    const quote = findQuote(quotes, req.params.token);
    if (!quote) return res.status(404).send('Factuur niet gevonden');
    const fileName = req.params.fileName.replace(/[^a-zA-Z0-9._-]/g, '');
    const allowed = Array.isArray(quote.invoices) && quote.invoices.some((invoice) => String(invoice.url || '').endsWith(`/${fileName}`));
    if (!allowed) return res.status(404).send('Factuur niet gevonden');
    res.download(path.join(invoiceDir, fileName));
  });
}
