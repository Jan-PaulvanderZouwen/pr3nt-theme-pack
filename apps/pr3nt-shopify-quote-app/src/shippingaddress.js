import path from 'node:path';
import { readQuotesFile, writeQuotesFile } from './quotesfile.js';

function clean(value = '', max = 240) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, max);
}

// Lezen en schrijven via quotesfile.js: veilig bij gelijktijdig schrijven, en nooit een lege lijst bij een kapot bestand.
const readQuotes = readQuotesFile;
const writeQuotes = writeQuotesFile;

function findQuote(quotes, token) {
  return quotes.find((quote) => !quote.archivedAt && (quote.portalToken ? quote.portalToken === token : quote.id === token));
}

export function registerShippingAddressRoutes(app) {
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

}
