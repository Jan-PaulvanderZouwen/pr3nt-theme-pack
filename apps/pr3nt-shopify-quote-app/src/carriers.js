// Vervoerders voor track & trace. Gebruikt in beheer (keuze), klantportaal (knop) en statusmails (link).

export const carriers = [
  { id: 'postnl', name: 'PostNL' },
  { id: 'dhl', name: 'DHL' },
  { id: 'dpd', name: 'DPD' },
  { id: 'gls', name: 'GLS' },
  { id: 'ups', name: 'UPS' },
  { id: 'bpost', name: 'bpost' },
  { id: 'other', name: 'Anders (plak de volledige link)' },
];

const byId = (id) => carriers.find((carrier) => carrier.id === id);
// Zonder gekozen vervoerder: de vervoerder van de MyParcel-zending, anders herkennen aan de code
// (UPS begint met 1Z, PostNL met 3S). Verder is DHL de standaard.
export function carrierOf(quote = {}) {
  const chosen = byId(quote.trackingCarrier) || byId(quote.myParcelCarrier);
  if (chosen) return chosen;
  const code = String(quote.trackingCode || quote.myParcelBarcode || '').trim();
  if (/^1Z/i.test(code)) return byId('ups');
  if (/^3S/i.test(code)) return byId('postnl');
  return byId('dhl');
}

export function carrierName(quote = {}) {
  const carrier = carrierOf(quote);
  return carrier.id === 'other' ? 'de vervoerder' : carrier.name;
}

export function trackingUrl(quote = {}, shipping = {}) {
  const raw = String(quote.trackingCode || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  const code = encodeURIComponent(raw.replace(/\s+/g, ''));
  const country = /belgi|^be$/i.test(String(shipping.country || '')) ? 'BE' : 'NL';
  const postal = encodeURIComponent(String(shipping.postalCode || '').replace(/\s+/g, '').toUpperCase());
  switch (carrierOf(quote).id) {
    case 'postnl':
      return postal ? `https://jouw.postnl.nl/track-and-trace/${code}-${country}-${postal}` : `https://postnl.nl/tracktrace/?B=${code}&D=${country}&T=C`;
    case 'dhl':
      return postal ? `https://my.dhlecommerce.nl/home/tracktrace/${code}/${postal}` : `https://www.dhl.com/nl-nl/home/tracking.html?tracking-id=${code}`;
    case 'dpd':
      return `https://tracking.dpd.de/status/nl_NL/parcel/${code}`;
    case 'gls':
      return `https://gls-group.com/NL/nl/pakket-volgen?match=${code}`;
    case 'ups':
      return `https://www.ups.com/track?loc=nl_NL&tracknum=${code}`;
    case 'bpost':
      return `https://track.bpost.cloud/btr/web/#/search?itemCode=${code}&lang=nl`;
    default:
      return '';
  }
}
