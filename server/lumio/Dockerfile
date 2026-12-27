# Serveur Lumio + Lumio Secour intégré (lancé par server.js)
# Pilote Intel (VAAPI) : conversion AV1 → H.265 par la puce vidéo (/dev/dri donné au conteneur)
# zsign (licence MIT, github.com/zhlynn/zsign) : signe l'appli iPhone avec le certificat de l'admin
FROM debian:bookworm-slim AS zsign
# Échec de la compilation : fichier vide, le serveur démarre quand même (signature indiquée « indisponible »)
RUN (apt-get update && apt-get install -y --no-install-recommends git g++ make pkg-config libssl-dev ca-certificates \
 && git clone --depth 1 https://github.com/zhlynn/zsign.git /src \
 && cd /src/build/linux && make clean && make \
 && f="$(find /src -type f -name zsign -perm -u+x | head -1)" && test -n "$f" && cp "$f" /zsign) \
 || (echo "zsign indisponible" && : > /zsign)

FROM node:22-bookworm-slim
# unrar (dépôt non-free) : archives RAR en plusieurs parties des packs de livres
RUN (sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources || true) \
 && apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates curl libarchive-tools p7zip-full ffmpeg libssl3 \
 && (apt-get install -y --no-install-recommends intel-media-va-driver-non-free || echo "pilote Intel indisponible : pas de conversion H.265") \
 && (apt-get install -y --no-install-recommends unrar || echo "unrar indisponible : bsdtar seul") \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Moteur Lumio Secour (fork de WAStream, licence MIT : secour/LICENSE)
COPY secour/ ./secour/
RUN python3 -m venv /opt/secour \
 && /opt/secour/bin/pip install --no-cache-dir ./secour \
 && rm -rf ./secour/build
COPY --from=zsign /zsign /usr/local/bin/zsign
COPY server.js .
ENV PORT=3456 DATA_DIR=/data
VOLUME /data
EXPOSE 3456
CMD ["node", "server.js"]
