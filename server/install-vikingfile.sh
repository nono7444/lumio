#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=$(mktemp -d "$HOME/lumio-viking.XXXXXXXX")
cd "$dir"
echo "Sauvegarde dans $dir"
docker cp lumio:/app/server.js original.js
case $(sha256sum original.js | cut -d' ' -f1) in
61bb5b4621c7e526a9aaf47d9a5cbcda9ea0d8b5aaae2e80a9dfa37f38dd835d|b7cc3536893a87a0ca608039d9b54de9aacc80daf8c953c9a598f3faa8af36ad|cac1f5f4655c4156f5e46227dd471b4a96d438c24b44de6ea31c1815e10cf2e0|b5dd228015c51385f92c179c5f9f70a4a1fcd0f716ec13129984387b1dfd23ef) ;;
*) echo "Version différente, aucune modification."; exit 1 ;;
esac
curl -fsSL "https://raw.githubusercontent.com/nono7444/lumio/$1/server/lumio/server.js" -o server.js
echo 'b5dd228015c51385f92c179c5f9f70a4a1fcd0f716ec13129984387b1dfd23ef  server.js' | sha256sum -c -
docker exec -i lumio node --check < server.js
chmod 644 server.js
read -rsp 'Hash utilisateur VikingFile (saisie masquée) : ' vf </dev/tty
echo
[[ -n "$vf" && ! "$vf" =~ [[:space:]] ]] || exit 1
docker exec lumio sh -ec 'test -d /data && test ! -e /data/.vikingfile-user && test ! -L /data/.vikingfile-user' || { echo "Vérifie /data, un hash existe peut-être déjà."; exit 1; }
restore() {
  trap - EXIT
  echo "Restauration de Lumio"
  docker cp original.js lumio:/app/server.js
  docker restart lumio
  docker exec lumio rm -f /data/.vikingfile-user
}
printf '%s' "$vf" | docker exec -i lumio sh -ec 'umask 077; set -C; cat > /data/.vikingfile-user'
unset vf
trap restore EXIT
docker cp server.js lumio:/app/server.js
docker restart lumio
for i in {1..20}; do
  sleep 2
  if docker exec lumio sh -c 'curl -fsS --max-time 3 "http://127.0.0.1:${PORT:-3456}/health" >/dev/null' 2>/dev/null; then
    trap - EXIT
    echo "Lumio répond. Ouvre Mes fichiers VikingFile pour vérifier ton compte."
    exit 0
  fi
done
exit 1
