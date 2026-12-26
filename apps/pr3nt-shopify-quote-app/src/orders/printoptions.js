// Printopties die de klant in het aanvraagformulier kan meegeven (allemaal optioneel).
// Opslag: quote.printOptions met alleen de sleutels die de klant zelf koos. Ontbreekt een sleutel, dan geldt PRINT_DEFAULTS.
//   layerHeight: mm (getal), infill: procent (getal), walls: aantal wanden (getal), supports: 'auto' | 'ja' | 'nee', note: vrije tekst
// Gebruik withPrintDefaults(quote) om te rekenen en printOptionRows(quote) om te tonen.

export const PRINT_DEFAULTS = Object.freeze({ layerHeight: 0.2, infill: 15, walls: 2, supports: 'auto' });

export const PRINT_CHOICES = Object.freeze({
  layerHeight: [0.12, 0.16, 0.2, 0.28],
  infill: [10, 15, 20, 30, 50, 100],
  walls: [2, 3, 4, 6],
  supports: ['auto', 'ja', 'nee'],
});

const LABELS = { layerHeight: 'Laaghoogte', infill: 'Infill', walls: 'Wanden', supports: 'Support' };
const SUPPORT_TEXT = { auto: 'Waar nodig', ja: 'Ja', nee: 'Vermijden waar mogelijk' };

const num = (value) => {
  const n = Number(String(value ?? '').replace(',', '.').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && String(value ?? '').trim() !== '' ? n : null;
};

// Uit het formulier (print_layer_height, print_infill, print_walls, print_supports, print_note). Lege of onbekende waarden vallen weg.
export function normalizePrintOptions(body = {}) {
  const out = {};
  const layer = num(body.print_layer_height);
  if (layer !== null && PRINT_CHOICES.layerHeight.includes(layer)) out.layerHeight = layer;
  const infill = num(body.print_infill);
  if (infill !== null && PRINT_CHOICES.infill.includes(infill)) out.infill = infill;
  const walls = num(body.print_walls);
  if (walls !== null && PRINT_CHOICES.walls.includes(walls)) out.walls = walls;
  const supports = String(body.print_supports || '').trim().toLowerCase();
  if (PRINT_CHOICES.supports.includes(supports) && supports !== 'auto') out.supports = supports;
  const note = String(body.print_note || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (note) out.note = note;
  return out;
}

export function withPrintDefaults(quote = {}) {
  const chosen = quote.printOptions || {};
  const full = { ...PRINT_DEFAULTS };
  const custom = {};
  for (const key of Object.keys(PRINT_DEFAULTS)) {
    if (chosen[key] !== undefined && chosen[key] !== null && chosen[key] !== '') { full[key] = chosen[key]; custom[key] = true; }
    else custom[key] = false;
  }
  if (chosen.note) full.note = chosen.note;
  return { ...full, custom };
}

const formatValue = (key, value) => {
  if (key === 'layerHeight') return `${String(value).replace('.', ',')} mm`;
  if (key === 'infill') return `${value}%`;
  if (key === 'walls') return String(value);
  if (key === 'supports') return SUPPORT_TEXT[value] || String(value);
  return String(value);
};

export function printOptionRows(quote = {}) {
  const full = withPrintDefaults(quote);
  const rows = Object.keys(PRINT_DEFAULTS).map((key) => ({ key, label: LABELS[key], value: formatValue(key, full[key]), custom: full.custom[key] }));
  if (full.note) rows.push({ key: 'note', label: 'Wens', value: full.note, custom: true });
  return rows;
}

export const hasCustomPrintOptions = (quote = {}) => Object.keys(quote.printOptions || {}).length > 0;

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Kort blok voor beheer- en producentpagina's. Zelf gekozen waarden staan vet; de rest is de Pr3nt-standaard.
export function printOptionsHtml(quote = {}) {
  const rows = printOptionRows(quote);
  const items = rows.map((row) => `<li><span class="muted">${esc(row.label)}</span> ${row.custom ? `<strong>${esc(row.value)}</strong>` : esc(row.value)}</li>`).join('');
  const hint = hasCustomPrintOptions(quote) ? 'Vet = gekozen door de klant, de rest is onze standaard.' : 'Klant koos niets bijzonders: onze standaardinstellingen.';
  return `<div class="print-options"><ul class="list-unstyled small mb-1">${items}</ul><p class="muted small mb-0">${hint}</p></div>`;
}
