#!/bin/sh
# Lumio : actions Docker demandées par le serveur Lumio (outils MCP de Claude, admin seulement).
# Le conteneur « lumio » écrit host-actions/docker-req (action, nom, numéro) ; systemd lance ce script,
# qui répond dans host-actions/docker-out. Actions fixes uniquement : aucune commande libre.
DIR=$(cd "$1" && pwd)
REQ="$DIR/docker-req"
OUT="$DIR/docker-out"
[ -f "$REQ" ] || exit 0
ACTION=$(sed -n 1p "$REQ" | tr -cd 'a-z')
NAME=$(sed -n 2p "$REQ")
ID=$(sed -n 3p "$REQ" | tr -cd 'a-zA-Z0-9')
LINES=$(sed -n 4p "$REQ" | tr -cd '0-9')
rm -f "$REQ"
[ -n "$LINES" ] || LINES=200
[ "$LINES" -gt 2000 ] && LINES=2000
reply() { printf '%s\n' "$ID" > "$OUT.tmp"; cat >> "$OUT.tmp"; mv "$OUT.tmp" "$OUT"; }
case "$ACTION" in
  ps|stats) ;;
  *) case "$NAME" in ""|*[!A-Za-z0-9_.-]*) echo "Nom de conteneur invalide" | reply; exit 0;; esac ;;
esac
case "$ACTION" in
  ps) docker ps -a --format '{{.Names}}|{{.Image}}|{{.State}}|{{.Status}}' 2>&1 | reply ;;
  stats) docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.NetIO}}' 2>&1 | reply ;;
  logs) docker logs --tail "$LINES" --timestamps "$NAME" 2>&1 | tail -c 80000 | reply ;;
  inspect) docker inspect "$NAME" --format 'Image : {{.Config.Image}}
État : {{.State.Status}} depuis {{.State.StartedAt}} (redémarrages : {{.RestartCount}})
Santé : {{if .State.Health}}{{.State.Health.Status}}{{else}}—{{end}}
Politique : {{.HostConfig.RestartPolicy.Name}}
Ports : {{range $p, $c := .NetworkSettings.Ports}}{{$p}} {{end}}
Volumes : {{range .Mounts}}{{.Source}} → {{.Destination}}; {{end}}' 2>&1 | reply ;;
  restart) docker restart "$NAME" 2>&1 | reply ;;
  start) docker start "$NAME" 2>&1 | reply ;;
  stop) [ "$NAME" = "lumio" ] && { echo "Lumio ne peut pas s'arrêter lui-même (il ne pourrait plus se relancer)" | reply; exit 0; }
        docker stop "$NAME" 2>&1 | reply ;;
  update)
    WD=$(docker inspect "$NAME" --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' 2>/dev/null)
    SVC=$(docker inspect "$NAME" --format '{{ index .Config.Labels "com.docker.compose.service" }}' 2>/dev/null)
    if [ -n "$WD" ] && [ -n "$SVC" ]; then
      { cd "$WD" && docker compose pull "$SVC" 2>&1 | tail -15 && docker compose up -d "$SVC" 2>&1 | tail -15; } | reply
    else
      echo "Ce conteneur n'a pas été créé avec docker compose : mise à jour automatique impossible" | reply
    fi ;;
  *) echo "Action inconnue : $ACTION" | reply ;;
esac
