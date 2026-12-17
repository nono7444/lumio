#!/bin/sh
# Lumio : terminal de Claude (outil MCP server_shell, admin seulement).
# Ne fonctionne que si l'admin l'a allumé dans l'appli : host-actions/shell-enabled contient l'heure de fin.
# Le conteneur « lumio » écrit host-actions/shell-req (numéro, délai, puis la commande) ;
# ce script la lance en root sur la machine et répond dans host-actions/shell-out. Tout est noté dans shell.log.
DIR=$(cd "$1" && pwd)
REQ="$DIR/shell-req"
OUT="$DIR/shell-out"
[ -f "$REQ" ] || exit 0
ID=$(sed -n 1p "$REQ" | tr -cd 'a-zA-Z0-9')
LIMIT=$(sed -n 2p "$REQ" | tr -cd '0-9')
CMD=$(sed -n '3,$p' "$REQ")
rm -f "$REQ"
[ -n "$LIMIT" ] || LIMIT=120
[ "$LIMIT" -gt 900 ] && LIMIT=900
reply() { printf '%s\n' "$ID" > "$OUT.tmp"; cat >> "$OUT.tmp"; mv "$OUT.tmp" "$OUT"; }
NOW=$(date +%s)
UNTIL=$(cat "$DIR/shell-enabled" 2>/dev/null | tr -cd '0-9')
if [ -z "$UNTIL" ] || [ "$NOW" -ge "$UNTIL" ]; then
  rm -f "$DIR/shell-enabled"
  echo "Terminal éteint : allume-le dans l'appli Lumio (Réglages → bloc « Terminal de Claude »)." | reply
  exit 0
fi
printf '%s [%s] %s\n' "$(date '+%F %T')" "$ID" "$CMD" >> "$DIR/shell.log"
cd /root 2>/dev/null || cd /
{ timeout --kill-after=10 "$LIMIT" /bin/bash -lc "$CMD" 2>&1; echo "[code de sortie : $?]"; } < /dev/null | tail -c 80000 | reply
