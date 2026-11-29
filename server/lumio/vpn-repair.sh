#!/bin/sh
# Lumio : répare tout seul le VPN (Gluetun / ProtonVPN) et qBittorrent. Lancé toutes les 5 min par cron.
# - VPN en panne ou plus de port ouvert pendant 10 min → Gluetun reconnecté, puis qBittorrent recréé (dans cet ordre)
# - qBittorrent injoignable pendant 10 min → qBittorrent recréé
# Au plus une réparation par tranche de 10 min. Journal : /data/vpn-repair.log
# La clé de l'API de Gluetun est lue dans /data/.env (GLUETUN_API_KEY) : elle n'est jamais écrite ici.

cd /data || exit 1
LOG=/data/vpn-repair.log
ST=/tmp/lumio-vpn-repair
mkdir -p "$ST"
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }
count() { n=$(cat "$ST/$1" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$ST/$1"; echo "$n"; }
reset() { rm -f "$ST/$1"; }
recent_repair() { last=$(cat "$ST/last" 2>/dev/null || echo 0); [ $(( $(date +%s) - last )) -lt 600 ]; }

KEY=$(grep '^GLUETUN_API_KEY=' .env 2>/dev/null | cut -d= -f2)
HEALTH=$(docker inspect -f '{{.State.Health.Status}}' gluetun 2>/dev/null)
PORT=$(docker exec gluetun wget -qO- -T 5 --header "X-API-Key: $KEY" http://127.0.0.1:8000/v1/portforward 2>/dev/null || docker exec gluetun wget -qO- -T 5 http://127.0.0.1:8000/v1/openvpn/portforwarded 2>/dev/null | grep -o '[0-9][0-9]*' | head -1)
[ -z "$PORT" ] && PORT=0

# 1. VPN : connecté et avec un port ouvert ?
if [ "$HEALTH" != "healthy" ] || [ "$PORT" = "0" ]; then
  n=$(count vpn)
  if [ "$n" -ge 2 ] && ! recent_repair; then
    log "VPN : état « $HEALTH », port $PORT depuis 10 min → reconnexion de Gluetun puis de qBittorrent"
    docker compose restart gluetun >> "$LOG" 2>&1
    sleep 40
    docker compose up -d --force-recreate qbittorrent >> "$LOG" 2>&1
    date +%s > "$ST/last"
    reset vpn
    reset qbit
  fi
  exit 0
fi
reset vpn

# 2. qBittorrent : répond-il derrière le VPN ? Toute réponse HTTP compte (même « 403 », qui demande la connexion) ;
# le wget de Gluetun (BusyBox) renvoie 1 pour toute erreur, d'où la lecture des en-têtes
if ! docker exec gluetun wget -S -q -O /dev/null -T 5 http://127.0.0.1:8080/ 2>&1 | grep -q "HTTP/"; then
  n=$(count qbit)
  if [ "$n" -ge 2 ] && ! recent_repair; then
    log "qBittorrent injoignable depuis 10 min → recréé"
    docker compose up -d --force-recreate qbittorrent >> "$LOG" 2>&1
    date +%s > "$ST/last"
    reset qbit
  fi
  exit 0
fi
reset qbit

# Journal raisonnable : 500 dernières lignes
[ -f "$LOG" ] && tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit 0
