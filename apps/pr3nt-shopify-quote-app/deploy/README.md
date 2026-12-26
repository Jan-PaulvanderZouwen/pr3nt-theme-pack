# Live zetten

Elke update zet je live met één commando:
```
cd /var/www/pr3nt/pr3nt-theme-pack/apps/pr3nt-shopify-quote-app && bash deploy/live-bijwerken.sh
```

Het script:

1. maakt eerst een kopie van alle data (`data/backups/voor-update-….tar.gz`, de laatste 10 blijven bewaard);
2. haalt de laatste `main` op, installeert de pakketten als die veranderd zijn en herstart de app;
3. controleert dat de app opstart en dat er na 30 seconden geen orders zijn verdwenen;
4. zet bij een probleem vanzelf de vorige versie terug, en bij verdwenen orders ook de data.

## Backups

- Elk uur een kopie van `quotes.json` in `data/backups/` (14 dagen).
- Vóór elke live update een kopie van alle data.
- Elke dag een backup van de hele VPS bij TransIP.
