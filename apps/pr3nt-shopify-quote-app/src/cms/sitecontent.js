// Oude site-inhoud (JSON) en geüploade site-media van vóór het website-CMS. Alleen nog lezen;
// beheren doe je in het CMS op /admin/website (src/cms/), dat rechtstreeks met pr3nt.nl praat.
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromRoot, dataDir } from '../paths.js';
import { writeJsonFile } from '../data/jsonfile.js';

const contentPath = path.join(dataDir, 'site-content.json');
const mediaDir = fromRoot(process.env.SITE_MEDIA_DIR || 'uploads/site-media');
const seedPath = fileURLToPath(new URL('./site-content.seed.json', import.meta.url));

export function humanize(value) {
  return String(value).replace(/[-_]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (char) => char.toUpperCase());
}

export async function readStore() {
  try {
    const parsed = JSON.parse(await readFile(contentPath, 'utf8'));
    if (parsed?.pages) return parsed;
  } catch {}
  let seed = {};
  try { seed = JSON.parse(await readFile(seedPath, 'utf8')); } catch { seed = {}; }
  const now = new Date().toISOString();
  const pages = Object.fromEntries(Object.entries(seed).map(([key, value]) => [key, { published: value, draft: value, revision: 1, updatedAt: now }]));
  const store = { version: 1, updatedAt: now, pages };
  await mkdir(dataDir, { recursive: true });
  await writeJsonFile(contentPath, store);
  return store;
}

function publicPage(entry) {
  return { published: entry.published, revision: entry.revision, updatedAt: entry.updatedAt };
}

export function registerSiteContentRoutes(app) {
  app.get('/api/site-content', async (_req, res) => {
    const store = await readStore();
    res.json({ ok: true, pages: Object.fromEntries(Object.entries(store.pages).map(([key, entry]) => [key, publicPage(entry)])), updatedAt: store.updatedAt });
  });

  app.get('/api/site-content/:key', async (req, res) => {
    const store = await readStore();
    const entry = store.pages[req.params.key];
    if (!entry) return res.status(404).json({ ok: false, error: 'Pagina niet gevonden' });
    res.json({ ok: true, key: req.params.key, ...publicPage(entry) });
  });

  app.get('/site-media/:filename', async (req, res) => {
    const safe = path.basename(req.params.filename);
    if (!safe || safe !== req.params.filename) return res.status(404).end();
    res.sendFile(path.join(mediaDir, safe), { headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } }, (error) => { if (error && !res.headersSent) res.status(404).end(); });
  });
}
