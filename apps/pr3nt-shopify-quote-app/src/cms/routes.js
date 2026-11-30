// Routes van het website-CMS op /admin/website. Elke actie gaat via de JSON-API van pr3nt.nl (client.js).
import multer from 'multer';
import { adminOnly } from '../ui/adminshell.js';
import { get, post, put, del, raw } from './client.js';
import { BASE, url, cmsError } from './ui.js';
import * as v from './views.js';
import { readQuotes } from '../admin.js';
import { readSyncState, stopReminders, reminderAfter } from '../webshopsync.js';
import { readSettings } from '../myparcel.js';
import { inviteProducer, sendInviteMail, companyFromApplication, findAccountByEmail, sendPasswordReset } from '../producerinvite.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 30 } });

// Meldingen na een actie (via ?ok=), zodat er geen vrije tekst in de adresbalk staat.
const FLASH = {
  opgeslagen: 'Opgeslagen.',
  concept: 'Concept opgeslagen. Bekijk het voorbeeld voordat je publiceert.',
  live: 'Opgeslagen en live op pr3nt.nl.',
  offline: 'Pagina is offline gehaald. Bij een vaste pagina staat nu weer de oorspronkelijke versie online.',
  verwijderd: 'Verwijderd.',
  gekopieerd: 'Kopie gemaakt. Je bewerkt nu de kopie.',
  teruggezet: 'Versie teruggezet.',
  geupload: 'Foto’s geüpload.',
  gescand: 'Scan klaar.',
  toegevoegd: 'Toegevoegd.',
  bijgewerkt: 'Bijgewerkt.',
  herprijsd: 'Verkoopprijzen opnieuw berekend.',
  mail: 'Mail verstuurd.',
  uitgenodigd: 'Goedgekeurd. De producent krijgt een mail om een wachtwoord te kiezen voor app.pr3nt.nl.',
  appreset: 'Mail verstuurd met een link om een nieuw wachtwoord te kiezen op app.pr3nt.nl.',
  appreset_mislukt: 'De wachtwoordmail kon niet worden verstuurd. Heeft dit account een e-mailadres, en werkt SMTP?',
  uitnodiging: 'Uitnodiging voor app.pr3nt.nl verstuurd.',
  uitnodiging_mislukt: 'Het account is aangemaakt, maar de mail kon niet worden verstuurd. Check de SMTP-instellingen of stuur de uitnodiging opnieuw.',
  testmail: 'Testmail verstuurd. Kijk in je inbox.',
  verstuurd: 'De mail wordt nu verstuurd. Je kunt deze pagina gerust sluiten.',
  gestopt: 'Versturen gestopt.',
  doorgaan: 'Versturen gaat verder.',
  herinnering: 'Herinneringen voor deze order gestopt.',
};
const flashOf = (req) => FLASH[req.query.ok] || '';
const go = (res, path, ok) => res.redirect(303, url(`${path}${ok ? `${path.includes('?') ? '&' : '?'}ok=${ok}` : ''}`));

const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const str = (x) => (x == null ? '' : String(x));
const on = (x) => x === '1' || x === 'on' || x === 'true' || x === true;
const lines = (x) => str(x).split('\n').map((l) => l.trim()).filter(Boolean);
const num = (x) => { const n = Number(str(x).replace(',', '.')); return str(x).trim() && Number.isFinite(n) ? n : null; };
const enc = encodeURIComponent;
const seoOf = (b) => ({ title: str(b.seo_title), description: str(b.seo_description), keyword: str(b.seo_keyword), image: str(b.seo_image), canonical: str(b.seo_canonical), noindex: on(b.seo_noindex) });

/** Vangt fouten van de website af en toont ze netjes in het beheer. */
const wrap = (active, fn) => async (req, res) => {
  try { await fn(req, res); } catch (error) {
    if (!res.headersSent) res.status(error.status === 404 ? 404 : error.status >= 500 ? 502 : 200).send(cmsError(req.internalUser, active, error));
  }
};

let metaCache = { at: 0, data: null };
async function meta(fresh = false) {
  if (fresh || !metaCache.data || Date.now() - metaCache.at > 30_000) metaCache = { at: Date.now(), data: await get('meta') };
  return metaCache.data;
}
const forget = () => { metaCache.at = 0; };

// ---------- Formulieren omzetten naar API-gegevens ----------

function pageFromBody(b) {
  let blocks = [];
  try { blocks = JSON.parse(str(b.blocks) || '[]'); } catch { blocks = []; }
  return { title: str(b.title).trim(), slug: str(b.slug).trim(), intro: str(b.intro), breadcrumbs: on(b.breadcrumbs), blocks: Array.isArray(blocks) ? blocks : [] };
}

function articleFromBody(b) {
  const qs = arr(b.faq_q), as = arr(b.faq_a);
  return {
    title: str(b.title).trim(), slug: str(b.slug).trim(), description: str(b.description).trim(), body: str(b.body), category: str(b.category),
    published: str(b.published), draft: on(b.draft), featured: on(b.featured),
    faq: qs.map((q, i) => ({ q: str(q).trim(), a: str(as[i]).trim() })).filter((f) => f.q && f.a),
  };
}

const PS_KEYS = ['nozzle', 'bed', 'speed', 'fan', 'enclosure', 'drying', 'plate'];
function productFromBody(b) {
  const ps = Object.fromEntries(PS_KEYS.map((k) => [k, str(b[`ps_${k}`]).trim()]).filter(([, x]) => x));
  const tips = lines(b.ps_tips);
  if (tips.length) ps.tips = tips;
  return {
    name: str(b.name).trim(), brand: str(b.brand).trim(), sku: str(b.sku).trim(), category_id: str(b.category_id) || null,
    material: str(b.material), weight: str(b.weight), diameter: str(b.diameter), sort: str(b.sort), slug: str(b.slug).trim(),
    purchase_price: str(b.purchase_price), price: str(b.price), summary: str(b.summary), description: str(b.description),
    highlights: lines(b.highlights), colors: lines(b.colors), colors_out: arr(b.colors_out).map(str),
    in_stock: on(b.in_stock) ? 1 : 0, featured: on(b.featured) ? 1 : 0, print_profile: str(b.print_profile), print_settings: ps,
  };
}

const EMPTY_PRODUCT = { name: '', brand: '', sku: '', category_id: '', material: 'PLA', weight: '1 kg', diameter: '1,75 mm', sort: 0, slug: '', price: '', purchase_price: '', summary: '', description: '', highlights: [], colors: [], colors_out: [], in_stock: 1, featured: 0, print_profile: '', print_settings: {}, images: [] };

const SETTING_KEY = { bedrijf: 'site', menu: 'menu', homepage: 'usecases', faq: 'faq', inspiratie: 'inspiratie', prijzen: 'pricing' };

// Link uit het menu-formulier: eigen domein wordt een pad (/prijzen), "prijzen" krijgt een / ervoor.
function linkOf(x) {
  let h = str(x).trim();
  if (!h) return '';
  h = h.replace(/^(https?:\/\/)?(www\.)?pr3nt\.nl(?=\/|$)/i, '') || '/';
  if (/^www\./i.test(h)) h = `https://${h}`;
  if (!/^(\/|https?:|mailto:|tel:)/i.test(h)) h = `/${h}`;
  return h.replace(/^http:\/\//i, 'https://');
}

function settingFromBody(tab, b, current) {
  if (tab === 'bedrijf') {
    return {
      name: str(b.name).trim(), kvk: str(b.kvk).trim(), tagline: str(b.tagline).trim(), email: str(b.email).trim(), phone: str(b.phone).trim(),
      address: { ...(current.address || {}), street: str(b.street).trim(), postalCode: str(b.postalCode).trim().toUpperCase(), city: str(b.city).trim() },
      showAddress: on(b.showAddress), printer: str(b.printer).trim(), maxUploadMb: num(b.maxUploadMb) ?? current.maxUploadMb,
      social: { ...(current.social || {}), instagram: str(b.instagram).trim(), tiktok: str(b.tiktok).trim(), youtube: str(b.youtube).trim() },
    };
  }
  if (tab === 'menu') {
    const links = (name) => { const hrefs = arr(b[`${name}_href`]); return arr(b[`${name}_label`]).map((label, i) => ({ label: str(label).trim(), href: linkOf(hrefs[i]) })).filter((l) => l.label || l.href); };
    return { header: links('h'), footerText: str(b.footerText).trim(), footer: [0, 1].map((i) => ({ title: str(b[`f${i}_title`]).trim(), links: links(`f${i}`) })) };
  }
  if (tab === 'homepage') {
    return [0, 1, 2, 3].map((i) => ({ title: str(b[`u${i}_title`]).trim(), text: str(b[`u${i}_text`]).trim(), image: str(b[`u${i}_image`]).trim().replace(/^\/media\//, ''), alt: str(b[`u${i}_alt`]).trim(), href: str(b[`u${i}_href`]).trim() })).filter((c) => c.title);
  }
  if (tab === 'faq') {
    const as = arr(b.a);
    return arr(b.q).map((q, i) => ({ q: str(q).trim(), a: str(as[i]).trim() })).filter((f) => f.q && f.a);
  }
  if (tab === 'inspiratie') {
    const f = (k) => arr(b[k]);
    return f('i_title').map((title, i) => ({ title: str(title).trim(), slug: str(f('i_slug')[i]).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, ''), emoji: str(f('i_emoji')[i]).trim(), material: str(f('i_material')[i]).trim(), description: str(f('i_description')[i]).trim(), ideas: lines(f('i_ideas')[i]) }))
      .filter((d) => d.title).map((d) => ({ ...d, slug: d.slug || d.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }));
  }
  if (tab === 'prijzen') {
    const out = {};
    for (const k of ['startup', 'packaging', 'shipping', 'perGram', 'perHour', 'rush', 'platformFeePercent']) out[k] = num(b[k]) ?? current[k];
    out.platformFeeUitleg = str(b.platformFeeUitleg).trim();
    const colors = lines(b.colors).map((l) => { const m = l.match(/^(.*?)\s*(#[0-9a-f]{3,8})$/i); return m ? { name: m[1].trim(), hex: m[2].toLowerCase() } : null; }).filter((c) => c?.name);
    if (colors.length) out.colors = colors;
    return out;
  }
  return null;
}

// ---------- Routes ----------

export function registerCmsRoutes(app) {
  const admin = adminOnly();
  const r = (method, path, active, ...handlers) => app[method](`${BASE}${path}`, admin, ...handlers.slice(0, -1), wrap(active, handlers.at(-1)));
  const user = (req) => req.internalUser;

  // Statistieken: bezoekers van pr3nt.nl (zonder cookies) naast de offertes uit app.pr3nt.nl
  r('get', '/statistieken', 'cms-stats', async (req, res) => {
    const days = [7, 30, 90, 365].includes(Number(req.query.dagen)) ? Number(req.query.dagen) : 30;
    const [stats, all] = await Promise.all([get(`stats?dagen=${days}`), readQuotes()]);
    const from = new Date(`${stats.from}T00:00:00+02:00`).getTime();
    const inPeriod = (v) => v && new Date(v).getTime() >= from;
    const live = all.filter((q) => !q.archivedAt);
    const sent = live.filter((q) => inPeriod(q.quoteSentAt));
    const hours = sent.map((q) => (new Date(q.quoteSentAt) - new Date(q.createdAt)) / 36e5).filter((h) => h >= 0).sort((a, b) => a - b);
    const quotes = { sent: sent.length, paid: live.filter((q) => inPeriod(q.paidAt)).length, medianHours: hours.length ? hours[Math.floor(hours.length / 2)] : null };
    res.send(v.statsView({ user: user(req), stats, quotes, days }));
  });

  // ----- Nieuwsbrief -----
  const mailingData = () => get('mailing');
  const campaignBody = (b) => ({ subject: str(b.subject), preheader: str(b.preheader), body: str(b.body), button_label: str(b.button_label), button_url: linkOf(b.button_url) });
  const campaignPage = async (req, res, id, extra = {}) => {
    const [data, list] = await Promise.all([id ? get(`mailing/campaigns/${id}`) : Promise.resolve({ campaign: null, failedList: [] }), mailingData()]);
    const testTo = str(req.query.aan) || req.internalUser?.email || (await get('settings/site').catch(() => ({ value: {} }))).value.email || '';
    res.send(v.campaignView({ user: user(req), campaign: extra.campaign ?? data.campaign, failedList: data.failedList, counts: { ...list.counts, perMinute: list.perMinute }, mail: list.mail, testTo, flash: flashOf(req), ...extra }));
  };
  r('get', '/nieuwsbrief', 'cms-mail', async (req, res) => res.send(v.mailingView({ user: user(req), data: await mailingData(), flash: flashOf(req) })));
  r('get', '/nieuwsbrief/nieuw', 'cms-mail', (req, res) => campaignPage(req, res, null));
  r('post', '/nieuwsbrief/nieuw', 'cms-mail', async (req, res) => {
    try { const { campaign } = await post('mailing/campaigns', campaignBody(req.body)); go(res, `/nieuwsbrief/${campaign.id}`, 'opgeslagen'); } catch (error) {
      await campaignPage(req, res, null, { campaign: { ...campaignBody(req.body), status: 'concept' }, error: error.message });
    }
  });
  r('get', '/nieuwsbrief/:id(\\d+)', 'cms-mail', (req, res) => campaignPage(req, res, req.params.id));
  r('post', '/nieuwsbrief/:id(\\d+)', 'cms-mail', async (req, res) => {
    const id = req.params.id;
    const action = str(req.body.action);
    try {
      if (action === 'opslaan') { await put(`mailing/campaigns/${id}`, campaignBody(req.body)); return go(res, `/nieuwsbrief/${id}`, 'opgeslagen'); }
      if (action === 'test') { const to = str(req.body.to).trim(); await post(`mailing/campaigns/${id}/test`, { to }); return go(res, `/nieuwsbrief/${id}?aan=${enc(to)}`, 'testmail'); }
      if (action === 'versturen') { await post(`mailing/campaigns/${id}/versturen`); return go(res, `/nieuwsbrief/${id}`, 'verstuurd'); }
      if (action === 'stoppen') { await post(`mailing/campaigns/${id}/stoppen`); return go(res, `/nieuwsbrief/${id}`, 'gestopt'); }
      if (action === 'doorgaan' || action === 'opnieuw') { await post(`mailing/campaigns/${id}/doorgaan`, { retry: action === 'opnieuw' }); return go(res, `/nieuwsbrief/${id}`, 'doorgaan'); }
      if (action === 'kopie') { const { campaign } = await post(`mailing/campaigns/${id}/kopie`); return go(res, `/nieuwsbrief/${campaign.id}`, 'gekopieerd'); }
      if (action === 'verwijderen') { await del(`mailing/campaigns/${id}`); return go(res, '/nieuwsbrief', 'verwijderd'); }
      go(res, `/nieuwsbrief/${id}`);
    } catch (error) {
      const keep = action === 'opslaan' ? { campaign: { ...(await get(`mailing/campaigns/${id}`)).campaign, ...campaignBody(req.body) } } : {};
      await campaignPage(req, res, id, { ...keep, error: error.message });
    }
  });
  const subscribersPage = async (req, res, extra = {}) => {
    const q = { q: str(req.query.q), status: str(req.query.status) };
    const [found, data] = await Promise.all([get(`mailing/subscribers?q=${enc(q.q)}&status=${enc(q.status)}&limit=200`), mailingData()]);
    res.send(v.subscribersView({ user: user(req), list: found.subscribers, total: found.total, counts: data.counts, sources: data.sources, query: q, flash: flashOf(req), ...extra }));
  };
  r('get', '/nieuwsbrief/ontvangers', 'cms-mail', (req, res) => subscribersPage(req, res));
  r('get', '/nieuwsbrief/ontvangers.csv', 'cms-mail', async (req, res) => {
    const { subscribers } = await get('mailing/subscribers?limit=100000');
    const cell = (x) => `"${String(x ?? '').replace(/"/g, '""').replace(/^[=+\-@]/, "'$&")}"`;
    const csv = ['email;naam;bron;status;aangemeld_op;afgemeld_op', ...subscribers.map((s) => [s.email, s.name, s.source, s.status, s.created_at, s.unsubscribed_at || ''].map(cell).join(';'))].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="nieuwsbrief-ontvangers.csv"');
    res.send(`\ufeff${csv}`);
  });
  r('post', '/nieuwsbrief/ontvangers', 'cms-mail', async (req, res) => {
    const b = req.body;
    const action = str(b.action);
    try {
      if (action === 'toevoegen') { await post('mailing/subscribers', { email: str(b.email).trim(), name: str(b.name).trim(), source: 'handmatig' }); return go(res, '/nieuwsbrief/ontvangers', 'toegevoegd'); }
      if (action === 'afmelden' || action === 'aanmelden') { await put(`mailing/subscribers/${enc(str(b.id))}`, { status: action === 'afmelden' ? 'afgemeld' : 'actief' }); return go(res, '/nieuwsbrief/ontvangers', 'bijgewerkt'); }
      if (action === 'verwijderen') { await del(`mailing/subscribers/${enc(str(b.id))}`); return go(res, '/nieuwsbrief/ontvangers', 'verwijderd'); }
      go(res, '/nieuwsbrief/ontvangers');
    } catch (error) { await subscribersPage(req, res, { error: error.message }); }
  });

  // Overzicht
  r('get', '', 'cms', async (req, res) => res.send(v.overviewView({ user: user(req), data: await get('overview'), flash: flashOf(req) })));

  // ----- Pagina's -----
  r('get', '/paginas', 'cms-pages', async (req, res) => {
    const { pages, fixed } = await get('pages');
    res.send(v.pagesView({ user: user(req), pages, fixed, flash: flashOf(req) }));
  });
  // Vaste pagina met de blokkenbouwer bewerken (eerste keer: bestaande secties worden blokken)
  r('post', '/paginas/vast', 'cms-pages', async (req, res) => {
    const { page } = await post('pages/fixed', { path: str(req.body.path) });
    go(res, `/paginas/${page.id}`);
  });

  r('get', '/paginas/nieuw', 'cms-pages', async (req, res) => {
    res.send(v.pageEditView({ user: user(req), page: { data: { title: '', slug: '', intro: '', breadcrumbs: true, blocks: [{ type: 'hero', title: '', text: '' }, { type: 'text', markdown: '' }] }, seo: null }, meta: await meta() }));
  });
  r('post', '/paginas/nieuw', 'cms-pages', async (req, res) => {
    const data = pageFromBody(req.body);
    const publish = req.body.action === 'publiceren';
    try {
      const { page } = await post('pages', { ...data, publish, seo: seoOf(req.body) });
      go(res, `/paginas/${page.id}`, publish ? 'live' : 'concept');
    } catch (error) {
      res.send(v.pageEditView({ user: user(req), page: { data, seo: seoOf(req.body) }, meta: await meta(), error: error.message }));
    }
  });

  r('get', '/paginas/:id(\\d+)', 'cms-pages', async (req, res) => {
    const [{ page, revisions, sections }, m] = await Promise.all([get(`pages/${req.params.id}`), meta()]);
    res.send(v.pageEditView({ user: user(req), page, meta: m, revisions, sections, flash: flashOf(req) }));
  });
  r('post', '/paginas/:id(\\d+)', 'cms-pages', async (req, res) => {
    const id = req.params.id;
    const action = str(req.body.action);
    if (action === 'dupliceren') { const { page } = await post(`pages/${id}/duplicate`); return go(res, `/paginas/${page.id}`, 'gekopieerd'); }
    if (action === 'offline') { await post(`pages/${id}/unpublish`); return go(res, `/paginas/${id}`, 'offline'); }
    if (action === 'verwijderen') { await del(`pages/${id}`); return go(res, '/paginas', 'verwijderd'); }
    if (action === 'opnieuw') {
      // Blokkenversie van een vaste pagina weggooien en opnieuw beginnen vanaf de huidige secties
      const { page } = await get(`pages/${id}`);
      await del(`pages/${id}`);
      const { page: fresh } = await post('pages/fixed', { path: page.fixed });
      return go(res, `/paginas/${fresh.id}`, 'bijgewerkt');
    }
    const data = pageFromBody(req.body);
    const publish = action === 'publiceren';
    try {
      await put(`pages/${id}`, { ...data, publish, seo: seoOf(req.body) });
      go(res, `/paginas/${id}`, publish ? 'live' : 'concept');
    } catch (error) {
      const [{ page, revisions, sections }, m] = await Promise.all([get(`pages/${id}`), meta()]);
      res.send(v.pageEditView({ user: user(req), page: { ...page, data: { ...page.data, ...data }, seo: seoOf(req.body) }, meta: m, revisions, sections, error: error.message }));
    }
  });

  // ----- Kennisbank -----
  r('get', '/kennisbank', 'cms-articles', async (req, res) => {
    const { articles, categories } = await get('articles');
    res.send(v.articlesView({ user: user(req), articles, categories, flash: flashOf(req), q: str(req.query.q), cat: str(req.query.categorie) }));
  });
  r('get', '/kennisbank/nieuw', 'cms-articles', async (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    res.send(v.articleEditView({ user: user(req), article: { title: '', slug: '', description: '', body: '', category: 'beginnen', published: today, draft: 1, featured: 0, faq: [], seo: null }, meta: await meta() }));
  });
  r('post', '/kennisbank/nieuw', 'cms-articles', async (req, res) => {
    const a = articleFromBody(req.body);
    try {
      const { article } = await post('articles', { ...a, seo: seoOf(req.body) });
      go(res, `/kennisbank/${enc(article.slug)}`, article.draft ? 'concept' : 'live');
    } catch (error) {
      res.send(v.articleEditView({ user: user(req), article: { ...a, seo: seoOf(req.body) }, meta: await meta(), error: error.message }));
    }
  });
  r('get', '/kennisbank/:slug', 'cms-articles', async (req, res) => {
    const [{ article, revisions }, m] = await Promise.all([get(`articles/${enc(req.params.slug)}`), meta()]);
    res.send(v.articleEditView({ user: user(req), article, meta: m, revisions, flash: flashOf(req) }));
  });
  r('post', '/kennisbank/:slug', 'cms-articles', async (req, res) => {
    const slug = req.params.slug;
    if (req.body.action === 'verwijderen') { await del(`articles/${enc(slug)}`); return go(res, '/kennisbank', 'verwijderd'); }
    const a = articleFromBody(req.body);
    try {
      const { article } = await put(`articles/${enc(slug)}`, { ...a, seo: seoOf(req.body) });
      go(res, `/kennisbank/${enc(article.slug)}`, article.draft ? 'concept' : 'live');
    } catch (error) {
      const [{ article, revisions }, m] = await Promise.all([get(`articles/${enc(slug)}`), meta()]);
      res.send(v.articleEditView({ user: user(req), article: { ...article, ...a, slug: a.slug || slug, seo: seoOf(req.body) }, meta: m, revisions, error: error.message }));
    }
  });

  // ----- Webshop -----
  r('get', '/producten', 'cms-shop', async (req, res) => {
    const { products, categories, shop } = await get('products');
    res.send(v.productsView({ user: user(req), products, categories, shop, query: { q: str(req.query.q), cat: str(req.query.cat), voorraad: str(req.query.voorraad) }, flash: flashOf(req) }));
  });
  r('post', '/producten/herprijzen', 'cms-shop', async (_req, res) => { await post('products/reprice'); go(res, '/producten', 'herprijsd'); });
  r('post', '/producten/bulk', 'cms-shop', async (req, res) => {
    const [action, value = ''] = str(req.body.bulk).split(':');
    const ids = arr(req.body.ids);
    if (action && ids.length) await post('products/bulk', { ids, action, value });
    go(res, '/producten', action && ids.length ? (action === 'delete' ? 'verwijderd' : 'bijgewerkt') : '');
  });

  r('get', '/producten/categorieen', 'cms-shop', async (req, res) => res.send(v.categoriesView({ user: user(req), categories: (await get('categories')).categories, flash: flashOf(req) })));
  r('post', '/producten/categorieen', 'cms-shop', async (req, res) => {
    const b = req.body;
    const data = { name: str(b.name), slug: str(b.slug), description: str(b.description), sort: str(b.sort) };
    try {
      if (b.action === 'nieuw') await post('categories', data);
      else if (b.action === 'verwijderen') await del(`categories/${enc(str(b.id))}`);
      else await put(`categories/${enc(str(b.id))}`, data);
      forget();
      go(res, '/producten/categorieen', b.action === 'nieuw' ? 'toegevoegd' : b.action === 'verwijderen' ? 'verwijderd' : 'opgeslagen');
    } catch (error) {
      res.send(v.categoriesView({ user: user(req), categories: (await get('categories')).categories, error: error.message }));
    }
  });

  r('get', '/producten/instellingen', 'cms-shop', async (req, res) => res.send(v.shopSettingsView({ user: user(req), shop: (await get('settings/shop')).value, flash: flashOf(req) })));
  r('post', '/producten/instellingen', 'cms-shop', async (req, res) => {
    const b = req.body;
    const value = { marginPercent: num(b.marginPercent) ?? 0, shipping: num(b.shipping) ?? 0, freeShippingFrom: num(b.freeShippingFrom) ?? 0, pickup: on(b.pickup), deliveryText: str(b.deliveryText).trim(), returnsText: str(b.returnsText).trim() };
    try { await put('settings/shop', { value }); forget(); go(res, '/producten/instellingen', 'opgeslagen'); } catch (error) {
      res.send(v.shopSettingsView({ user: user(req), shop: { ...(await get('settings/shop')).value, ...value }, error: error.message }));
    }
  });

  r('get', '/producten/nieuw', 'cms-shop', async (req, res) => res.send(v.productEditView({ user: user(req), product: { ...EMPTY_PRODUCT }, meta: await meta() })));
  r('post', '/producten/nieuw', 'cms-shop', async (req, res) => {
    const p = productFromBody(req.body);
    try { const { product } = await post('products', p); go(res, `/producten/${product.id}`, 'opgeslagen'); } catch (error) {
      res.send(v.productEditView({ user: user(req), product: { ...EMPTY_PRODUCT, ...p }, meta: await meta(), error: error.message }));
    }
  });
  r('get', '/producten/:id(\\d+)', 'cms-shop', async (req, res) => {
    const [{ product }, m] = await Promise.all([get(`products/${req.params.id}`), meta()]);
    res.send(v.productEditView({ user: user(req), product, meta: m, flash: flashOf(req) }));
  });
  r('post', '/producten/:id(\\d+)', 'cms-shop', async (req, res) => {
    const id = req.params.id;
    const action = str(req.body.action);
    if (action === 'dupliceren') { const { product } = await post(`products/${id}/duplicate`); return go(res, `/producten/${product.id}`, 'gekopieerd'); }
    if (action === 'verwijderen') { await del(`products/${id}`); return go(res, '/producten', 'verwijderd'); }
    const { product: cur } = await get(`products/${id}`);
    const p = productFromBody(req.body);
    let images = cur.images;
    if (action.startsWith('foto-eerst:')) { const src = action.slice(11); images = [src, ...images.filter((x) => x !== src)]; }
    if (action.startsWith('foto-weg:')) { const src = action.slice(9); images = images.filter((x) => x !== src); }
    try {
      await put(`products/${id}`, { ...p, images, seo: seoOf(req.body) });
      go(res, `/producten/${id}`, 'opgeslagen');
    } catch (error) {
      res.send(v.productEditView({ user: user(req), product: { ...cur, ...p, seo: seoOf(req.body) }, meta: await meta(), error: error.message }));
    }
  });
  r('post', '/producten/:id(\\d+)/fotos', 'cms-shop', upload.array('files', 10), async (req, res) => {
    const form = new FormData();
    for (const f of req.files || []) form.append('files', new Blob([f.buffer], { type: f.mimetype }), f.originalname);
    const { errors = [] } = await post(`products/${req.params.id}/photos`, form);
    if (errors.length) {
      const [{ product }, m] = await Promise.all([get(`products/${req.params.id}`), meta()]);
      return res.send(v.productEditView({ user: user(req), product, meta: m, error: errors.join(' ') }));
    }
    go(res, `/producten/${req.params.id}`, 'geupload');
  });

  // ----- Webshoporders -----
  // Betaalde webshoporders en reserve-aanvragen staan in Orders (zie webshopsync.js). Oude links gaan daarheen.
  const orderTarget = async (id) => {
    const quote = (await readQuotes()).find((q) => q.webshopOrderId === id && !q.archivedAt);
    return quote ? `/admin/quotes/${enc(quote.id)}` : url('/niet-betaald');
  };
  r('get', '/bestellingen', 'cms-unpaid', async (_req, res) => res.redirect(303, '/admin'));
  r('get', '/bestellingen/:id', 'cms-unpaid', async (req, res) => res.redirect(303, await orderTarget(str(req.params.id))));
  r('get', '/niet-betaald', 'cms-unpaid', async (req, res) => {
    const [{ orders }, sync] = await Promise.all([get('orders?soort=filament'), readSyncState()]);
    const startedAt = new Date(sync.startedAt || 0).getTime();
    const unpaid = orders.filter((o) => !o.paid_at && !/geannuleerd|geweigerd|vervallen/i.test(o.status)).map((o) => {
      const entry = sync.orders[o.id] || {};
      const created = new Date(o.created_at).getTime();
      const sent = (entry.reminders || []).length;
      return { ...o, remindersSent: sent, reminderTotal: reminderAfter.length, stopped: !!entry.remindersStopped, remindable: !!sync.startedAt && created >= startedAt, nextAt: created + (reminderAfter[sent] || 0) };
    });
    res.send(v.unpaidView({ user: user(req), orders: unpaid, sync, flash: flashOf(req) }));
  });
  r('post', '/niet-betaald/:id/stop', 'cms-unpaid', async (req, res) => {
    await stopReminders(str(req.params.id));
    go(res, '/niet-betaald', 'herinnering');
  });

  // ----- Klanten -----
  r('get', '/klanten', 'cms-customers', async (req, res) => {
    const query = { q: str(req.query.q), rol: str(req.query.rol) };
    res.send(v.customersView({ user: user(req), customers: (await get(`customers?${new URLSearchParams(query)}`)).customers, query, flash: flashOf(req) }));
  });
  r('get', '/klanten/:id(\\d+)', 'cms-customers', async (req, res) => {
    const { customer, orders } = await get(`customers/${req.params.id}`);
    res.send(v.customerView({ user: user(req), customer, orders, flash: flashOf(req) }));
  });
  r('post', '/klanten/:id(\\d+)', 'cms-customers', async (req, res) => {
    const id = req.params.id;
    const b = req.body;
    try {
      if (b.action === 'link') {
        // Producenten werken op app.pr3nt.nl: dan gaat de resetlink naar de app, niet naar de website.
        const { customer } = await get(`customers/${id}`);
        const appAccount = await findAccountByEmail(customer?.email || '');
        if (appAccount) {
          if (!(await sendPasswordReset(appAccount, { byAdmin: true }))) throw new Error('De mail kon niet worden verstuurd. Check de SMTP-instellingen van app.pr3nt.nl.');
          return go(res, `/klanten/${id}`, 'appreset');
        }
        const { sent } = await post(`customers/${id}/reset-link`);
        if (!sent) throw new Error('De mail kon niet worden verstuurd. Werkt e-mail van de website? (Instellingen › E-mail)');
        return go(res, `/klanten/${id}`, 'mail');
      }
      const fields = ['name', 'email', 'phone', 'company', 'street', 'house_number', 'postal_code', 'city', 'country', 'role', 'notes'];
      await put(`customers/${id}`, { ...Object.fromEntries(fields.map((k) => [k, str(b[k])])), active: on(b.active) });
      go(res, `/klanten/${id}`, 'opgeslagen');
    } catch (error) {
      const { customer, orders } = await get(`customers/${id}`);
      res.send(v.customerView({ user: user(req), customer, orders, error: error.message }));
    }
  });

  // ----- Berichten -----
  r('get', '/berichten', 'cms-messages', async (req, res) => {
    const showAll = req.query.alles === '1';
    res.send(v.messagesView({ user: user(req), messages: (await get(`messages${showAll ? '?alles=1' : ''}`)).messages, showAll, flash: flashOf(req) }));
  });
  r('post', '/berichten', 'cms-messages', async (req, res) => {
    const id = enc(str(req.body.id));
    if (req.body.action === 'verwijderen') await del(`messages/${id}`);
    else await post(`messages/${id}/toggle`);
    res.redirect(303, req.get('referer')?.includes(`${BASE}/berichten`) ? req.get('referer') : url('/berichten'));
  });

  // ----- Producenten -----
  r('get', '/producenten', 'cms-producers', async (req, res) => {
    const [{ applications, producers }, settings] = await Promise.all([get('producers'), readSettings()]);
    const accounts = new Map(settings.users.filter((account) => account.role === 'producer').map((account) => [String(account.email || account.username).toLowerCase(), account]));
    res.send(v.producersView({ user: user(req), applications, producers, accounts, flash: flashOf(req) }));
  });
  // Uitnodigen voor app.pr3nt.nl: maakt een producent-account en mailt een link om een wachtwoord te kiezen.
  const invite = async (person) => {
    const result = await inviteProducer(person);
    try { await sendInviteMail(result); return true; } catch (error) { console.warn('[producent] uitnodiging niet verstuurd:', error.message); return false; }
  };
  r('post', '/producenten/:id(\\d+)/:action(goedkeuren|afwijzen|verwijderen)', 'cms-producers', async (req, res) => {
    let application = null;
    if (req.params.action === 'goedkeuren') application = (await get('producers')).applications.find((item) => String(item.id) === req.params.id) || null;
    await post(`producers/applications/${req.params.id}/${req.params.action}`);
    if (application?.data?.email) {
      const sent = await invite({ email: application.data.email, name: application.data.name, company: companyFromApplication(application.data) });
      return go(res, '/producenten', sent ? 'uitgenodigd' : 'uitnodiging_mislukt');
    }
    go(res, '/producenten', req.params.action === 'verwijderen' ? 'verwijderd' : 'bijgewerkt');
  });
  r('post', '/producenten/wachtwoord', 'cms-producers', async (req, res) => {
    let sent = false;
    try { sent = await sendPasswordReset(await findAccountByEmail(str(req.body.email)), { byAdmin: true }); } catch (error) { console.warn('[wachtwoord] resetmail niet verstuurd:', error.message); }
    go(res, '/producenten', sent ? 'appreset' : 'appreset_mislukt');
  });
  r('post', '/producenten/uitnodigen', 'cms-producers', async (req, res) => {
    const sent = await invite({ email: str(req.body.email), name: str(req.body.name), company: str(req.body.company) });
    go(res, '/producenten', sent ? 'uitnodiging' : 'uitnodiging_mislukt');
  });

  // ----- Foto's -----
  const mediaPage = async (req, res, extra = {}) => {
    const { files, spots } = await get('media');
    res.send(v.mediaView({ user: user(req), files, spots, flash: flashOf(req), ...extra }));
  };
  r('get', '/media', 'cms-media', (req, res) => mediaPage(req, res));
  r('post', '/media/upload', 'cms-media', upload.array('files', 30), async (req, res) => {
    const form = new FormData();
    if (req.body.target) form.append('target', str(req.body.target));
    for (const f of req.files || []) form.append('files', new Blob([f.buffer], { type: f.mimetype }), f.originalname);
    try {
      const { errors = [] } = await post('media', form);
      forget();
      if (errors.length) return mediaPage(req, res, { flash: FLASH.geupload, error: errors.join(' ') });
      go(res, '/media', 'geupload');
    } catch (error) {
      await mediaPage(req, res, { error: error.message });
    }
  });
  r('post', '/media/:name/verwijderen', 'cms-media', async (req, res) => { await del(`media/${enc(req.params.name)}`); forget(); go(res, '/media', 'verwijderd'); });

  // ----- SEO -----
  r('get', '/seo', 'cms-seo', async (req, res) => {
    const { urls, extra, scannedAt } = await get('seo');
    res.send(v.seoView({ user: user(req), urls, extra, scannedAt, flash: flashOf(req) }));
  });
  r('post', '/seo/scan', 'cms-seo', async (_req, res) => { await post('seo/scan'); go(res, '/seo', 'gescand'); });
  r('get', '/seo/pagina', 'cms-seo', async (req, res) => {
    const path = str(req.query.path) || '/';
    const [{ seo }, scan, m] = await Promise.all([get(`seo?path=${enc(path)}`), post('seo/scan', { paths: [path] }).then((x) => x.pages?.[0] ?? null).catch(() => null), meta()]);
    res.send(v.seoEditView({ user: user(req), path: seo.path || path, seo, scan, meta: m, flash: flashOf(req) }));
  });
  r('post', '/seo/pagina', 'cms-seo', async (req, res) => {
    const path = str(req.body.path) || '/';
    try { await put('seo', { path, ...seoOf(req.body) }); go(res, `/seo/pagina?path=${enc(path)}`, 'opgeslagen'); } catch (error) {
      res.send(v.seoEditView({ user: user(req), path, seo: { path, ...seoOf(req.body) }, scan: null, meta: await meta(), error: error.message }));
    }
  });
  r('get', '/seo/doorverwijzingen', 'cms-seo', async (req, res) => {
    const { redirects, notFound } = await get('redirects');
    res.send(v.redirectsView({ user: user(req), redirects, notFound, flash: flashOf(req) }));
  });
  r('post', '/seo/doorverwijzingen', 'cms-seo', async (req, res) => {
    const b = req.body;
    try {
      if (b.action === 'verwijderen') await del(`redirects/${enc(str(b.id))}`);
      else if (b.action === 'negeren') await del(`not-found?path=${enc(str(b.path))}`);
      else { await post('redirects', { from: str(b.from), to: str(b.to), code: str(b.code) || '301' }); await del(`not-found?path=${enc(str(b.from))}`).catch(() => {}); }
      go(res, '/seo/doorverwijzingen', b.action === 'verwijderen' ? 'verwijderd' : b.action === 'negeren' ? 'bijgewerkt' : 'toegevoegd');
    } catch (error) {
      const { redirects, notFound } = await get('redirects');
      res.send(v.redirectsView({ user: user(req), redirects, notFound, error: error.message }));
    }
  });
  r('get', '/seo/google', 'cms-seo', async (req, res) => res.send(v.googleView({ user: user(req) })));

  // ----- Versies -----
  r('post', '/versies/:id(\\d+)/terugzetten', 'cms', async (req, res) => {
    const out = await post(`revisions/${req.params.id}/restore`);
    if (out.page) return go(res, `/paginas/${out.page.id}`, 'teruggezet');
    if (out.article) return go(res, `/kennisbank/${enc(out.article.slug)}`, 'teruggezet');
    const tab = Object.entries(SETTING_KEY).find(([, k]) => k === out.key)?.[0];
    if (out.key === 'shop') return go(res, '/producten/instellingen', 'teruggezet');
    go(res, `/instellingen?tab=${tab || 'bedrijf'}`, 'teruggezet');
  });

  // ----- Instellingen -----
  const settingsPage = async (req, res, tab, extra = {}) => {
    const key = SETTING_KEY[tab];
    const [data, m] = await Promise.all([key ? get(`settings/${key}`) : Promise.resolve({ value: null, revisions: [] }), meta(tab === 'email')]);
    res.send(v.settingsView({ user: user(req), tab, value: extra.value ?? data.value, revisions: data.revisions, meta: m, flash: flashOf(req), ...extra }));
  };
  const tabOf = (req) => (SETTING_KEY[req.query.tab] || req.query.tab === 'email' ? str(req.query.tab) : 'bedrijf');
  r('get', '/instellingen', 'cms-settings', (req, res) => settingsPage(req, res, tabOf(req)));
  r('post', '/instellingen', 'cms-settings', async (req, res) => {
    const tab = tabOf(req);
    if (tab === 'email') {
      try { await post('testmail', { to: str(req.body.to) }); return go(res, '/instellingen?tab=email', 'testmail'); } catch (error) { return settingsPage(req, res, tab, { error: error.message }); }
    }
    const key = SETTING_KEY[tab];
    const current = (await get(`settings/${key}`)).value;
    const value = settingFromBody(tab, req.body, current);
    try {
      await put(`settings/${key}`, { value });
      forget();
      go(res, `/instellingen?tab=${tab}`, 'opgeslagen');
    } catch (error) {
      await settingsPage(req, res, tab, { value: Array.isArray(current) ? value : { ...current, ...value }, error: error.message });
    }
  });
}
