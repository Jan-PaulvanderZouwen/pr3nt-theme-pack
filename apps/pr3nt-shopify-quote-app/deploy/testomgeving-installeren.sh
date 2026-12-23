#!/usr/bin/env bash
# Eenmalig: zet de testomgeving op naast de live app. Raakt de live app niet aan (leest alleen de live .env en data).
#   sudo bash deploy/testomgeving-installeren.sh
set -euo pipefail
cd "$(dirname "$0")"
. ./gemeenschappelijk.sh

[ -f "$LIVE_APP/.env" ] || fout "live .env niet gevonden in $LIVE_APP"

stap "Code ophalen in $TEST_REPO"
mkdir -p "$TEST_ROOT" "$TEST_DATA" "$TEST_UPLOADS"
if [ -d "$TEST_REPO/.git" ]; then
  git -C "$TEST_REPO" fetch -q origin main
else
  git clone -q "$REPO_URL" "$TEST_REPO"
fi
git -C "$TEST_REPO" checkout -q -B test origin/main

stap "Eigen .env voor de testomgeving maken"
TEST_ENV="$TEST_APP/.env"
if [ -f "$TEST_ENV" ]; then
  echo "Bestaat al, laat ik staan: $TEST_ENV"
else
  # Live .env als basis, zonder de sleutels waarmee iets naar buiten kan.
  grep -vE '^(APP_ENV|PORT|APP_BASE_URL|ALLOWED_ORIGIN|DATA_DIR|UPLOAD_DIR|INVOICE_DIR|SITE_MEDIA_DIR|CUSTOM_DESIGN_EXPORT_DIR|ICLOUD_CUSTOM_DESIGN_DIR|WEBSITE_URL|CMS_TOKEN|INTERNAL_SESSION_SECRET|MOLLIE_API_KEY|MYPARCEL_API_KEY|SHOPIFY_ADMIN_ACCESS_TOKEN|SHOPIFY_CLIENT_ID|SHOPIFY_CLIENT_SECRET|SMTP_PASS|MAILING_SMTP_PASS|IMAP_PASS|EBOEKHOUDEN_ACCESS_TOKEN|MYPARCEL_AUTO|WEBSHOP_SYNC|TRACKING_SYNC)=' "$LIVE_APP/.env" > "$TEST_ENV"
  cat >> "$TEST_ENV" <<VARS

# ---- Testomgeving (toegevoegd door testomgeving-installeren.sh) ----
APP_ENV=test
PORT=$TEST_PORT
APP_BASE_URL=https://$TEST_HOST
ALLOWED_ORIGIN=https://$TEST_HOST
DATA_DIR=$TEST_DATA
UPLOAD_DIR=$TEST_UPLOADS/quotes
INVOICE_DIR=$TEST_DATA/invoices
SITE_MEDIA_DIR=$TEST_UPLOADS/site-media
CUSTOM_DESIGN_EXPORT_DIR=
ICLOUD_CUSTOM_DESIGN_DIR=
WEBSITE_URL=
INTERNAL_SESSION_SECRET=$(openssl rand -hex 32)
# Wil je betalen testen? Zet hier de test-sleutel uit Mollie (begint met test_). Een live-sleutel wordt geblokkeerd.
MOLLIE_API_KEY=
MYPARCEL_AUTO=off
WEBSHOP_SYNC=off
TRACKING_SYNC=off
VARS
  chmod 600 "$TEST_ENV"
fi

stap "Pakketten installeren"
(cd "$TEST_APP" && npm install --omit=dev --no-audit --no-fund --silent)

stap "Verse kopie van de live data"
bash ./test-data-verversen.sh

stap "Starten onder pm2 als $TEST_PM2"
if pm2 describe "$TEST_PM2" >/dev/null 2>&1; then
  pm2 restart "$TEST_PM2" --update-env >/dev/null
else
  (cd "$TEST_APP" && pm2 start src/server.js --name "$TEST_PM2" --cwd "$TEST_APP" >/dev/null)
fi
pm2 save >/dev/null
wacht_op_app "$TEST_PORT" 60 || { pm2 logs "$TEST_PM2" --lines 30 --nostream; fout "testapp start niet"; }
curl -fsS "http://127.0.0.1:$TEST_PORT/health" | grep -q '"testMode":true' || fout "app draait, maar NIET in testmodus. Zet hem uit: pm2 stop $TEST_PM2"

stap "nginx voor https://$TEST_HOST"
if command -v nginx >/dev/null && [ -d /etc/nginx/sites-available ]; then
  if [ ! -f /etc/nginx/.htpasswd-pr3nt-test ]; then
    WACHTWOORD=$(openssl rand -base64 12 | tr -d '/+=')
    printf 'pr3nt:%s\n' "$(openssl passwd -apr1 "$WACHTWOORD")" > /etc/nginx/.htpasswd-pr3nt-test
    echo "Extra slot voor de testsite: gebruiker pr3nt, wachtwoord $WACHTWOORD  (schrijf dit op)"
  fi
  cat > /etc/nginx/sites-available/pr3nt-test <<NGINX
server {
    listen 80;
    server_name $TEST_HOST;
    client_max_body_size 200m;
    auth_basic "Pr3nt testomgeving";
    auth_basic_user_file /etc/nginx/.htpasswd-pr3nt-test;
    add_header X-Robots-Tag "noindex, nofollow" always;
    location / {
        proxy_pass http://127.0.0.1:$TEST_PORT;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 120s;
    }
}
NGINX
  ln -sf /etc/nginx/sites-available/pr3nt-test /etc/nginx/sites-enabled/pr3nt-test
  nginx -t && systemctl reload nginx
  if command -v certbot >/dev/null; then
    certbot --nginx -d "$TEST_HOST" --non-interactive --redirect --agree-tos --register-unsafely-without-email \
      || echo "Certificaat lukte nog niet. Staat het DNS-record voor $TEST_HOST al? Draai dit script dan nog een keer."
  fi
else
  echo "Geen nginx gevonden; de testapp draait op http://127.0.0.1:$TEST_PORT"
fi

stap "Klaar"
echo "Testomgeving: https://$TEST_HOST  (opgevangen mails: https://$TEST_HOST/test/mails)"
