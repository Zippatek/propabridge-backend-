# Backend Stability and Deployment Guide

This document outlines the measures taken to ensure the PropaBridge backend remains stable on Google Cloud Run and maintains a permanent, unchanging URL.

## 1. Stability Enhancements

### Graceful Shutdown
The application now listens for `SIGTERM` and `SIGINT` signals. When received (e.g., during a Cloud Run scale-down or redeployment), the server:
1. Stops accepting new connections.
2. Finishes processing active requests.
3. Closes the PostgreSQL connection pool safely.
4. Exits cleanly after cleanup.

### Enhanced Health Checks
The `/health` endpoint now verifies connectivity to:
- **PostgreSQL Database**: Performs a `SELECT 1` query.
- **Firebase Admin SDK**: Checks if the SDK is initialized.

If any critical dependency is down, the endpoint returns a `503 Service Unavailable` status, allowing Cloud Run to restart the instance or redirect traffic.

### Structured Logging
Logs are now outputted in JSON format (via `src/utils/logger.js`). This allows Google Cloud Logging to parse severity levels, metadata, and error stacks automatically, making debugging much easier.

## 2. Permanent URL (Custom Domain)

To ensure the backend URL never changes, you **must** map a Custom Domain in the Google Cloud Console.

### Steps to Map a Custom Domain:
1. Go to the [Cloud Run Console](https://console.cloud.google.com/run).
2. Click **Manage Custom Domains**.
3. Click **Add Mapping**.
4. Select the `propabridge-api-gateway` service.
5. Enter your domain (e.g., `backend.propabridge.com`).
6. Update your DNS provider with the records provided by Google Cloud.

Once mapped, the URL `https://backend.propabridge.com` will be permanent, even if you delete and recreate the Cloud Run service.

## 3. Production Configuration (`cloudrun.yaml`)

We have provided a `cloudrun.yaml` file with recommended settings:
- **Min Instances**: Set to `1` to eliminate cold starts and keep the chat widget responsive.
- **Memory**: 1Gi (upgradable to 2Gi if needed).
- **Timeout**: 300s to support long-lived WebSocket connections.
- **Concurrency**: 80 (optimal for Node.js).

### Deploying with the Config:
```bash
gcloud run services replace cloudrun.yaml
```

## 4. Monitoring & Uptime Checks

To proactively monitor the server:
1. **Create an Uptime Check**:
   - Go to **Monitoring > Uptime Checks** in GCP.
   - Point it to `https://backend.propabridge.com/health`.
   - Set the interval to 1 or 5 minutes.
2. **Set up Alerts**:
   - Configure an alert policy to notify the team via Email or Slack if the Uptime Check fails.
3. **Dashboard**:
   - Create a Monitoring Dashboard to track CPU, Memory, and Request Latency.
