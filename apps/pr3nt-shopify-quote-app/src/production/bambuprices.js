// Prijzen per kleur uit de Bambu Lab EU-webshop halen, voor 'Filament via Pr3nt'.
// Elke productpagina (bijv. /nl/products/pla-matte) bevat een <script id="product-jsonld"> met alle varianten:
// "PLA Matte - Ivory White (11100) / Bijvullen / 1 kg" met offers.price in euro's (gecontroleerd op 2026-12-11).
// Lukt het niet, dan blijven de prijzen die je zelf invulde gewoon staan.
const store = String(process.env.BAMBU_STORE_URL || 'https://eu.store.bambulab.com/nl').replace(/\/$/, '');

// Productnamen in de winkel, per materiaal. De eerste die werkt, telt. (petg-hf verwijst naar PETG Matte, dus niet gebruiken.)
const handles = {
  'pla matte': ['pla-matte'],
  pla: ['pla-basic-filament'],
  'pla basic': ['pla-basic-filament'],
  petg: ['petg-basic'],
  'petg basic': ['petg-basic'],
};

const key = (value = '') => String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// 'Ivory White (11100)' → 'Ivory White'; 'Oranje(30301)' → 'Oranje'.
export function colorName(raw = '') {
  return String(raw).replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
}

// Per kleur de prijs van 1 kg: navulling (refill) of, met spool = true, de spoel als die er is.
export function pricesFromProductGroup(type, group = {}, { spool = false } = {}) {
  const variants = Array.isArray(group.hasVariant) ? group.hasVariant : [];
  const byColor = new Map();
  for (const variant of variants) {
    const name = String(variant?.name || '');
    const parts = name.replace(/^[^-]*-\s*/, '').split(' / ').map((part) => part.trim());
    if (parts.length < 2) continue;
    const [colorPart, kind = '', weight = ''] = parts;
    if (weight && !/^1\s*kg$/i.test(weight)) continue;
    const price = Number(variant?.offers?.price);
    const color = colorName(colorPart);
    if (!color || !(price > 0)) continue;
    const isSpool = /spoel|spool/i.test(kind);
    const entry = byColor.get(color) || {};
    const url = String(variant?.offers?.url || '');
    if (isSpool) { if (!(entry.spool <= price)) { entry.spool = price; entry.spoolUrl = url; } } else if (!(entry.refill <= price)) { entry.refill = price; entry.refillUrl = url; }
    byColor.set(color, entry);
  }
  return [...byColor.entries()].map(([color, entry]) => {
    const useSpool = spool ? Boolean(entry.spool) : !entry.refill;
    return { type, color, price: useSpool ? entry.spool : entry.refill, url: useSpool ? entry.spoolUrl : entry.refillUrl };
  });
}

export function productGroupFromHtml(html = '') {
  const match = String(html).match(/<script[^>]*id="product-jsonld"[^>]*>([\s\S]*?)<\/script>/i) || String(html).match(/<script[^>]*type="application\/ld\+json"[^>]*>(\s*\{[\s\S]*?"ProductGroup"[\s\S]*?)<\/script>/i);
  if (!match) throw new Error('geen productgegevens op de pagina');
  return JSON.parse(match[1]);
}

async function getText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(url, { headers: { accept: 'text/html', 'accept-language': 'nl-NL,nl;q=0.9', 'user-agent': 'Mozilla/5.0 (compatible; pr3nt-filament-prijzen/1.0)' }, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally { clearTimeout(timer); }
}

export async function fetchBambuPrices(types = [], { spool = false } = {}) {
  const colors = [];
  const failed = [];
  const errors = [];
  for (const type of types) {
    const list = handles[key(type)] || [key(type).replace(/\s+/g, '-')];
    let found = [];
    for (const handle of list) {
      try {
        found = pricesFromProductGroup(type, productGroupFromHtml(await getText(`${store}/products/${handle}`)), { spool });
        if (found.length) break;
      } catch (err) { errors.push(`${type}: ${err.message}`); }
    }
    if (found.length) colors.push(...found); else failed.push(type);
  }
  const error = errors.join('; ');
  if (errors.length) console.warn('[filament] Bambu Lab-prijzen:', error);
  return { colors, failed, error };
}
