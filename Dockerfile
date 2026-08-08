# Build from monorepo root: docker build -t propabridge-api-gateway .
# Includes propabridge-openapi.yaml at repo root for /api-docs.
# Python + earthengine-api: Sentinel temporal check on geo-checks / Recheck.
FROM node:18-slim as base

WORKDIR /app/api-gateway

COPY api-gateway/package*.json ./
RUN npm install --production

WORKDIR /app
COPY . .

FROM node:18-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip python3-venv \
  && python3 -m pip install --no-cache-dir --break-system-packages 'earthengine-api>=1.1.0' \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app/api-gateway

COPY --from=base /app /app

ENV NODE_ENV=production
ENV PORT=3000
ENV EE_PYTHON=python3
ENV EARTHENGINE_PROJECT=studio-6084005125-75144

EXPOSE 3000

CMD ["node", "src/index.js"]
