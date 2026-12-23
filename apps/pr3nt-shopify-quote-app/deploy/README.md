# Testomgeving en veilig live zetten

Elke update draait eerst op **test.app.pr3nt.nl**, met een verse kopie van de live orders. Pas als die goed is, gaat hij live.

## Wat de testomgeving wel en niet doet

De test-app draait naast de live app op dezelfde VPS, in een eigen map (`/var/www/pr3nt-test`), met een eigen `.env`, een eigen kopie van de data en poort 3010. Staat `APP_ENV=test` in de `.env`, dan geldt:

- Er gaat geen enkele mail echt weg. Alle mails zijn te lezen op `/test/mails`.
- Geen MyParcel-labels, geen Shopify, geen e-Boekhouden en geen contact met de live website. Die verzoeken worden geblokkeerd.
- Mollie werkt alleen met een test-sleutel (`test_…`). Een live-sleutel wordt geblokkeerd.
- De app weigert te starten als hij in de live map staat, naar live data of uploads wijst of op poort 3000 luistert.
- Bovenaan elke pagina staat een oranje balk "TESTOMGEVING".
- De site zit achter een extra wachtwoord (nginx) en wordt niet geïndexeerd.

Het Website-deel van het beheer werkt in de test niet, omdat de test-app de live website niet mag aanraken.

## Eenmalig installeren

1. Maak bij je DNS-beheer (TransIP) een A-record `test.app` dat naar hetzelfde IP-adres wijst als `app`.
2. Werk de live app één keer op de oude manier bij, zodat deze scripts op de server staan:
   ```
   cd /var/www/pr3nt/pr3nt-theme-pack && git pull origin main && pm2 restart pr3nt-quote-app
   ```
3. Installeer de testomgeving:
   ```
   cd /var/www/pr3nt/pr3nt-theme-pack/apps/pr3nt-shopify-quote-app && bash deploy/testomgeving-installeren.sh
   ```
   Schrijf het wachtwoord op dat het script laat zien (gebruiker `pr3nt`). Daarna log je in met je gewone beheerinlog.

## Elke update

Een update testen (Claude geeft de branchnaam, of laat hem weg voor de laatste main):
```
cd /var/www/pr3nt/pr3nt-theme-pack/apps/pr3nt-shopify-quote-app && bash deploy/test-bijwerken.sh <branchnaam>
```

Is het goed? Dan na het mergen live zetten:
```
cd /var/www/pr3nt/pr3nt-theme-pack/apps/pr3nt-shopify-quote-app && bash deploy/live-bijwerken.sh
```

`live-bijwerken.sh` maakt eerst een kopie van alle data (`data/backups/voor-update-….tar.gz`, de laatste 10), haalt de code op en herstart. Start de app niet, of zijn er na 30 seconden orders verdwenen, dan zet het script vanzelf de vorige versie terug, en bij verdwenen orders ook de data.

Alleen de testdata verversen: `bash deploy/test-data-verversen.sh` en daarna `pm2 restart pr3nt-quote-app-test`.

## Backups

- Elk uur een kopie van `quotes.json` in `data/backups/` (14 dagen).
- Vóór elke live update een kopie van alle data.
- Elke dag een backup van de hele VPS bij TransIP.
