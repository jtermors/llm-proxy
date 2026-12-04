# ============================================================
# Fase 1: build
# ============================================================
FROM node:20-alpine AS builder

WORKDIR /app

# Kopieer package-bestanden en installeer ALLE dependencies (inclusief dev)
COPY package.json package-lock.json ./
RUN npm ci

# Kopieer broncode en compileer TypeScript
COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
RUN npm run build

# ============================================================
# Fase 2: productie-image
# ============================================================
FROM node:20-alpine AS runner

# Voeg niet-root gebruiker toe voor veiligheid
RUN addgroup -S llmrouter && adduser -S llmrouter -G llmrouter

WORKDIR /app

# Kopieer alleen productie-dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Kopieer gecompileerde output van de builder-fase
COPY --from=builder /app/dist ./dist

# Eigendom overdragen aan niet-root gebruiker
RUN chown -R llmrouter:llmrouter /app
USER llmrouter

# Poort waarop de proxy luistert (gelijk aan PORT env var)
EXPOSE 3000

# Gezondheidscontrole via het /health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["node", "dist/index.js"]
