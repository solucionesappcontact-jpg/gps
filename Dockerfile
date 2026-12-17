FROM node:22-bookworm-slim

# ffmpeg: video de camaras. Herramientas de compilacion: respaldo por si
# better-sqlite3 no trae binario precompilado. Clientes de base: respaldos.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates python3 make g++ \
      default-mysql-client postgresql-client \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p database uploads backups data

ENV NODE_ENV=production PORT=3001
EXPOSE 3001
CMD ["node", "src/server.js"]
