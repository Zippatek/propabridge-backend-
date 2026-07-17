#!/bin/bash
set -e

PROJECT_ID="studio-6084005125-75144"
REGION="us-central1"
INSTANCE_NAME="propabridge-db-staging"
DB_NAME="propabridge_staging"
DB_USER="propabridge_user"
DB_PASS="m4o.q-J%C1t-2\`vM"

echo "=== 1. Creating Cloud SQL PostgreSQL 18 Instance: $INSTANCE_NAME ==="
gcloud sql instances create $INSTANCE_NAME \
    --project=$PROJECT_ID \
    --database-version=POSTGRES_18 \
    --tier=db-g1-small \
    --edition=ENTERPRISE \
    --region=$REGION \
    --no-deletion-protection

echo "=== 2. Creating Database: $DB_NAME ==="
gcloud sql databases create $DB_NAME \
    --project=$PROJECT_ID \
    --instance=$INSTANCE_NAME

echo "=== 3. Creating Database User: $DB_USER ==="
gcloud sql users create $DB_USER \
    --project=$PROJECT_ID \
    --instance=$INSTANCE_NAME \
    --password="$DB_PASS"

echo "=== 4. Fetching New Instance IP Address ==="
NEW_IP=$(gcloud sql instances describe $INSTANCE_NAME --project=$PROJECT_ID --format="value(ipAddresses[0].ipAddress)")
echo "New Instance IP Address: $NEW_IP"

echo "=== 5. Updating Cloud Run Service: propabridge-backend-staging ==="
gcloud run services update propabridge-backend-staging \
    --project=$PROJECT_ID \
    --region=$REGION \
    --add-cloudsql-instances=$PROJECT_ID:$REGION:$INSTANCE_NAME \
    --add-cloudsql-instances=$PROJECT_ID:$REGION:propabridge-database \
    --update-env-vars="INSTANCE_CONNECTION_NAME=$PROJECT_ID:$REGION:$INSTANCE_NAME,INSTANCE_UNIX_SOCKET=/cloudsql/$PROJECT_ID:$REGION:$INSTANCE_NAME,DB_HOST=$NEW_IP,ENABLE_LISTING_PROMOTION=true,PROD_DB_NAME=propabridge_db,PROD_INSTANCE_CONNECTION_NAME=$PROJECT_ID:$REGION:propabridge-database,PROD_INSTANCE_UNIX_SOCKET=/cloudsql/$PROJECT_ID:$REGION:propabridge-database"

echo "=== 6. Updating Cloud Run Service: propabridge-adk-staging ==="
gcloud run services update propabridge-adk-staging \
    --project=$PROJECT_ID \
    --region=$REGION \
    --add-cloudsql-instances=$PROJECT_ID:$REGION:$INSTANCE_NAME

echo "=== Staging Environment Separated Successfully! ==="
