# Use Node.js 18-slim as the base image
FROM node:18-slim as base

# Set working directory
WORKDIR /app

# Copy package files and install dependencies
COPY package*.json ./
RUN npm install --production

# Copy source code
COPY . .

# Final stage
FROM node:18-slim

WORKDIR /app

# Copy from base
COPY --from=base /app /app

# Set environment variables
ENV NODE_ENV=production
ENV PORT=8080

# Expose port
EXPOSE 8080

# Start the application
CMD ["node", "src/index.js"]
