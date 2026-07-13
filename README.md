# PropaBridge Backend Monorepo.

This monorepo contains the backend services for PropaBridge.

## Structure

- `api-gateway/`: Node.js + Express (API Gateway, Auth, Database Orchestration)
- `fraud-service/`: Python + FastAPI (Fraud & Verification Service)
- `docs/`: Documentation and architecture diagrams
- `database/`: SQL migrations and schema definitions.

## Prerequisites

- Node.js (v18+)
- Python (3.9+)
- PostgreSQL (or Cloud SQL instance)
- Firebase Project (service account JSON)

## Quick Start

### 1. Environment Setup
The root `.env` file is already configured with your **Firebase Service Account** credentials. However, you still need to:
1. Update `DB_PASSWORD` and `DB_HOST` for your PostgreSQL/Cloud SQL instance.
2. Ensure the `.env` file is copied to `api-gateway/` and `fraud-service/` if you make changes (the initial copy is already done).

### 2. API Gateway (Node.js)
```bash
cd api-gateway
npm install
npm start
```

### 3. Fraud Service (Python)
```bash
cd fraud-service
pip install -r requirements.txt
python app/main.py
```

## API Endpoints

### API Gateway
- `GET /health`: Health check
- `POST /auth/login`: (Firebase Auth integration) - Placeholder

### Fraud Service
- `GET /health`: Health check
- `POST /fraud/check`: Risk assessment stub

## Database Schema

### PostgreSQL (Cloud SQL). 
- `Users`: Central user management
- `Listings`: Property listings
- `Leads`: Inquiry tracking
- `Documents`: Verification documents
- `Alerts`: Real-time notifications

### Firestore (Real-time)
- `messages`: Chat logs
- `user_presence`: Online/offline status
- `notifications`: User-specific real-time alerts
