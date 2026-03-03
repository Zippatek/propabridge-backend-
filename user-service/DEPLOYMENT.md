# Deployment Guide - Propabridge User Management API

## Quick Start Deployment

### Option 1: Local Development

```bash
# Setup
cd propabridge-backend
python -m venv venv
source venv/bin/activate
pip install -r requirements.txt

# Configure
cp .env.example .env
# Edit .env with your values

# Run
python -m uvicorn app.main:app --reload --port 8000
```

Access: http://localhost:8000/docs

---

### Option 2: Docker Local

```bash
# Build
docker build -t propabridge-user-api:latest .

# Run
docker run -p 8000:8000 \
  -e DATABASE_URL=postgresql://user:pass@host:5432/db \
  -e JWT_SECRET_KEY=your-key \
  -e FIREBASE_PROJECT_ID=your-id \
  propabridge-user-api:latest
```

---

### Option 3: Google Cloud Run

```bash
# Prerequisites: gcloud CLI installed and authenticated
gcloud auth login
gcloud config set project your-project-id

# Deploy
gcloud run deploy propabridge-user-api \
  --source . \
  --platform managed \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars DATABASE_URL=postgresql://...

# Get URL
gcloud run services describe propabridge-user-api --region us-central1
```

---

### Option 4: PostgreSQL Cloud SQL (Google Cloud)

```bash
# Create instance
gcloud sql instances create propabridge-db \
  --database-version=POSTGRES_13 \
  --region=us-central1 \
  --tier=db-f1-micro

# Create database
gcloud sql databases create propabridge --instance=propabridge-db

# Get connection string
gcloud sql instances describe propabridge-db --format="value(connectionName)"
# Use: postgresql://user:password@/propabridge?unix_socket_factory=pgbouncer_unix_socket_factory&unixsocket=/cloudsql/PROJECT:REGION:INSTANCE
```

---

## Environment Setup

Create `.env` file:

```env
# Database
DATABASE_URL=postgresql://username:password@localhost:5432/propabridge

# Firebase (from Firebase console)
FIREBASE_PROJECT_ID=your-project
FIREBASE_PRIVATE_KEY_ID=your-key-id
FIREBASE_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxx@xxx.iam.gserviceaccount.com
FIREBASE_CLIENT_ID=your-client-id

# JWT
JWT_SECRET_KEY=your-super-secret-key-min-32-chars-long-secure
JWT_ALGORITHM=HS256
JWT_EXPIRATION_HOURS=24

# API
ENVIRONMENT=production
DEBUG=False
LOG_LEVEL=INFO

# CORS
CORS_ORIGINS=https://propabridge.com,https://app.propabridge.com
```

---

## Database Migration

### Using SQLAlchemy (Automatic)

The app auto-creates tables on startup via `init_db()` in `app/core/database.py`.

### Manual Migration

```python
from app.core.database import engine, Base
from app.models.user import User

# Create all tables
Base.metadata.create_all(bind=engine)
```

### Backup PostgreSQL

```bash
# Backup
pg_dump propabridge > backup.sql

# Restore
psql propabridge < backup.sql
```

---

## Monitoring & Logs

### Local Logs

```bash
tail -f logs/propabridge.log
```

### Google Cloud Logs

```bash
gcloud run logs read propabridge-user-api --limit 100

# Stream live
gcloud run logs read propabridge-user-api --limit 50 --follow
```

### Health Check

```bash
curl http://localhost:8000/health
# Response: {"status": "healthy", "version": "v1", "environment": "development"}
```

---

## Performance Tuning

### Database Connection Pool

Edit `app/core/database.py`:

```python
engine = create_engine(
    settings.database_url,
    poolclass=QueuePool,
    pool_size=20,        # Increase for high traffic
    max_overflow=40,     # Connection overflow
    pool_pre_ping=True,  # Check connections
    pool_recycle=3600,   # Recycle every hour
)
```

### Rate Limiting

Edit `.env`:

```env
RATE_LIMIT_ENABLED=True
RATE_LIMIT_REQUESTS=100    # per period
RATE_LIMIT_PERIOD=60       # seconds
```

### Caching

Add Redis caching (future enhancement):

```python
from redis import Redis
cache = Redis(host='localhost', port=6379)

# Cache user profile
cache.setex(f"user:{user_id}", 3600, user_data)
```

---

## Security Checklist

- [ ] Change `JWT_SECRET_KEY` to a strong random value
- [ ] Set `DEBUG=False` in production
- [ ] Use HTTPS (enforce in CORS_ORIGINS)
- [ ] Set strong PostgreSQL password
- [ ] Rotate Firebase service account key monthly
- [ ] Enable Database encryption at rest
- [ ] Set up automatic backups
- [ ] Enable API rate limiting
- [ ] Monitor logs for suspicious activity
- [ ] Use Cloud SQL proxy for secure connections

---

## Troubleshooting

### 502 Bad Gateway

```bash
# Check logs
gcloud run logs read propabridge-user-api --limit 50

# Check memory usage
gcloud run services describe propabridge-user-api

# Increase memory if needed
gcloud run deploy propabridge-user-api --memory=1Gi
```

### Database Connection Timeout

```bash
# Check connection string
echo $DATABASE_URL

# Test connection
psql $DATABASE_URL -c "SELECT 1"

# Increase pool size
pool_size=20, max_overflow=40
```

### Firebase Auth Failing

```python
# Verify Firebase SDK initialized
from app.core.security import init_firebase
init_firebase()  # Should not raise exception

# Check credentials in .env
echo $FIREBASE_PROJECT_ID
```

### Memory Issues

```bash
# Docker: Set memory limit
docker run -m 1g propabridge-user-api

# Cloud Run: Set memory
gcloud run deploy propabridge-user-api --memory=1Gi
```

---

## Rollback

```bash
# List previous deployments
gcloud run revisions list

# Deploy previous version
gcloud run deploy propabridge-user-api \
  --image gcr.io/PROJECT/propabridge-user-api:PREVIOUS_TAG

# Or rollback traffic
gcloud run services update-traffic propabridge-user-api \
  --to-revisions REVISION_NAME=100
```

---

## Cost Optimization

- **Database:** Use Cloud SQL shared MySQL/PostgreSQL for dev/staging
- **Cloud Run:** Auto-scales, you pay only for invocations
- **Storage:** 5GB free tier for Cloud SQL
- **Estimated monthly cost:** $5-15 for production API

---

## Next Steps

1. Deploy to production
2. Test all endpoints
3. Monitor logs and performance
4. Set up alerts for errors
5. Schedule daily backups
6. Document for team handoff

---

**Deployment Checklist:**

- [ ] Database configured and tested
- [ ] Firebase credentials validated
- [ ] Environment variables set
- [ ] Health check endpoint working
- [ ] API documentation accessible
- [ ] Tests passing
- [ ] Logs streaming correctly
- [ ] Rate limiting configured
- [ ] Backups automated
- [ ] Team notified of endpoint URL
