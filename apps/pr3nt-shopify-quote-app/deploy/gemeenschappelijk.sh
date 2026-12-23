# Gedeelde instellingen voor de deploy-scripts. Pas hier paden aan als iets op de VPS anders staat.
LIVE_REPO=${LIVE_REPO:-/var/www/pr3nt/pr3nt-theme-pack}
LIVE_APP=$LIVE_REPO/apps/pr3nt-shopify-quote-app
LIVE_PM2=pr3nt-quote-app
LIVE_PORT=${LIVE_PORT:-3000}

TEST_ROOT=${TEST_ROOT:-/var/www/pr3nt-test}
TEST_REPO=$TEST_ROOT/pr3nt-theme-pack
TEST_APP=$TEST_REPO/apps/pr3nt-shopify-quote-app
TEST_DATA=$TEST_ROOT/data
TEST_UPLOADS=$TEST_ROOT/uploads
TEST_PM2=pr3nt-quote-app-test
TEST_PORT=${TEST_PORT:-3010}
TEST_HOST=test.app.pr3nt.nl

REPO_URL=${REPO_URL:-https://github.com/jan-paulvanderzouwen/pr3nt-theme-pack.git}

stap() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fout() { printf '\n\033[31mFOUT: %s\033[0m\n' "$*" >&2; exit 1; }

# Waarde uit een .env-bestand (laatste regel wint, zonder aanhalingstekens)
env_waarde() { grep -E "^$2=" "$1" 2>/dev/null | tail -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }

# Map van de live data en uploads (zoals de live app ze ziet)
live_pad() {
  local waarde; waarde=$(env_waarde "$LIVE_APP/.env" "$1"); [ -n "$waarde" ] || waarde=$2
  case "$waarde" in /*) echo "$waarde" ;; *) echo "$LIVE_APP/$waarde" ;; esac
}

# Aantal orders in een quotes.json (leeg of onleesbaar = -1)
aantal_orders() {
  [ -f "$1" ] || { echo 0; return; }
  node -e 'try{const q=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(Array.isArray(q)?q.length:-1)}catch{console.log(-1)}' "$1"
}

# Wacht tot /health antwoordt (max. $2 seconden)
wacht_op_app() {
  local poort=$1 max=${2:-60} i=0
  while [ $i -lt "$max" ]; do
    curl -fsS -o /dev/null "http://127.0.0.1:$poort/health" 2>/dev/null && return 0
    sleep 2; i=$((i + 2))
  done
  return 1
}
