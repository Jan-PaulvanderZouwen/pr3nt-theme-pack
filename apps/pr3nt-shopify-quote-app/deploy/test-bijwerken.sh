#!/usr/bin/env bash
# Zet een versie op de testomgeving, met een verse kopie van de live orders.
#   bash deploy/test-bijwerken.sh                 -> laatste main
#   bash deploy/test-bijwerken.sh <branchnaam>    -> een update die nog niet live is
#   bash deploy/test-bijwerken.sh <branch> --houd-data   -> testdata niet verversen
set -euo pipefail
cd "$(dirname "$0")"
. ./gemeenschappelijk.sh

BRANCH=${1:-main}
VERVERS=1; [ "${2:-}" = "--houd-data" ] && VERVERS=0
[ -d "$TEST_REPO/.git" ] || fout "testomgeving bestaat nog niet; draai eerst testomgeving-installeren.sh"

stap "Versie '$BRANCH' ophalen in de testomgeving"
git -C "$TEST_REPO" fetch -q origin "$BRANCH" || fout "branch '$BRANCH' niet gevonden"
VOOR=$(git -C "$TEST_REPO" rev-parse HEAD)
git -C "$TEST_REPO" checkout -q -B test FETCH_HEAD
git -C "$TEST_REPO" log -1 --format='%h %s'

if ! git -C "$TEST_REPO" diff --quiet "$VOOR" HEAD -- apps/pr3nt-shopify-quote-app/package-lock.json; then
  stap "Pakketten bijwerken"
  (cd "$TEST_APP" && npm install --omit=dev --no-audit --no-fund --silent)
fi

if [ $VERVERS = 1 ]; then stap "Verse kopie van de live data"; bash ./test-data-verversen.sh; fi
VOOR_ORDERS=$(aantal_orders "$TEST_DATA/quotes.json")

stap "Testapp herstarten"
pm2 restart "$TEST_PM2" --update-env >/dev/null
wacht_op_app "$TEST_PORT" 60 || { pm2 logs "$TEST_PM2" --lines 40 --nostream; fout "testapp start niet. Deze versie dus NIET live zetten."; }
curl -fsS "http://127.0.0.1:$TEST_PORT/health" | grep -q '"testMode":true' || { pm2 stop "$TEST_PM2"; fout "testapp draaide niet in testmodus en is gestopt."; }
sleep 20
NA_ORDERS=$(aantal_orders "$TEST_DATA/quotes.json")
if [ "$NA_ORDERS" -lt "$VOOR_ORDERS" ]; then
  fout "na de start zijn er orders weg ($VOOR_ORDERS -> $NA_ORDERS). Deze versie NIET live zetten."
fi

stap "Klaar om te bekijken"
echo "Orders: $NA_ORDERS. Kijk op https://$TEST_HOST en bij https://$TEST_HOST/test/mails."
