# app.pr3nt.nl

Node/Express-app achter app.pr3nt.nl: offerte-aanvragen van pr3nt.nl, het klantportaal, het beheer (orders, productie,
filament, producenten, uitbetalen, verzenden) en het CMS van de website. Pagina's worden op de server opgebouwd als HTML;
alle opmaak staat in `public/`.

## Indeling van `src/`

| Map | Wat erin zit |
| --- | --- |
| `server.js` | Start van de app: middleware, de aanvraag-API (`/api/quote`) en de volgorde waarin alle routes worden geregistreerd |
| `paths.js`, `testmode.js`, `accounts.js`, `mailutils.js` | Mappen (data, uploads), testomgeving, inloggen en accounts, mailinstellingen |
| `data/` | Opslag: `quotes.json` en de andere JSON-bestanden altijd via `jsonfile.js` (veilig schrijven), claims van producenten |
| `orders/` | Orders: lezen/opslaan (`admin.js`), beheerpagina's (`adminview.js`), eigen order, statusmails, herinneringen, webshop-sync |
| `pricing/` | Prijzen: automatische offerte, slicer, modelinfo, btw en productievergoeding |
| `portal/` | Klantportaal: de pagina's (`portalview.js`) en het opslaan van berichten, uploads, adres en account |
| `production/` | Productiebord, filamentvoorraad en Bambu-prijzen |
| `producers/` | Externe producenten: overzicht, uitnodigen, mails, mailing, uitbetalen |
| `shipping/` | MyParcel, labels, vervoerders, pakketmaten, track & trace |
| `payments/` | Mollie-betalingen en de factuurpagina |
| `cms/` | Beheer van de website pr3nt.nl |
| `ui/` | Gedeelde opbouw van de beheerpagina's |

Regels die belangrijk zijn bij wijzigingen:

- **Orders altijd via `readQuotes`/`writeQuotes`** (of `data/quotesfile.js`), nooit `quotes.json` zelf schrijven. Andere JSON-bestanden in `data/` via `data/jsonfile.js`. Zo kan een bestand nooit half of leeg worden overschreven.
- Elke wijziging eerst op de testomgeving (`deploy/README.md`).

## Installatie lokaal

```bash
cd apps/pr3nt-shopify-quote-app
npm install
cp .env.example .env
npm run setup:dirs
npm run dev
```

Test daarna: `curl http://localhost:3000/health`

## Mail (TransIP SMTP)

In `.env`: `SMTP_HOST=smtp.transip.email`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER` en `SMTP_PASS` van de mailbox.

## Shopify (optioneel)

Met `SHOPIFY_CUSTOMERS_ENABLED=true` maakt de app bij een aanvraag een Shopify-klant aan; met `SHOPIFY_METAOBJECTS_ENABLED=true`
ook een metaobject (`pr3nt_quote_request`). Beide staan standaard uit; de aanvraag wordt altijd lokaal opgeslagen.

## Automatische offerte

Na elke aanvraag rekent de app per model filament (gram) en printuren uit, kiest de pakketmaat en zet de
offerteregels als concept bij de order (`src/pricing/autoquote.js`). Met PrusaSlicer op de server wordt het model echt
gesliced met Bambu Lab-snelheden (`slicer/pr3nt-standaard.ini`); zonder slicer schat de app het uit het model.

```bash
apt install prusa-slicer   # eenmalig, voor echte slicertijden
```

- Prijzen, opstarttijd, levertijd en de standaardtekst van de mail: beheer > Offerteberekening (`/admin/offerte-berekening`).
- Automatisch versturen staat aan, tenzij je het daar uitzet.
- `SLICER_PATH` in `.env` voor een ander pad naar PrusaSlicer, of `SLICER_PATH=off` om alleen te schatten.
- Proefdraaien op echte orders zonder iets te veranderen: `node scripts/schat-offertes.mjs 8`.

## Website-CMS (pr3nt.nl beheren)

Alles van pr3nt.nl beheer je op:

```text
https://app.pr3nt.nl/admin/website
```

In het menu onder **Website**: overzicht, pagina's (met blokken, concept en publiceren), kennisbank, webshop (producten, categorieën, shopinstellingen), bestellingen, foto's, SEO (scan, Google-voorbeeld, doorverwijzingen, kapotte links), klanten, berichten, producenten en instellingen. Bij elke opslag wordt de vorige versie bewaard, zodat je altijd kunt terugzetten.

De website (repo `Website`, draait in Docker op poort 3200) bewaart alle inhoud. Dit CMS praat er server-naar-server mee via `/api/cms`, beveiligd met een gedeelde sleutel. Zet in **beide** `.env`-bestanden dezelfde sleutel:

```bash
openssl rand -hex 32
```

```text
# .env van app.pr3nt.nl
CMS_TOKEN=<de sleutel>
WEBSITE_URL=http://127.0.0.1:3200
WEBSITE_PUBLIC_URL=https://pr3nt.nl

# /opt/pr3nt/.env van de website
CMS_TOKEN=<dezelfde sleutel>
CMS_URL=https://app.pr3nt.nl/admin/website
```

### Webshoporders

Webshoporders komen niet meer in een eigen tabblad, maar in **Orders**, net als de offerte-aanvragen. De app haalt ze elke 2 minuten op bij de website (`src/orders/webshopsync.js`):

- **Betaald**: de order komt in Orders met het label *Webshop* en status *Betaald*, en staat op het productiebord bij *Inplannen*. De klant krijgt een mail met een eigen klantportaal. Zet je de order op Verzonden of Geleverd, dan gaat die status (met track & trace) terug naar de website.
- **Niet betaald**: de order komt niet in Orders. De klant krijgt na 1 uur, 1 dag en 3 dagen een herinnering met de betaallink. Wie alsnog betaalt, staat bij de volgende ronde in Orders. Overzicht en "Stop herinneringen" onder *Website → Niet betaald*.
- **Reserve-aanvragen** (offerte-aanvragen die op de website bleven hangen toen de app plat lag) komen als gewone aanvraag in Orders.

Bij de eerste start worden webshoporders die al verzonden of afgerond zijn overgeslagen, en krijgen alleen orders van ná de start een herinnering. Wat al verwerkt is, staat in `data/webshop-sync.json`.

Bijwerken op de VPS gaat altijd via de scripts in `deploy/` (eerst test, dan live, met automatisch terugdraaien). Zie `deploy/README.md`.
