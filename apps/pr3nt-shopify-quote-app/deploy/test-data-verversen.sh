#!/usr/bin/env bash
# Kopieert de live data en uploads naar de testomgeving. Leest alleen van live; schrijft alleen in de testmappen.
# De opgevangen testmails blijven staan.
set -euo pipefail
cd "$(dirname "$0")"
. ./gemeenschappelijk.sh

LIVE_DATA=$(live_pad DATA_DIR data)
LIVE_UPLOADS=$(dirname "$(live_pad UPLOAD_DIR uploads/quotes)")
[ -d "$LIVE_DATA" ] || fout "live data niet gevonden: $LIVE_DATA"
case "$TEST_DATA" in "$LIVE_REPO"*) fout "testdata staat in de live map, stop" ;; esac

mkdir -p "$TEST_DATA" "$TEST_UPLOADS"
# Oude testdata weg (behalve de opgevangen mails), dan een verse kopie zonder de uurbackups.
find "$TEST_DATA" -mindepth 1 -maxdepth 1 ! -name test-mails -exec rm -rf {} +
tar -C "$LIVE_DATA" --exclude=./backups --exclude=./test-mails -cf - . | tar -C "$TEST_DATA" -xf -
if [ -d "$LIVE_UPLOADS" ]; then
  find "$TEST_UPLOADS" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  tar -C "$LIVE_UPLOADS" -cf - . | tar -C "$TEST_UPLOADS" -xf -
fi
echo "Testdata ververst: $(aantal_orders "$TEST_DATA/quotes.json") orders gekopieerd."
