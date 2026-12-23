// Bestanden van een order: welke versie geprint moet worden, eerdere versies, uploadtijd en alles-in-één-zip.
// De klant kan in het portaal een bestand vervangen ('Bestand vervangen') of een extra bestand toevoegen.
// Bij vervangen tellen alle eerdere bestanden als oude versie. Een nieuwere upload met dezelfde naam vervangt ook.
// De admin kan per bestand bijsturen met 'Wel printen' / 'Niet printen' (file.print = 'yes' | 'no').
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uploadDir = path.resolve(appRoot, process.env.UPLOAD_DIR || 'uploads/quotes');
const BATCH_MS = 2 * 60 * 1000;

export function allFiles(quote = {}) {
  if (Array.isArray(quote.files) && quote.files.length) return quote.files.filter((file) => file && file.url);
  if (quote.fileUrl) return [{ url: quote.fileUrl, originalName: quote.fileOriginalName || 'model.stl', storedName: quote.fileStoredName }];
  return [];
}

export function fileKey(file = {}) {
  return createHash('sha1').update(String(file.storedName || file.url || '')).digest('hex').slice(0, 12);
}

export function displayFileName(file = {}) {
  return String(file.originalName || file.safeOriginalName || file.storedName || 'Bestand');
}

function uploadedAt(file, quote) {
  const value = file.createdAt || quote.createdAt || '';
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

// 'bracket (2).stl', 'bracket_v3.stl' en 'Bracket-final.stl' zijn hetzelfde onderdeel.
export function baseName(name = '') {
  const lower = String(name).toLowerCase();
  const ext = path.extname(lower);
  return lower.slice(0, lower.length - ext.length)
    .replace(/^\d{10,}-/, '')
    .replace(/\(\d+\)/g, ' ')
    .replace(/[\s._-]+(v|versie|version|rev)[\s._-]?\d+\b/g, ' ')
    .replace(/[\s._-]+(final|definitief|nieuw|new|kopie|copy|aangepast|fixed)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim() + ext;
}

// Deelt de bestanden op in 'printen' (huidig) en 'eerdere versies'. Nieuwste eerst.
export function fileVersions(quote = {}) {
  const items = allFiles(quote).map((file, index) => ({ file, index, key: fileKey(file), name: displayFileName(file), at: uploadedAt(file, quote), base: baseName(displayFileName(file)) }));
  const replaces = items.filter((item) => item.file.replaceExisting);
  const lastReplace = replaces.length ? Math.max(...replaces.map((item) => item.at)) : 0;
  const cutoff = lastReplace ? Math.min(...replaces.filter((item) => item.at >= lastReplace - BATCH_MS).map((item) => item.at)) : 0;
  for (const item of items) {
    const newerSameName = items.some((other) => other !== item && other.base === item.base && (other.at > item.at || (other.at === item.at && other.index < item.index && other.file.replaceExisting)));
    const replaced = cutoff && item.at < cutoff;
    let old = Boolean(newerSameName || replaced);
    item.reason = newerSameName ? 'Nieuwere versie met dezelfde naam' : replaced ? 'Klant heeft het bestand vervangen' : '';
    if (item.file.print === 'no') { old = true; item.reason = 'Op niet printen gezet door Pr3nt'; }
    if (item.file.print === 'yes') { old = false; item.reason = ''; }
    item.current = !old;
  }
  const newest = (a, b) => b.at - a.at || a.index - b.index;
  const current = items.filter((item) => item.current).sort(newest);
  const history = items.filter((item) => !item.current).sort(newest);
  // Nooit een lege printlijst: dan geldt de nieuwste upload.
  if (!current.length && history.length && !history.some((item) => item.file.print === 'no')) current.push(history.shift());
  return { current, history, all: items };
}

export function findFile(quote, key) {
  return fileVersions(quote).all.find((item) => item.key === key) || null;
}

export function uploadTime(item) {
  if (!item.file.createdAt) return item.at ? `${formatTime(item.at)} · bij aanvraag` : 'Bij aanvraag';
  return formatTime(item.at);
}

function formatTime(ms) {
  return new Date(ms).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function uploaderText(file = {}) {
  if (file.uploadedBy === 'pr3nt') return 'van Pr3nt';
  if (file.uploadedBy === 'klant' || !file.uploadedBy) return 'van klant';
  return `van ${file.uploadedBy}`;
}

export function storedPath(file = {}) {
  let stored = file.storedName;
  if (!stored) {
    const match = String(file.url || '').match(/\/files\/([^/]+)\/([^/?#]+)/);
    if (match) stored = `${match[1].replace(/[^a-zA-Z0-9_-]/g, '')}-${decodeURIComponent(match[2]).replace(/[^a-zA-Z0-9._-]/g, '')}`;
  }
  if (!stored) return '';
  return path.join(uploadDir, path.basename(String(stored)));
}

export function safeDownloadName(name = 'bestand') {
  return String(name).replace(/[\r\n"\\/]/g, '-').replace(/[^\x20-\x7e]/g, '-').slice(0, 180) || 'bestand';
}

export async function sendStoredFile(res, item, { inline = false } = {}) {
  const file = storedPath(item.file);
  if (!file) return res.status(404).send('Bestand niet gevonden');
  // inline: alleen voor het 3D-voorbeeld in de browser, niet als download.
  if (inline) return res.type('application/octet-stream').sendFile(file, (error) => { if (error && !res.headersSent) res.status(404).send('Bestand niet gevonden'); });
  return res.download(file, safeDownloadName(item.name), (error) => { if (error && !res.headersSent) res.status(404).send('Bestand niet gevonden'); });
}

// ---------- Zip (zonder extra pakket) ----------

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  const d = new Date(date);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const day = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, day };
}

// entries: [{ name, data: Buffer, date }]
export function buildZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  const used = new Set();
  for (const entry of entries) {
    let name = entry.name;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) { const ext = path.extname(entry.name); name = `${entry.name.slice(0, entry.name.length - ext.length)} (${n})${ext}`; }
    used.add(name.toLowerCase());
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(entry.data);
    const store = deflated.length >= entry.data.length;
    const body = store ? entry.data : deflated;
    const crc = crc32(entry.data);
    const { time, day } = dosTime(entry.date || Date.now());
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(store ? 0 : 8, 8);
    head.writeUInt16LE(time, 10); head.writeUInt16LE(day, 12); head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18); head.writeUInt32LE(entry.data.length, 22); head.writeUInt16LE(nameBuf.length, 26); head.writeUInt16LE(0, 28);
    local.push(head, nameBuf, body);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(0x0800, 8); dir.writeUInt16LE(store ? 0 : 8, 10);
    dir.writeUInt16LE(time, 12); dir.writeUInt16LE(day, 14); dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(body.length, 20); dir.writeUInt32LE(entry.data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28); dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += head.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, end]);
}

export async function sendZip(res, items, zipName) {
  const entries = [];
  for (const item of items) {
    const file = storedPath(item.file);
    if (!file) continue;
    try { entries.push({ name: safeDownloadName(item.name), data: await readFile(file), date: item.at || Date.now() }); } catch { /* bestand ontbreekt op schijf */ }
  }
  if (!entries.length) return res.status(404).send('Geen bestanden gevonden om te downloaden.');
  const zip = buildZip(entries);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName(zipName)}"`);
  res.setHeader('Content-Length', zip.length);
  return res.end(zip);
}

// ---------- Weergave ----------
// Eén lijst voor producent en admin: eerst wat geprint moet worden, eerdere versies ingeklapt eronder.
// urlFor(item) geeft de downloadlink; zipUrl de alles-downloaden-link; toggleUrl (alleen admin) het formulier voor wel/niet printen.
export function filesBlock(quote, { e, urlFor, zipUrl = '', toggleUrl = '', preview = false } = {}) {
  const { current, history } = fileVersions(quote);
  const ext = (item) => (path.extname(item.name).slice(1, 5) || 'bestand').toUpperCase();
  const row = (item, old) => {
    const meta = [uploadTime(item), uploaderText(item.file)].join(' · ');
    const note = item.file.description ? `<span class="file-note">${e(item.file.description)}</span>` : '';
    const reason = old && item.reason ? `<span class="file-note">${e(item.reason)}</span>` : '';
    const view = preview && /\.(stl|obj)$/i.test(item.name) ? `<button class="btn btn-quiet" type="button" data-preview="${item.index}">Bekijken</button>` : '';
    const toggle = toggleUrl ? `<form method="post" action="${e(toggleUrl(item))}"><input type="hidden" name="print" value="${old ? 'yes' : 'no'}"><button class="btn btn-quiet" type="submit" title="${old ? 'Toch laten printen' : 'Niet meer laten printen'}">${old ? 'Wel printen' : 'Niet printen'}</button></form>` : '';
    return `<li class="file${old ? ' is-old' : ''}" data-file="${item.index}"><span class="file-ext">${e(ext(item))}</span><div class="file-main"><strong title="${e(item.name)}">${e(item.name)}</strong><small>${e(meta)}</small>${note}${reason}</div><div class="file-actions">${view}<a class="btn btn-quiet" href="${e(urlFor(item))}" download>Download</a>${toggle}</div></li>`;
  };
  const many = current.length > 1;
  const head = `<div class="files-head"><span class="small"><strong>${current.length === 1 ? '1 bestand' : `${current.length} bestanden`}</strong> om te printen${history.length ? ' · nieuwste versie' : ''}</span>${zipUrl && current.length ? `<a class="btn btn-sm ${many ? 'btn-dark' : 'btn-quiet'}" href="${e(zipUrl)}">${many ? 'Alles downloaden (.zip)' : 'Als .zip'}</a>` : ''}</div>`;
  const list = current.length ? `<ul class="files">${current.map((item) => row(item, false)).join('')}</ul>` : '<p class="muted small">Geen bestand om te printen. Kijk bij eerdere versies of overleg met Pr3nt.</p>';
  const older = history.length ? `<details class="file-history"><summary>Eerdere versies (${history.length})</summary><p class="muted small">Niet printen, tenzij de klant of Pr3nt daar om vraagt.</p><ul class="files">${history.map((item) => row(item, true)).join('')}</ul></details>` : '';
  return `${head}${list}${older}`;
}
