FROM node:22-alpine

WORKDIR /app

# Copy package manifests and install production dependencies
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Copy application source, static frontends, and Raspberry Pi client assets
COPY src ./src
COPY public ./public
COPY pi-client ./pi-client

# Ensure persistent data directory exists
RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=8090
ENV DATA_DIR=/app/data

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/health || exit 1

CMD ["node", "src/server.js"]
