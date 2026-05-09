# Build from monorepo root: docker build -t propabridge-api-gateway .
# Includes propabridge-openapi.yaml at repo root for /api-docs.
FROM node:18-slim as base

WORKDIR /app/api-gateway

COPY api-gateway/package*.json ./
RUN npm install --production

WORKDIR /app
COPY . .

FROM node:18-slim

WORKDIR /app/api-gateway

COPY --from=base /app /app

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["node", "src/index.js"]
