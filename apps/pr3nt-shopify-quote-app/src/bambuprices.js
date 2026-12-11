// Prijzen per kleur uit de Bambu Lab EU-webshop (een Shopify-winkel) halen, voor 'Filament via Pr3nt'.
// We lezen de openbare productdata (/products/<naam>.js): per variant kleur, spoel/refill, gewicht en prijs.
// Lukt het niet (andere productnaam, winkel blokkeert), dan blijven de prijzen die je zelf invulde gewoon staan.
const store = String(process.env.BAMBU_STORE_URL || 'https://eu.store.bambulab.com/nl-nl').replace(/\/$/, '');

// Mogelijke productnamen in de winkel, per materiaal. De eerste die werkt, telt.
const handles = {
  'pla matte': ['pla-matte', 'pla-matte-filament'],
  pla: ['pla-basic-filament', 'pla-basic'],
  petg: ['petg-hf', 'petg-hf-filament', 'petg-basic', 'petg-basic-filament'],
};

const dutch = { black: 'Zwart', white: 'Wit', grey: 'Grijs', gray: 'Grijs', red: 'Rood', blue: 'Blauw', green: 'Groen', yellow: 'Geel', orange: 'Oranje', purple: 'Paars', pink: 'Roze', brown: 'Bruin', beige: 'Beige', gold: 'Goud', silver: 'Zilver', cyan: 'Cyaan', magenta: 'Magenta', ivory: 'Ivoor', charcoal: 'Antraciet', navy: 'Marineblauw' };
const key = (value = '') => String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// 'Matte Ivory White (11100)' → 'Ivory White'; enkelwoordige Engelse kleuren naar het Nederlands.
export function colorName(raw = '') {
  const text = String(raw).replace(/\(.*?\)/g, '').replace(/\b(matte|basic|hf|pla|petg)\b/gi, '').replace(/\s+/g, ' ').trim();
  const word = key(text);
  return dutch[word] || text;
}

function priceOf(variant) {
  const raw = variant?.price;
  if (typeof raw === 'number') return Math.round(raw) / 100; // .js geeft centen
  const number = Number(String(raw || '').replace(',', '.'));
  return Number.isFinite(number) ? number : 0;
}

// Uit alle varianten per kleur de 1 kg-spoel (met spoel als die er is, anders de goedkoopste 1 kg).
export function pricesFromProduct(type, product = {}) {
  const variants = Array.isArray(product.variants) ? product.variants : [];
  const byColor = new Map();
  for (const variant of variants) {
    const parts = [variant.option1, variant.option2, variant.option3].filter(Boolean).map(String);
    if (!parts.length && variant.title) parts.push(...String(variant.title).split(' / '));
    const weight = parts.find((part) => /\d\s*(kg|g)\b/i.test(part)) || '';
    if (weight && !/^1\s*kg/i.test(weight.trim()) && !/1000\s*g/i.test(weight)) continue;
    const kind = parts.find((part) => /spool|spoel|refill|navulling/i.test(part)) || '';
    const colorPart = parts.find((part) => part !== weight && part !== kind) || '';
    const color = colorName(colorPart);
    const price = priceOf(variant);
    if (!color || !(price > 0)) continue;
    const withSpool = /spool|spoel/i.test(kind) && !/refill|zonder|without/i.test(kind);
    const current = byColor.get(color);
    const better = !current || (withSpool && !current.withSpool) || (withSpool === current.withSpool && price < current.price);
    if (better) byColor.set(color, { type, color, price, withSpool });
  }
  return [...byColor.values()].map(({ type: t, color, price }) => ({ type: t, color, price }));
}

async function getJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'pr3nt-filament-prices/1.0' }, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally { clearTimeout(timer); }
}

export async function fetchBambuPrices(types = []) {
  const colors = [];
  const failed = [];
  let error = '';
  for (const type of types) {
    const list = handles[key(type)] || [key(type).replace(/\s+/g, '-')];
    let found = [];
    for (const handle of list) {
      try {
        const product = await getJson(`${store}/products/${handle}.js`);
        found = pricesFromProduct(type, product);
        if (found.length) break;
      } catch (err) { error = `${handle}: ${err.message}`; }
    }
    if (found.length) colors.push(...found); else failed.push(type);
  }
  if (!colors.length) console.warn('[filament] Bambu Lab-prijzen niet opgehaald:', error || 'geen varianten');
  return { colors, failed, error };
}
