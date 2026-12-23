// Handtekening voor mailings aan producenten (Instellingen › Handtekening): tekst, afbeeldingen (zoals een logo)
// en vaste bijlagen die standaard bij elke mailing klaarstaan. Opslag: data/mail-signature.json + data/mail-signature/.
import { readFile, writeFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import { e } from './ui/layout.js';
import { adminOnly, renderAdmin, pageHead, notice } from './ui/adminshell.js';
import { adminContext } from './ui/orders.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', process.env.DATA_DIR || 'data');
const jsonFile = path.join(dataDir, 'mail-signature.json');
const filesDir = path.join(dataDir, 'mail-signature');
const maxFileMb = Math.max(10, Number(process.env.MAILING_MAX_FILE_MB || process.env.MAX_FILE_SIZE_MB || 50) || 50);
const imageTypes = /\.(png|jpe?g|gif|webp)$/i;

export async function readSignature() {
  try {
    const saved = JSON.parse(await readFile(jsonFile, 'utf8'));
    return { text: String(saved.text || ''), images: Array.isArray(saved.images) ? saved.images : [], files: Array.isArray(saved.files) ? saved.files : [] };
  } catch { return { text: '', images: [], files: [] }; }
}

async function writeSignature(signature) {
  await mkdir(dataDir, { recursive: true });
  const temp = `${jsonFile}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(signature, null, 2));
  await rename(temp, jsonFile);
}

export const hasSignature = (signature) => Boolean(signature.text.trim() || signature.images.length);
const filePath = (stored) => path.join(filesDir, path.basename(String(stored || '')));
const imageUrl = (stored) => `/admin/instellingen/handtekening/bestand/${encodeURIComponent(stored)}`;
const width = (value) => Math.max(40, Math.min(600, Number(value) || 160));

function textHtml(text = '') {
  const linkify = (value) => value.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1">$1</a>');
  return String(text || '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/).filter(Boolean)
    .map((block) => `<p style="margin:0 0 12px">${linkify(e(block)).replace(/\n/g, '<br>')}</p>`).join('');
}

// HTML van de handtekening. Voor de mail verwijzen afbeeldingen naar bijlagen (cid:), op het scherm naar de beheerroute.
export function signatureHtml(signature, { forMail = false } = {}) {
  if (!hasSignature(signature)) return '';
  const images = signature.images.map((image, index) => `<img src="${forMail ? `cid:handtekening-${index}@pr3nt` : imageUrl(image.stored)}" alt="${e(image.name)}" width="${width(image.width)}" style="display:block;width:${width(image.width)}px;max-width:100%;height:auto;margin:6px 0">`).join('');
  return `${textHtml(signature.text)}${images}`;
}

// Alles wat de mailing nodig heeft: html, platte tekst, inline afbeeldingen en de vaste bijlagen (met grootte).
export async function signatureForMail() {
  const signature = await readSignature();
  const inline = signature.images.map((image, index) => ({ filename: image.name, path: filePath(image.stored), cid: `handtekening-${index}@pr3nt` }));
  const files = [];
  for (const file of signature.files) {
    try { files.push({ stored: file.stored, name: file.name, path: filePath(file.stored), size: (await stat(filePath(file.stored))).size }); } catch { /* bestand weg */ }
  }
  return { signature, html: signatureHtml(signature, { forMail: true }), text: signature.text.trim(), inline, files };
}

const upload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, cb) => { try { await mkdir(filesDir, { recursive: true }); cb(null, filesDir); } catch (error) { cb(error); } },
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${String(file.originalname || 'bestand').replace(/[^\w.\- ]+/g, '_').slice(-80)}`),
  }),
  limits: { fileSize: maxFileMb * 1024 * 1024, files: 10 },
});

function page({ user, context, signature, flash = '', warn = '' }) {
  const images = signature.images.map((image) => `<li class="request"><img src="${imageUrl(image.stored)}" alt="" style="width:56px;height:auto;border-radius:4px"><span><strong>${e(image.name)}</strong></span><label class="field" style="max-width:110px"><span>Breedte (px)</span><input class="form-control" name="width_${e(image.stored)}" value="${width(image.width)}" inputmode="numeric"></label><label class="check"><input type="checkbox" name="dropImage" value="${e(image.stored)}"><span><small>weghalen</small></span></label></li>`).join('');
  const files = signature.files.map((file) => `<li class="request"><span><strong>${e(file.name)}</strong></span><label class="check"><input type="checkbox" name="dropFile" value="${e(file.stored)}"><span><small>weghalen</small></span></label></li>`).join('');
  const form = `<form method="post" action="/admin/instellingen/handtekening" enctype="multipart/form-data" class="grid-2 sig-form">
<section class="panel"><div class="panel-head"><h2>Handtekening</h2></div><div class="panel-body">
<label class="field"><span>Tekst</span><textarea class="form-control" name="text" rows="8" maxlength="4000" placeholder="Met creatieve groet,&#10;Jan-Paul van der Zouwen&#10;Pr3nt.nl · 06 ...">${e(signature.text)}</textarea></label>
<label class="field"><span>Afbeeldingen, zoals een logo</span><input class="form-control" type="file" name="images" accept="image/png,image/jpeg,image/gif,image/webp" multiple></label>
${images ? `<ul class="request-list">${images}</ul>` : ''}
<label class="field"><span>Vaste bijlagen <small>(staan bij elke mailing klaar, per mailing uit te zetten)</small></span><input class="form-control" type="file" name="files" multiple></label>
${files ? `<ul class="request-list">${files}</ul>` : ''}
<div class="btn-row"><button class="btn btn-dark" type="submit">Opslaan</button><a class="btn btn-quiet" href="/admin/producenten/mailing">Naar mailing</a></div>
</div></section>
<section class="panel"><div class="panel-head"><h2>Voorbeeld</h2></div><div class="panel-body"><div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${signatureHtml(signature) || '<p class="muted">Nog geen handtekening.</p>'}</div></div></section>
</form>`;
  const body = `${warn ? notice(warn, 'warn') : flash ? notice(flash) : ''}${pageHead({ title: 'Handtekening mailing' })}${form}`;
  return renderAdmin({ title: 'Handtekening', user, active: 'options', context, body });
}

export function registerMailSignatureRoutes(app) {
  const admin = adminOnly();

  app.get('/admin/instellingen/handtekening', admin, async (req, res) => {
    const [context, signature] = await Promise.all([adminContext(req.internalUser), readSignature()]);
    res.send(page({ user: req.internalUser, context, signature, flash: req.query.saved ? 'Handtekening opgeslagen.' : '' }));
  });

  app.get('/admin/instellingen/handtekening/bestand/:file', admin, async (req, res) => {
    const full = filePath(req.params.file);
    try { await stat(full); } catch { return res.status(404).send('Niet gevonden'); }
    return res.sendFile(full);
  });

  app.post('/admin/instellingen/handtekening', admin, (req, res, next) => {
    upload.fields([{ name: 'images', maxCount: 5 }, { name: 'files', maxCount: 5 }])(req, res, (error) => { req.uploadError = error; next(); });
  }, async (req, res) => {
    const body = req.body || {};
    const signature = await readSignature();
    if (req.uploadError) {
      const context = await adminContext(req.internalUser);
      return res.send(page({ user: req.internalUser, context, signature, warn: req.uploadError.code === 'LIMIT_FILE_SIZE' ? `Een bestand is groter dan ${maxFileMb} MB.` : 'Uploaden lukte niet.' }));
    }
    const drop = (list, key) => {
      const gone = new Set([].concat(body[key] || []).map((value) => path.basename(String(value))));
      return list.filter((item) => { if (gone.has(item.stored)) { rm(filePath(item.stored), { force: true }).catch(() => {}); return false; } return true; });
    };
    signature.text = String(body.text || '').slice(0, 4000);
    signature.images = drop(signature.images, 'dropImage').map((image) => ({ ...image, width: width(body[`width_${image.stored}`] ?? image.width) }));
    signature.files = drop(signature.files, 'dropFile');
    for (const file of req.files?.images || []) {
      if (!imageTypes.test(file.originalname || '')) { await rm(file.path, { force: true }); continue; }
      signature.images.push({ stored: path.basename(file.path), name: file.originalname, width: 160 });
    }
    for (const file of req.files?.files || []) signature.files.push({ stored: path.basename(file.path), name: file.originalname });
    await writeSignature(signature);
    return res.redirect('/admin/instellingen/handtekening?saved=1');
  });
}
