#!/usr/bin/env bash
# Zet de laatste main live, veilig:
#  1. kopie van alle data vóór de update (data/backups/voor-update-<tijd>.tar.gz)
#  2. code ophalen en de app herstarten
#  3. controleren dat de app opstart en dat er geen orders verdwijnen
#  4. gaat iets mis: oude code terug (en bij verdwenen orders ook de data) en herstarten
#   bash deploy/live-bijwerken.sh
set -euo pipefail
# Dit script staat zelf in de map die het bijwerkt. Daarom eerst een kopie in /tmp draaien, zodat git pull het niet halverwege verandert.
if [ -z "${PR3NT_KOPIE:-}" ]; then
  TMP=$(mktemp -d)
  cp "$(dirname "$0")"/live-bijwerken.sh "$(dirname "$0")"/gemeenschappelijk.sh "$TMP"/
  PR3NT_KOPIE=1 exec bash "$TMP/live-bijwerken.sh" "$@"
fi
cd "$(dirname "$0")"
. ./gemeenschappelijk.sh

LIVE_DATA=$(live_pad DATA_DIR data)
cd "$LIVE_REPO"
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || fout "live staat niet op main maar op $(git rev-parse --abbrev-ref HEAD). Eerst: git checkout main"
if ! git diff --quiet || ! git diff --cached --quiet; then
  git status --short
  fout "er zijn lokale wijzigingen in de live map (zie hierboven). Eerst opruimen."
fi

VOOR=$(git rev-parse HEAD)
VOOR_ORDERS=$(aantal_orders "$LIVE_DATA/quotes.json")
[ "$VOOR_ORDERS" -ge 0 ] || fout "quotes.json is nu al onleesbaar. Niet bijwerken; eerst herstellen uit data/backups."

stap "Kopie van de data maken"
STEMPEL=$(date +%Y%m%d-%H%M%S)
KOPIE="$LIVE_DATA/backups/voor-update-$STEMPEL.tar.gz"
mkdir -p "$LIVE_DATA/backups"
tar -C "$LIVE_DATA" --exclude=./backups --exclude=./test-mails -czf "$KOPIE" .
echo "$KOPIE ($VOOR_ORDERS orders)"
# Alleen de laatste 10 van deze kopieën bewaren
ls -1t "$LIVE_DATA"/backups/voor-update-*.tar.gz 2>/dev/null | tail -n +11 | xargs -r rm -f

stap "Code ophalen"
git pull -q --ff-only origin main || fout "git pull lukte niet; er is niets veranderd."
NA=$(git rev-parse HEAD)
if [ "$VOOR" = "$NA" ]; then echo "Al bij. Niets te doen."; exit 0; fi
git log --format='  %h %s' "$VOOR..$NA"
if ! git diff --quiet "$VOOR" "$NA" -- apps/pr3nt-shopify-quote-app/package-lock.json; then
  stap "Pakketten bijwerken"
  (cd "$LIVE_APP" && npm install --omit=dev --no-audit --no-fund --silent)
fi

terugdraaien() {
  printf '\n\033[31m%s\033[0m\n' "$1" >&2
  stap "Terug naar de vorige versie"
  git reset -q --hard "$VOOR"
  (cd "$LIVE_APP" && npm install --omit=dev --no-audit --no-fund --silent) || true
  if [ "${2:-}" = data ]; then
    pm2 stop "$LIVE_PM2" >/dev/null || true
    find "$LIVE_DATA" -mindepth 1 -maxdepth 1 ! -name backups -exec rm -rf {} +
    tar -C "$LIVE_DATA" -xzf "$KOPIE"
    echo "Data teruggezet uit $KOPIE"
  fi
  pm2 restart "$LIVE_PM2" --update-env >/dev/null
  wacht_op_app "$LIVE_PORT" 60 && echo "Vorige versie draait weer ($(git log -1 --format=%h))." || echo "Vorige versie start ook niet. Kijk met: pm2 logs $LIVE_PM2"
  exit 1
}

stap "App herstarten"
pm2 restart "$LIVE_PM2" --update-env >/dev/null
wacht_op_app "$LIVE_PORT" 60 || { pm2 logs "$LIVE_PM2" --lines 40 --nostream || true; terugdraaien "De nieuwe versie start niet."; }
curl -fsS "http://127.0.0.1:$LIVE_PORT/health" | grep -q '"testMode":true' && terugdraaien "De live app staat in testmodus (APP_ENV=test in de live .env?)."
stap "Orders controleren (30 seconden)"
sleep 30
NA_ORDERS=$(aantal_orders "$LIVE_DATA/quotes.json")
if [ "$NA_ORDERS" -lt "$VOOR_ORDERS" ]; then
  terugdraaien "Er zijn orders verdwenen ($VOOR_ORDERS -> $NA_ORDERS)." data
fi

stap "Live bijgewerkt"
echo "$(git log -1 --format='%h %s'), $NA_ORDERS orders. Kopie van vóór de update: $KOPIE"
