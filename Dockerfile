FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN npm install --omit=dev pg@8
COPY server.cjs media.cjs index.html import.js sw.js manifest.webmanifest icon-192.png icon-512.png ./
ENV HOST=0.0.0.0 PORT=3874 PLAYER_DATA_DIR=/data PLAYER_MUSIC_DIR=/data/music REQUIRE_DATABASE=true
RUN mkdir -p /data/music && chown -R node:node /data
USER node
EXPOSE 3874
CMD ["node", "server.cjs"]

