# pr3nt Shopify Quote App

Een eenvoudige Node/Express app voor de pr3nt offerteflow.

## MVP functionaliteit

- Ontvangt het mooie 2-stappen offerteformulier via `/api/quote`.
- Ontvangt 3D-bestanden: `.stl`, `.3mf`, `.obj`, `.step`, `.stp`.
- Maakt of vindt een Shopify customer op basis van e-mailadres.
- Probeert een Shopify metaobject aan te maken voor de offerte-aanvraag.
- Slaat elke aanvraag lokaal op in `data/quotes.json` als fallback.
- Bewaart uploads lokaal in `uploads/quotes`.
- Mailt jou via TransIP SMTP.
- Mailt de klant een bevestiging.

## Installatie lokaal

```bash
cd apps/pr3nt-shopify-quote-app
npm install
cp .env.example .env
npm run setup:dirs
npm run dev
```

Test daarna:

```bash
curl http://localhost:3000/health
```

## Benodigde Shopify custom app rechten

Maak in Shopify een custom app aan met Admin API access token.

Benodigde scopes voor MVP:

```text
read_customers
write_customers
read_metaobjects
write_metaobjects
```

Later nodig voor offerte/betaling:

```text
read_draft_orders
write_draft_orders
read_orders
write_orders
```

## TransIP SMTP

Gebruik in `.env`:

```env
SMTP_HOST=smtp.transip.email
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=bestellingen@pr3nt.nl
SMTP_PASS=je-mailbox-wachtwoord
```

## Shopify metaobject

Maak in Shopify een metaobject definition aan met type:

```text
pr3nt_quote_request
```

Velden:

```text
quote_id single_line_text_field
status single_line_text_field
status_label single_line_text_field
customer_id single_line_text_field
name single_line_text_field
email single_line_text_field
phone single_line_text_field
material single_line_text_field
color single_line_text_field
rush single_line_text_field
note multi_line_text_field
file_name single_line_text_field
file_url url
created_at date_time
```

Als het metaobject nog niet bestaat, werkt de app alsnog: de aanvraag wordt lokaal opgeslagen en de mail wordt verzonden.

## Endpoint in Shopify invullen

Als de app draait op bijvoorbeeld:

```text
https://app.pr3nt.nl
```

Vul in Shopify bij de sectie **pr3nt offerteblok** het veld **Offerte-app endpoint URL** in met:

```text
https://app.pr3nt.nl/api/quote
```

## VPS deployment korte versie

Op een TransIP VPS:

```bash
git clone https://github.com/Jan-PaulvanderZouwen/pr3nt-theme-pack.git
cd pr3nt-theme-pack/apps/pr3nt-shopify-quote-app
npm install --omit=dev
cp .env.example .env
nano .env
npm run setup:dirs
npm start
```

Gebruik daarna bijvoorbeeld PM2 en Nginx reverse proxy.

## Automatische offerte

Na elke aanvraag rekent de app per model filament (gram) en printuren uit, kiest de pakketmaat en zet de
offerteregels als concept bij de order (`src/autoquote.js`). Met PrusaSlicer op de server wordt het model echt
gesliced met Bambu Lab-snelheden (`slicer/pr3nt-standaard.ini`); zonder slicer schat de app het uit het model.

```bash
apt install prusa-slicer   # eenmalig, voor echte slicertijden
```

- Prijzen, opstarttijd, levertijd en de standaardtekst van de mail: beheer > Offerteberekening (`/admin/offerte-berekening`).
- Automatisch versturen staat standaard uit; zet het daar aan als de berekeningen kloppen.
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

Webshoporders komen niet meer in een eigen tabblad, maar in **Orders**, net als de offerte-aanvragen. De app haalt ze elke 2 minuten op bij de website (`src/webshopsync.js`):

- **Betaald**: de order komt in Orders met het label *Webshop* en status *Betaald*, en staat op het productiebord bij *Inplannen*. De klant krijgt een mail met een eigen klantportaal. Zet je de order op Verzonden of Geleverd, dan gaat die status (met track & trace) terug naar de website.
- **Niet betaald**: de order komt niet in Orders. De klant krijgt na 1 uur, 1 dag en 3 dagen een herinnering met de betaallink. Wie alsnog betaalt, staat bij de volgende ronde in Orders. Overzicht en "Stop herinneringen" onder *Website → Niet betaald*.
- **Reserve-aanvragen** (offerte-aanvragen die op de website bleven hangen toen de app plat lag) komen als gewone aanvraag in Orders.

Bij de eerste start worden webshoporders die al verzonden of afgerond zijn overgeslagen, en krijgen alleen orders van ná de start een herinnering. Wat al verwerkt is, staat in `data/webshop-sync.json`.

Na een pull op de VPS:

```bash
git pull origin main
npm install --omit=dev
pm2 restart pr3nt-quote-app
```
