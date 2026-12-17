#!/bin/sh
# Lumio : terminal de Claude (outil MCP server_shell, admin seulement).
# Chaque commande est validée par Norman dans la conversation (carte « Autoriser » de claude.ai).
# Coupure d'urgence possible : host-actions/shell-disabled.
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
# Coupure d'urgence : host-actions/shell-disabled (bouton « Couper le terminal » dans l'appli, ou à la main)
if [ -f "$DIR/shell-disabled" ]; then
  echo "Terminal coupé par Norman (Réglages → « Terminal de Claude » → Rétablir)." | reply
  exit 0
fi
printf '%s [%s] %s\n' "$(date '+%F %T')" "$ID" "$CMD" >> "$DIR/shell.log"
cd /root 2>/dev/null || cd /
{ timeout --kill-after=10 "$LIMIT" /bin/bash -lc "$CMD" 2>&1; echo "[code de sortie : $?]"; } < /dev/null | tail -c 80000 | reply
