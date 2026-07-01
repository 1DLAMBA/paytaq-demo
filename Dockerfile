# PayTaq Demo Host App — production image for Render (or any Docker host).
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

# Install deps first for better layer caching. Only runtime deps (express, multer).
COPY package*.json ./
RUN npm ci --omit=dev

# App source (server.js, docs.js, config.js, store.js, paytaq.js, Postman collections, README).
COPY . .

# Run as the unprivileged built-in user; it must own /app to write .state.json.
# /data is the mount point for persistent state (compose named volume or a
# Render Disk) — pre-create it so STATE_FILE=/data/state.json is writable.
RUN chown -R node:node /app && mkdir -p /data && chown node:node /data
USER node

# Render injects PORT; the app reads process.env.PORT (default 4000). EXPOSE is informational.
EXPOSE 4000

# Container-level health check hitting the app's /health route.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-4000}/health" || exit 1

CMD ["node", "server.js"]
