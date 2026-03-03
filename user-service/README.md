# Propabridge Backend - User Management API Documentation

## Overview

Production-ready FastAPI user management system for Propabridge with:
- User registration with email/phone validation
- JWT-based authentication
- Role-based access control (RBAC)
- KYC document verification workflow
- PostgreSQL database integration
- Firebase Authentication integration
- Comprehensive error handling and logging
- Full test suite

---

## Architecture

```
app/
├── main.py                 # FastAPI application entry point
├── core/
│   ├── config.py          # Settings and environment variables
│   ├── database.py        # Database connection and session management
│   ├── security.py        # JWT, password hashing, Firebase integration
│   └── logging.py         # Logging configuration
├── models/
│   └── user.py            # SQLAlchemy User model
├── schemas/
│   └── user.py            # Pydantic request/response schemas
├── routes/
│   └── users.py           # User management API endpoints
└── services/
    └── user_service.py    # Business logic layer
```

---

## Setup Instructions

### 1. Prerequisites

- Python 3.10+
- PostgreSQL 12+
- Firebase project with Admin SDK credentials

### 2. Installation

```bash
# Clone the repository
git clone <repo-url>
cd propabridge-backend

# Create virtual environment
python -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt
```

### 3. Environment Configuration

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
```

Edit `.env` with your configurations:

```env
# Database
DATABASE_URL=postgresql://username:password@localhost:5432/propabridge
DATABASE_ECHO=False

# Firebase (get these from Firebase console)
FIREBASE_PROJECT_ID=your-project-id
FIREBASE_PRIVATE_KEY_ID=your-key-id
FIREBASE_PRIVATE_KEY=your-private-key
FIREBASE_CLIENT_EMAIL=your-email@appspot.gserviceaccount.com
FIREBASE_CLIENT_ID=your-client-id

# JWT
JWT_SECRET_KEY=your-super-secret-key-change-this-in-production
JWT_ALGORITHM=HS256
JWT_EXPIRATION_HOURS=24

# Environment
ENVIRONMENT=development
DEBUG=True
LOG_LEVEL=INFO
```

### 4. Database Setup

```bash
# Create PostgreSQL database
createdb propabridge

# The app will auto-create tables on startup
python -m app.main
```

Or manually with SQLAlchemy:

```python
from app.core.database import init_db
init_db()
```

### 5. Run the Application

```bash
# Development
python -m uvicorn app.main:app --reload --host 0.0.0.0 --port 8000

# Production
gunicorn -w 4 -k uvicorn.workers.UvicornWorker app.main:app
```

Access:
- API: http://localhost:8000
- Swagger UI: http://localhost:8000/docs
- ReDoc: http://localhost:8000/redoc

---

## API Endpoints

### Authentication

#### Register User
```http
POST /api/v1/auth/register
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "SecurePass123!",
  "phone": "+234 801 234 5678",
  "role": "buyer",
  "first_name": "John",
  "last_name": "Doe"
}

Response: 201 Created
{
  "message": "Registration successful",
  "user_id": "550e8400-e29b-41d4-a716-446655440000",
  "email": "user@example.com"
}
```

#### Login
```http
POST /api/v1/auth/login
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "SecurePass123!"
}

Response: 200 OK
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "token_type": "bearer",
  "expires_in": 86400,
  "user": { ... }
}
```

#### Submit KYC
```http
POST /api/v1/auth/kyc/submit
Authorization: Bearer <token>
Content-Type: application/json

{
  "document_type": "national_id",
  "document_id": "12345678",
  "document_image_url": "https://storage.googleapis.com/doc.jpg"
}

Response: 202 Accepted
{
  "kyc_status": "pending",
  "message": "KYC submission received for review"
}
```

### User Management

#### Get User Profile
```http
GET /api/v1/users/{user_id}
Authorization: Bearer <token>

Response: 200 OK
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "email": "user@example.com",
  "phone": "+234 801 234 5678",
  "role": "buyer",
  "first_name": "John",
  "last_name": "Doe",
  "kyc_status": "pending",
  "is_active": true,
  "created_at": "2026-02-26T10:00:00",
  "updated_at": "2026-02-26T10:00:00"
}
```

#### Update Profile
```http
PATCH /api/v1/users/{user_id}
Authorization: Bearer <token>
Content-Type: application/json

{
  "bio": "Looking for properties in Abuja",
  "location": "Abuja, Nigeria",
  "profile_picture": "https://storage.googleapis.com/profile.jpg"
}

Response: 200 OK
{ ... updated user object ... }
```

#### Get User Preferences
```http
GET /api/v1/users/{user_id}/preferences
Authorization: Bearer <token>

Response: 200 OK
{
  "budget": { "min": 500000, "max": 3500000 },
  "property_type": ["apartment", "residential"],
  "locations": ["Gwarinpa", "Maitama"],
  "notifications_enabled": true
}
```

#### Update Preferences
```http
PUT /api/v1/users/{user_id}/preferences
Authorization: Bearer <token>
Content-Type: application/json

{
  "budget": { "min": 500000, "max": 3500000 },
  "property_type": ["apartment"],
  "locations": ["Gwarinpa"]
}

Response: 200 OK
{ ... updated preferences ... }
```

#### List Users (Admin Only)
```http
GET /api/v1/users?role=buyer&kyc_status=verified&limit=20&offset=0
Authorization: Bearer <admin_token>

Response: 200 OK
{
  "users": [ ... ],
  "total": 150,
  "limit": 20,
  "offset": 0
}
```

#### Review KYC (Admin Only)
```http
POST /api/v1/users/{user_id}/kyc/review
Authorization: Bearer <admin_token>
Content-Type: application/json

{
  "approved": true,
  "reason": null
}

Response: 200 OK
{
  "user_id": "550e8400-...",
  "kyc_status": "verified",
  "message": "KYC approved"
}
```

---

## Authentication & Security

### JWT Token Flow

1. User registers → Firebase creates user account
2. User logs in → Backend issues JWT token
3. User includes token in `Authorization: Bearer <token>` header
4. Backend verifies token on each request
5. Token expires after configured hours (default: 24)

### Password Requirements

Enforced automatically:
- Minimum 8 characters
- At least one uppercase letter
- At least one lowercase letter
- At least one number
- At least one special character (!@#$%^&*...)

### Role-Based Access Control

```python
# Protect endpoint to require specific role
@router.get("/admin-only")
async def admin_endpoint(
    current_user: dict = Depends(require_role("admin"))
):
    ...

# Protect to multiple roles
@router.get("/landlord-or-admin")
async def landlord_endpoint(
    current_user: dict = Depends(require_role("landlord", "admin"))
):
    ...
```

### Supported Roles

- `buyer` - Can search and inquire about properties
- `landlord` - Can list properties (requires KYC)
- `agent` - Can list properties and manage leads (requires KYC)
- `admin` - Full access to all endpoints

---

## Testing

Run the full test suite:

```bash
# Install pytest
pip install pytest pytest-cov

# Run all tests
pytest tests/ -v

# Run with coverage
pytest tests/ --cov=app --cov-report=html

# Run specific test
pytest tests/test_users.py::TestUserRegistration::test_successful_registration -v
```

Test coverage includes:
- User registration (success, validation, duplicates)
- User login (success, invalid credentials)
- Profile management (CRUD operations)
- Preferences management
- KYC submission and verification
- Admin endpoints
- Authentication and authorization
- Error handling

---

## Logging

All events are logged to:
- **Console** - For development
- **File** - `logs/propabridge.log` (rotated daily)

Log levels: DEBUG, INFO, WARNING, ERROR, CRITICAL

Configure in `.env`:
```env
LOG_LEVEL=INFO
```

Example log output:
```
2026-02-26 10:15:23,456 [INFO] app.services.user_service: User registered successfully: user@example.com
2026-02-26 10:15:45,123 [INFO] app.services.user_service: User logged in successfully: user@example.com
2026-02-26 10:16:12,789 [WARNING] app.routes.users: Login failed: invalid password user@example.com
```

---

## Database Schema

### Users Table

```sql
CREATE TABLE users (
    id VARCHAR(36) PRIMARY KEY,
    email VARCHAR(255) UNIQUE NOT NULL,
    phone VARCHAR(20) UNIQUE NOT NULL,
    firebase_uid VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    first_name VARCHAR(100) NOT NULL,
    last_name VARCHAR(100) NOT NULL,
    profile_picture VARCHAR(500),
    bio VARCHAR(500),
    location VARCHAR(200),
    role ENUM('buyer', 'landlord', 'agent', 'admin') NOT NULL,
    kyc_status ENUM('pending', 'verified', 'rejected') NOT NULL,
    kyc_document_type VARCHAR(50),
    kyc_document_id VARCHAR(100),
    kyc_document_url VARCHAR(500),
    kyc_verified_at TIMESTAMP,
    preferences JSON,
    is_active BOOLEAN DEFAULT TRUE,
    email_verified BOOLEAN DEFAULT FALSE,
    phone_verified BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    
    INDEX idx_email (email),
    INDEX idx_phone (phone),
    INDEX idx_role_active (role, is_active),
    INDEX idx_kyc_status (kyc_status)
);
```

---

## Error Responses

Standard error response format:

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Password must contain uppercase letter",
  "details": null
}
```

Common error codes:

| Code | Status | Description |
|------|--------|-------------|
| VALIDATION_ERROR | 400 | Invalid input/request |
| UNAUTHORIZED | 401 | Missing or invalid authentication |
| FORBIDDEN | 403 | Insufficient permissions |
| NOT_FOUND | 404 | Resource not found |
| CONFLICT | 409 | Resource already exists |
| INTERNAL_SERVER_ERROR | 500 | Server error |

---

## Deployment

### Docker

```dockerfile
FROM python:3.10-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY . .
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
```

### Google Cloud Run

```bash
# Build and deploy
gcloud run deploy propabridge-user-api \
  --source . \
  --platform managed \
  --region us-central1 \
  --set-env-vars DATABASE_URL=<your-db-url>,JWT_SECRET_KEY=<key>
```

### Environment Variables for Production

```env
ENVIRONMENT=production
DEBUG=False
LOG_LEVEL=WARNING
JWT_SECRET_KEY=<generate-strong-key>
DATABASE_URL=<production-postgresql-url>
FIREBASE_PROJECT_ID=<prod-project-id>
FIREBASE_PRIVATE_KEY=<prod-key>
```

---

## Troubleshooting

### "ModuleNotFoundError: No module named 'app'"

Make sure you're running from the project root:
```bash
cd propabridge-backend
python -m uvicorn app.main:app --reload
```

### "Could not connect to database"

Check `.env` DATABASE_URL:
```bash
# Test connection
psql postgresql://user:password@localhost:5432/propabridge
```

### "Firebase initialization error"

Verify Firebase credentials in `.env` are correct. Get them from Firebase console → Project Settings → Service Accounts.

### Tests failing with "SQLite database locked"

Tests use SQLite by default. Make sure no other processes are using `test.db`.

---

## Next Steps

1. **Day 2** — Deploy to production
2. **Day 3** — Implement listing APIs
3. **Day 4-5** — Implement search and recommendations
4. **Day 6-7** — Implement lead management
5. **Day 8** — Testing and optimization
6. **Day 9** — Final deployment and demo

---

## Support

For issues or questions:
- Check logs: `tail -f logs/propabridge.log`
- Run tests: `pytest tests/ -v`
- Check API docs: http://localhost:8000/docs

---

**Created:** February 26, 2026  
**Version:** 1.0.0  
**Status:** Production Ready
