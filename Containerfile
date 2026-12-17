# ViO image: podman build -t ghcr.io/edc-dev/vio:<version> .
# (CI builds it on every tag v*: .github/workflows/release.yml)
# Express server (server.js) on 8080. Settings (AUTH_URL, AUTH_CLIENT_ID, CESIUM_TOKEN, DATA_URL,
# optional WMS_PROXY_HOSTS) come from the environment at run time, never from the image:
# on atlas from deploy/vio.container (Environment= lines and a podman secret for the Cesium token).
FROM docker.io/library/node:26-alpine
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.js ./
COPY public/ public/
# the image's own unprivileged user
USER node
EXPOSE 8080
CMD ["node", "server.js"]
