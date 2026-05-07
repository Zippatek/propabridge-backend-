# Use Node.js 18-slim as the base image
FROM node:18-slim as base

# Set working directory to the api-gateway service path inside the image
WORKDIR /app/api-gateway

# Copy package files for the api-gateway service and install dependencies
COPY api-gateway/package*.json ./
RUN npm install --production

# Copy the rest of the repo (build context is repo root)
WORKDIR /app
COPY . .

# Final stage
FROM node:18-slim

WORKDIR /app/api-gateway

# Copy from base
COPY --from=base /app /app

# Set environment variables
ENV NODE_ENV=production
ENV PORT=3000

# Expose port
EXPOSE 3000

# Start the application (resolves to /app/api-gateway/src/index.js)
CMD ["node", "src/index.js"]
